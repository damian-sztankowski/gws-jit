import { google } from 'googleapis';
import { GoogleAuth } from 'google-auth-library';
import { DirectoryAccountSnapshot, WorkspaceGroup } from './types.js';
import { getConfig, getSpaces } from './db.js';
import { logStructured } from './events.js';

const GROUP_SCOPE = 'https://www.googleapis.com/auth/admin.directory.group';
const USER_READONLY_SCOPE = 'https://www.googleapis.com/auth/admin.directory.user.readonly';

const MOCK_GROUPS: WorkspaceGroup[] = [
  {
    email: 'gws-super-admins@company.com',
    name: 'GWS Super Admins Group',
    description: 'Provides Super Administrator standing privileges across the domain'
  },
  {
    email: 'gws-user-admins@company.com',
    name: 'GWS User Admins Group',
    description: 'Provides capabilities to create, suspend, and reset passwords for domain users'
  },
  {
    email: 'gws-billing-leads@company.com',
    name: 'GWS Billing Leads Group',
    description: 'Provides access to modify domain billing methods, plan upgrades and licenses'
  },
  {
    email: 'gws-security-ops@company.com',
    name: 'GWS Security Ops Group',
    description: 'Provides access to Google Workspace API access controls, SSO, and security logs'
  }
];

interface CachedAccessToken {
  accessToken: string;
  expiresAt: number;
}

// Cache exchanged DWD OAuth2 tokens for 55 minutes (out of 60m lifetime)
const TOKEN_CACHE = new Map<string, CachedAccessToken>();
const TOKEN_TTL_MS = 55 * 60 * 1000;
const MAX_DIRECTORY_PAGES = 50;

// Cache negative user.readonly scope checks briefly so live sweeps degrade cleanly without repeated 403s
const USER_SCOPE_UNAVAILABLE_UNTIL = new Map<string, number>();
const USER_SCOPE_RETRY_MS = 15 * 60 * 1000;

export function clearGoogleTokenCache(): void {
  TOKEN_CACHE.clear();
  USER_SCOPE_UNAVAILABLE_UNTIL.clear();
}

function getGoogleErrorStatus(error: unknown): number | undefined {
  const err = error as { code?: number | string; response?: { status?: number }; status?: number };
  const candidate = err?.response?.status ?? err?.status ?? err?.code;
  const numeric = typeof candidate === 'string' ? Number(candidate) : candidate;
  return typeof numeric === 'number' && Number.isFinite(numeric) ? numeric : undefined;
}

function getCachedToken(cacheKey: string): string | null {
  const entry = TOKEN_CACHE.get(cacheKey);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    TOKEN_CACHE.delete(cacheKey);
    return null;
  }
  return entry.accessToken;
}

function setCachedToken(cacheKey: string, accessToken: string): void {
  TOKEN_CACHE.set(cacheKey, {
    accessToken,
    expiresAt: Date.now() + TOKEN_TTL_MS
  });
}

async function getAdminClientForConfig(
  serviceAccountJson?: string,
  serviceAccountEmail?: string,
  adminEmail?: string,
  mode?: 'MOCK' | 'LIVE',
  scope: string = GROUP_SCOPE
) {
  if (mode === 'MOCK' || !adminEmail) {
    return null;
  }

  // 1. Explicit JSON credentials (Service Account or External WIF config)
  if (serviceAccountJson && serviceAccountJson.trim() !== '') {
    try {
      const credentials = JSON.parse(serviceAccountJson);

      if (credentials.type === 'service_account') {
        if (process.env.REQUIRE_KEYLESS_DWD === 'true') {
          throw new Error(
            'Raw service_account private keys are disabled by REQUIRE_KEYLESS_DWD=true. Configure keyless Workload Identity instead.'
          );
        }

        const auth = new google.auth.JWT(
          credentials.client_email,
          undefined,
          credentials.private_key,
          [scope],
          adminEmail
        );

        return google.admin({ version: 'directory_v1', auth });
      } else if (credentials.type === 'external_account') {
        let saEmail = '';
        if (credentials.service_account_impersonation_url) {
          const match = credentials.service_account_impersonation_url.match(/serviceAccounts\/(.+?):/);
          if (match && match[1]) {
            saEmail = match[1];
          }
        }

        if (!saEmail) {
          throw new Error(
            'Could not extract service account email from Workload Identity Federation configuration. Ensure service_account_impersonation_url is set.'
          );
        }

        const cacheKey = `ext_wif::${scope}::${saEmail.toLowerCase()}::${adminEmail.toLowerCase()}`;
        let accessToken = getCachedToken(cacheKey);

        if (!accessToken) {
          const wifAuth = google.auth.fromJSON(credentials);
          const iat = Math.floor(Date.now() / 1000);
          const exp = iat + 3600;
          const payload = {
            iss: saEmail,
            sub: adminEmail,
            aud: 'https://oauth2.googleapis.com/token',
            iat,
            exp,
            scope
          };

          const signUrl = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(saEmail)}:signJwt`;
          logStructured('INFO', 'GOOGLE_API', `Requesting IAM signature via WIF client for ${saEmail}`);

          const signRes = await wifAuth.request<{ signedJwt: string }>({
            url: signUrl,
            method: 'POST',
            data: { payload: JSON.stringify(payload) }
          });

          const tokenRes = await wifAuth.request<{ access_token: string }>({
            url: 'https://oauth2.googleapis.com/token',
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            data: new URLSearchParams({
              grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
              assertion: signRes.data.signedJwt
            }).toString()
          });

          accessToken = tokenRes.data.access_token;
          setCachedToken(cacheKey, accessToken);
        }

        const oAuth2Client = new google.auth.OAuth2();
        oAuth2Client.setCredentials({ access_token: accessToken });
        return google.admin({ version: 'directory_v1', auth: oAuth2Client });
      } else {
        throw new Error(`Unsupported credentials type: ${credentials.type}`);
      }
    } catch (error) {
      logStructured('ERROR', 'GOOGLE_API', 'Error creating Google Admin Client (JSON config)', {
        error: (error as Error).message
      });
      throw new Error(`Failed to initialize Google API client: ${(error as Error).message}`);
    }
  }

  // 2. Ambient Keyless Workload Identity via IAMCredentials signJwt
  if (serviceAccountEmail && serviceAccountEmail.trim() !== '') {
    try {
      const normalizedSa = serviceAccountEmail.trim();
      const cacheKey = `keyless::${scope}::${normalizedSa.toLowerCase()}::${adminEmail.toLowerCase()}`;
      let accessToken = getCachedToken(cacheKey);

      if (!accessToken) {
        const auth = new GoogleAuth({
          scopes: ['https://www.googleapis.com/auth/cloud-platform']
        });
        const client = await auth.getClient();

        const iat = Math.floor(Date.now() / 1000);
        const exp = iat + 3600;
        const payload = {
          iss: normalizedSa,
          sub: adminEmail,
          aud: 'https://oauth2.googleapis.com/token',
          iat,
          exp,
          scope
        };

        const signUrl = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(normalizedSa)}:signJwt`;
        logStructured('INFO', 'GOOGLE_API', `Requesting IAM signature for keyless DWD on ${normalizedSa}`);

        const signRes = await client.request<{ signedJwt: string }>({
          url: signUrl,
          method: 'POST',
          data: { payload: JSON.stringify(payload) }
        });

        const tokenRes = await client.request<{ access_token: string }>({
          url: 'https://oauth2.googleapis.com/token',
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          data: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: signRes.data.signedJwt
          }).toString()
        });

        accessToken = tokenRes.data.access_token;
        setCachedToken(cacheKey, accessToken);
      }

      const oAuth2Client = new google.auth.OAuth2();
      oAuth2Client.setCredentials({ access_token: accessToken });
      return google.admin({ version: 'directory_v1', auth: oAuth2Client });
    } catch (error) {
      logStructured('ERROR', 'GOOGLE_API', 'Error creating Google Admin Client (Keyless)', {
        error: (error as Error).message
      });
      throw new Error(`Failed to initialize Google API client (Keyless): ${(error as Error).message}`);
    }
  }

  return null;
}

async function resolveAdminCredentialsForGroup(groupEmail: string) {
  const config = await getConfig();
  const spaces = await getSpaces();
  const normalizedGroupEmail = groupEmail.toLowerCase().trim();

  let space = spaces.find((s) =>
    (s.groupPolicies || []).some((p) => p.groupEmail.toLowerCase().trim() === normalizedGroupEmail)
  );
  if (!space) {
    const domain = groupEmail.split('@')[1]?.toLowerCase();
    space = spaces.find((s) => s.domain.toLowerCase() === domain);
  }

  if (space) {
    const hasSpaceAuth =
      (space.serviceAccountJson && space.serviceAccountJson.trim() !== '') ||
      (space.serviceAccountEmail && space.serviceAccountEmail.trim() !== '');
    const saJson = hasSpaceAuth ? space.serviceAccountJson : config.serviceAccountJson;
    const saEmail = hasSpaceAuth ? space.serviceAccountEmail : config.serviceAccountEmail;
    const adminEmail = space.adminEmail || config.adminEmail;
    const isMock = config.mode === 'MOCK' || (!saJson && !saEmail) || !adminEmail;
    return {
      saJson,
      saEmail,
      adminEmail,
      mode: config.mode,
      isMock,
      spaceName: space.name,
      scopeCacheKey: `space:${space.id}`
    };
  }

  const fallbackSaJson = config.serviceAccountJson || process.env.GWS_SERVICE_ACCOUNT_JSON;
  const globalIsMock =
    config.mode === 'MOCK' ||
    (!fallbackSaJson && !config.serviceAccountEmail) ||
    !config.adminEmail;
  return {
    saJson: fallbackSaJson,
    saEmail: config.serviceAccountEmail,
    adminEmail: config.adminEmail,
    mode: config.mode,
    isMock: globalIsMock,
    spaceName: 'Global',
    scopeCacheKey: 'global'
  };
}

async function getAdminClientForGroup(groupEmail: string, scope: string = GROUP_SCOPE) {
  const resolved = await resolveAdminCredentialsForGroup(groupEmail);
  return {
    admin: await getAdminClientForConfig(
      resolved.saJson,
      resolved.saEmail,
      resolved.adminEmail,
      resolved.mode,
      scope
    ),
    isMock: resolved.isMock,
    spaceName: resolved.spaceName,
    scopeCacheKey: resolved.scopeCacheKey
  };
}

export async function listGroups(): Promise<WorkspaceGroup[]> {
  const config = await getConfig();
  const spaces = await getSpaces();

  if (config.mode === 'MOCK') {
    const seen = new Set<string>();
    const groups: WorkspaceGroup[] = [];
    const addUnique = (g: WorkspaceGroup) => {
      const key = g.email.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        groups.push(g);
      }
    };

    for (const g of MOCK_GROUPS) addUnique(g);
    for (const space of spaces) {
      addUnique({
        email: `gws-super-admins@${space.domain}`,
        name: `GWS Super Admins Group (${space.name})`,
        description: `Provides Super Administrator privileges for space ${space.name}`
      });
      addUnique({
        email: `gws-user-admins@${space.domain}`,
        name: `GWS User Admins Group (${space.name})`,
        description: `Provides capabilities to manage users in space ${space.name}`
      });
      addUnique({
        email: `gws-billing-leads@${space.domain}`,
        name: `GWS Billing Leads Group (${space.name})`,
        description: `Provides billing management in space ${space.name}`
      });
      addUnique({
        email: `gws-security-ops@${space.domain}`,
        name: `GWS Security Ops Group (${space.name})`,
        description: `Provides security operation access in space ${space.name}`
      });
    }
    return groups;
  }

  const allGroups: WorkspaceGroup[] = [];
  const visitedEmails = new Set<string>();

  const queryAndAdd = async (
    saJson?: string,
    saEmail?: string,
    adminEmail?: string,
    domain?: string
  ) => {
    if ((!saJson && !saEmail) || !adminEmail) return;
    try {
      const admin = await getAdminClientForConfig(saJson, saEmail, adminEmail, 'LIVE', GROUP_SCOPE);
      if (!admin) return;

      let pageToken: string | undefined = undefined;
      let pageCount = 0;

      do {
        const response: {
          data: {
            groups?: Array<{ email?: string | null; name?: string | null; description?: string | null }>;
            nextPageToken?: string | null;
          };
        } = await admin.groups.list({
          ...(domain ? { domain } : { customer: 'my_customer' }),
          maxResults: 200,
          pageToken
        });

        const groups = response.data.groups || [];
        for (const g of groups) {
          if (!g.email) continue;
          const email = String(g.email).toLowerCase();
          if (!visitedEmails.has(email)) {
            visitedEmails.add(email);
            allGroups.push({
              email: String(g.email),
              name: String(g.name || g.email),
              description: g.description || undefined
            });
          }
        }

        pageToken = response.data.nextPageToken || undefined;
        pageCount++;
      } while (pageToken && pageCount < MAX_DIRECTORY_PAGES);
    } catch (error) {
      logStructured('ERROR', 'GOOGLE_API', `Error listing groups for operator ${adminEmail}`, {
        error: (error as Error).message
      });
    }
  };

  await queryAndAdd(
    config.serviceAccountJson || process.env.GWS_SERVICE_ACCOUNT_JSON,
    config.serviceAccountEmail,
    config.adminEmail,
    config.domain
  );

  for (const space of spaces) {
    const hasSpaceAuth =
      (space.serviceAccountJson && space.serviceAccountJson.trim() !== '') ||
      (space.serviceAccountEmail && space.serviceAccountEmail.trim() !== '');
    const saJson = hasSpaceAuth ? space.serviceAccountJson : config.serviceAccountJson;
    const saEmail = hasSpaceAuth ? space.serviceAccountEmail : config.serviceAccountEmail;
    const adminEmail = space.adminEmail || config.adminEmail;
    await queryAndAdd(saJson, saEmail, adminEmail, space.domain);
  }

  return allGroups;
}

// Deterministic MOCK directory membership & account state for local testing, demos, and automated tests
const MOCK_REMEDIATED_ORPHANS = new Set<string>();
const MOCK_EXTRA_GROUP_MEMBERS = new Map<string, Set<string>>();
const MOCK_USER_OVERRIDES = new Map<string, DirectoryAccountSnapshot>();

export function resetMockDirectoryState(): void {
  MOCK_REMEDIATED_ORPHANS.clear();
  MOCK_EXTRA_GROUP_MEMBERS.clear();
  MOCK_USER_OVERRIDES.clear();
}

export function setMockDirectoryUserForTests(
  email: string,
  snapshot: DirectoryAccountSnapshot
): void {
  MOCK_USER_OVERRIDES.set(email.toLowerCase().trim(), snapshot);
}

export function addMockDirectoryMemberForTests(groupEmail: string, memberEmail: string): void {
  const gKey = groupEmail.toLowerCase().trim();
  const mKey = memberEmail.toLowerCase().trim();
  MOCK_REMEDIATED_ORPHANS.delete(`${gKey}::${mKey}`);
  const members = MOCK_EXTRA_GROUP_MEMBERS.get(gKey) || new Set<string>();
  members.add(mKey);
  MOCK_EXTRA_GROUP_MEMBERS.set(gKey, members);
}

function getDefaultMockOrphansForGroup(groupEmail: string): string[] {
  const lower = groupEmail.toLowerCase();
  const base = ['orphaned-user@company.com'];
  if (lower.startsWith('gws-super-admins@')) {
    base.push('departed-contractor@company.com');
  } else if (lower.startsWith('gws-security-ops@')) {
    base.push('dormant-admin@company.com');
  }
  return base;
}

function getMockDirectorySnapshot(userEmail: string): DirectoryAccountSnapshot {
  const normalized = userEmail.toLowerCase().trim();
  const override = MOCK_USER_OVERRIDES.get(normalized);
  if (override) {
    return override;
  }

  const now = Date.now();
  if (normalized === 'departed-contractor@company.com') {
    return {
      email: normalized,
      existsInDirectory: true,
      suspended: true,
      archived: false,
      isAdmin: true,
      orgUnitPath: '/Offboarded/Contractors',
      lastLoginTime: new Date(now - 120 * 24 * 3600 * 1000).toISOString(),
      inactiveDays: 120
    };
  }
  if (normalized === 'dormant-admin@company.com') {
    return {
      email: normalized,
      existsInDirectory: true,
      suspended: false,
      archived: false,
      isAdmin: true,
      orgUnitPath: '/Engineering/Legacy',
      lastLoginTime: new Date(now - 95 * 24 * 3600 * 1000).toISOString(),
      inactiveDays: 95
    };
  }
  if (normalized === 'orphaned-user@company.com') {
    return {
      email: normalized,
      existsInDirectory: true,
      suspended: false,
      archived: false,
      isAdmin: false,
      orgUnitPath: '/Operations/SRE',
      lastLoginTime: new Date(now - 2 * 24 * 3600 * 1000).toISOString(),
      inactiveDays: 2
    };
  }

  return {
    email: normalized,
    existsInDirectory: true,
    suspended: false,
    archived: false,
    isAdmin: normalized === 'superadmin@company.com',
    orgUnitPath: '/Engineering',
    lastLoginTime: new Date(now - 1 * 24 * 3600 * 1000).toISOString(),
    inactiveDays: 1
  };
}

export async function addGroupMember(groupEmail: string, userEmail: string): Promise<void> {
  const { admin, isMock, spaceName } = await getAdminClientForGroup(groupEmail, GROUP_SCOPE);
  if (isMock || !admin) {
    const gKey = groupEmail.toLowerCase().trim();
    const uKey = userEmail.toLowerCase().trim();
    MOCK_REMEDIATED_ORPHANS.delete(`${gKey}::${uKey}`);
    const extra = MOCK_EXTRA_GROUP_MEMBERS.get(gKey) || new Set<string>();
    extra.add(uKey);
    MOCK_EXTRA_GROUP_MEMBERS.set(gKey, extra);
    logStructured('INFO', 'GOOGLE_MOCK', `Added ${userEmail} to ${groupEmail}`, { spaceName });
    return;
  }

  try {
    await admin.members.insert({
      groupKey: groupEmail,
      requestBody: {
        email: userEmail,
        role: 'MEMBER'
      }
    });
    logStructured('INFO', 'GOOGLE_API', `Added ${userEmail} to Workspace group ${groupEmail}`, {
      spaceName
    });
  } catch (error) {
    if (getGoogleErrorStatus(error) === 409) {
      logStructured(
        'WARNING',
        'GOOGLE_API',
        `User ${userEmail} is already a member of ${groupEmail}; treating insertion as idempotent`,
        { spaceName }
      );
      return;
    }
    logStructured('ERROR', 'GOOGLE_API', `Failed adding ${userEmail} to ${groupEmail}`, {
      spaceName,
      error: (error as Error).message
    });
    throw new Error(`Google Workspace group membership addition failed: ${(error as Error).message}`);
  }
}

export async function removeGroupMember(groupEmail: string, userEmail: string): Promise<void> {
  const { admin, isMock, spaceName } = await getAdminClientForGroup(groupEmail, GROUP_SCOPE);
  if (isMock || !admin) {
    const gKey = groupEmail.toLowerCase().trim();
    const uKey = userEmail.toLowerCase().trim();
    MOCK_REMEDIATED_ORPHANS.add(`${gKey}::${uKey}`);
    MOCK_EXTRA_GROUP_MEMBERS.get(gKey)?.delete(uKey);
    logStructured('INFO', 'GOOGLE_MOCK', `Removed ${userEmail} from ${groupEmail}`, { spaceName });
    return;
  }

  try {
    await admin.members.delete({
      groupKey: groupEmail,
      memberKey: userEmail
    });
    logStructured('INFO', 'GOOGLE_API', `Removed ${userEmail} from Workspace group ${groupEmail}`, {
      spaceName
    });
  } catch (error) {
    if (getGoogleErrorStatus(error) === 404) {
      logStructured(
        'WARNING',
        'GOOGLE_API',
        `Member ${userEmail} already absent from ${groupEmail}; treating revocation as idempotent`,
        { spaceName }
      );
      return;
    }
    logStructured('ERROR', 'GOOGLE_API', `Failed removing ${userEmail} from ${groupEmail}`, {
      spaceName,
      error: (error as Error).message
    });
    throw new Error(`Google Workspace group membership deletion failed: ${(error as Error).message}`);
  }
}

export async function listGroupMembers(groupEmail: string): Promise<string[]> {
  const { admin, isMock, spaceName } = await getAdminClientForGroup(groupEmail, GROUP_SCOPE);
  if (isMock || !admin) {
    logStructured('INFO', 'GOOGLE_MOCK', `Listing members for ${groupEmail}`, { spaceName });
    const gKey = groupEmail.toLowerCase().trim();
    const result = new Set<string>(['superadmin@company.com']);

    for (const candidate of getDefaultMockOrphansForGroup(gKey)) {
      if (!MOCK_REMEDIATED_ORPHANS.has(`${gKey}::${candidate}`)) {
        result.add(candidate);
      }
    }

    const extras = MOCK_EXTRA_GROUP_MEMBERS.get(gKey);
    if (extras) {
      for (const m of extras) {
        if (!MOCK_REMEDIATED_ORPHANS.has(`${gKey}::${m}`)) {
          result.add(m);
        }
      }
    }

    return Array.from(result);
  }

  try {
    const allMembers: string[] = [];
    let pageToken: string | undefined = undefined;
    let pageCount = 0;

    do {
      const response: {
        data: { members?: Array<{ email?: string | null }>; nextPageToken?: string | null };
      } = await admin.members.list({
        groupKey: groupEmail,
        maxResults: 200,
        pageToken
      });

      const members = response.data.members || [];
      for (const m of members) {
        if (m.email) {
          allMembers.push(String(m.email).toLowerCase());
        }
      }

      pageToken = response.data.nextPageToken || undefined;
      pageCount++;
    } while (pageToken && pageCount < MAX_DIRECTORY_PAGES);

    return allMembers;
  } catch (error) {
    logStructured('ERROR', 'GOOGLE_API', `Failed listing members for ${groupEmail}`, {
      spaceName,
      error: (error as Error).message
    });
    throw new Error(`Google Workspace group members list failed: ${(error as Error).message}`);
  }
}

/**
 * Inspects a Workspace user account via read-only Admin Directory API (`admin.directory.user.readonly`).
 * Gracefully degrades to `{ profile: null, scopeAvailable: false }` if the tenant has not yet
 * authorized the optional `admin.directory.user.readonly` Domain-Wide Delegation scope.
 */
export async function getDirectoryUserProfile(
  userEmail: string,
  groupEmailHint?: string
): Promise<{ profile: DirectoryAccountSnapshot | null; scopeAvailable: boolean }> {
  const hint = groupEmailHint || userEmail;
  const resolved = await resolveAdminCredentialsForGroup(hint);

  if (resolved.isMock) {
    return {
      profile: getMockDirectorySnapshot(userEmail),
      scopeAvailable: true
    };
  }

  const blockedUntil = USER_SCOPE_UNAVAILABLE_UNTIL.get(resolved.scopeCacheKey) || 0;
  if (blockedUntil > Date.now()) {
    return { profile: null, scopeAvailable: false };
  }

  try {
    const admin = await getAdminClientForConfig(
      resolved.saJson,
      resolved.saEmail,
      resolved.adminEmail,
      resolved.mode,
      USER_READONLY_SCOPE
    );
    if (!admin) {
      return { profile: null, scopeAvailable: false };
    }

    const res = await admin.users.get({
      userKey: userEmail,
      projection: 'basic'
    });

    const u = res.data;
    const lastLoginTime = u.lastLoginTime || undefined;
    let inactiveDays: number | undefined;
    if (lastLoginTime) {
      const parsed = Date.parse(lastLoginTime);
      // Google Directory API returns 1970-01-01T00:00:00.000Z when a user has never signed in
      if (Number.isFinite(parsed) && parsed > 0) {
        inactiveDays = Math.max(0, Math.floor((Date.now() - parsed) / (24 * 3600 * 1000)));
      } else {
        inactiveDays = 9999;
      }
    }

    return {
      scopeAvailable: true,
      profile: {
        email: String(u.primaryEmail || userEmail).toLowerCase(),
        existsInDirectory: true,
        suspended: Boolean(u.suspended),
        archived: Boolean(u.archived),
        isAdmin: Boolean(u.isAdmin),
        lastLoginTime,
        orgUnitPath: u.orgUnitPath || undefined,
        inactiveDays
      }
    };
  } catch (error) {
    const status = getGoogleErrorStatus(error);
    if (status === 404) {
      return {
        scopeAvailable: true,
        profile: {
          email: userEmail.toLowerCase().trim(),
          existsInDirectory: false,
          suspended: true
        }
      };
    }

    const msg = (error as Error).message || '';
    if (
      status === 401 ||
      status === 403 ||
      msg.includes('unauthorized_client') ||
      msg.includes('invalid_scope')
    ) {
      USER_SCOPE_UNAVAILABLE_UNTIL.set(resolved.scopeCacheKey, Date.now() + USER_SCOPE_RETRY_MS);
      logStructured(
        'WARNING',
        'GOOGLE_API',
        'Optional admin.directory.user.readonly scope unavailable; falling back to group-only orphan detection',
        { spaceName: resolved.spaceName }
      );
      return { profile: null, scopeAvailable: false };
    }

    logStructured('WARNING', 'GOOGLE_API', `User directory lookup failed for ${userEmail}`, {
      spaceName: resolved.spaceName,
      error: msg
    });
    return { profile: null, scopeAvailable: true };
  }
}
