import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import path from 'path';
import crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';
import {
  generateId,
  getConfig,
  saveConfig,
  getRequests,
  getRequestById,
  getActiveRequests,
  hasOtherActiveRequestForGrant,
  saveRequest,
  updateRequest,
  mutateRequest,
  getLogs,
  getAllLogs,
  addLog,
  getUsers,
  getUserByEmail,
  createUser,
  updateUser,
  deleteUser,
  hashPassword,
  verifyPassword,
  getSpaces,
  saveSpace,
  deleteSpace,
  saveSession,
  getSession,
  deleteSession,
  deleteSessionsByEmail,
  initDb,
  getOrphanFindings,
  mutateOrphanFinding
} from './db.js';
import {
  listGroups,
  addGroupMember,
  removeGroupMember,
  clearGoogleTokenCache
} from './google.js';
import {
  checkExpiredRequests,
  processScheduledGrants,
  runOrphanAttestationSweep
} from './scheduler.js';
import {
  COMPLIANCE_PRESETS,
  isValidIanaTimeZone,
  normalizeGovernanceConfig,
  OrphanAttestationConfigSchema
} from './governance.js';
import { registerPamGovernanceRoutes } from './pamRoutes.js';
import {
  JitRequest,
  JitApprovalEntry,
  User,
  UserRole,
  SpaceConfig,
  GroupJitPolicy,
  OrphanFinding
} from './types.js';
import { sendNotification, dispatchTestWebhook, validateWebhookUrlSyntax } from './notifications.js';
import { registerSseClient, broadcastEvent, logStructured } from './events.js';

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const IAP_KEYS_TTL_MS = 60 * 60 * 1000;

const oAuth2Client = new OAuth2Client();
let cachedIapPubkeys: Record<string, string> | null = null;
let cachedIapPubkeysExpiresAt = 0;

async function getIapPubkeysCached(forceRefresh = false): Promise<Record<string, string>> {
  if (!forceRefresh && cachedIapPubkeys && cachedIapPubkeysExpiresAt > Date.now()) {
    return cachedIapPubkeys;
  }
  const certs = await oAuth2Client.getIapPublicKeys();
  cachedIapPubkeys = certs.pubkeys;
  cachedIapPubkeysExpiresAt = Date.now() + IAP_KEYS_TTL_MS;
  return cachedIapPubkeys;
}

export function sanitizeCsvField(value: string): string {
  const str = String(value ?? '');
  const formulaSafe = /^[\t\r\n ]*[=+\-@]|^[\t\r]/.test(str) ? `'${str}` : str;
  return `"${formulaSafe.replace(/"/g, '""')}"`;
}

export function validateOptionalCredentialsJson(rawJson?: string): void {
  if (!rawJson || !rawJson.trim()) return;
  let parsed: { type?: unknown };
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('Invalid JSON credentials format.');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid JSON credentials format.');
  }
  if (parsed.type === 'service_account' && process.env.REQUIRE_KEYLESS_DWD === 'true') {
    throw new Error(
      'Raw service_account private keys are blocked by policy (REQUIRE_KEYLESS_DWD=true). Use keyless Workload Identity.'
    );
  }
  if (parsed.type !== 'service_account' && parsed.type !== 'external_account') {
    throw new Error(`Unsupported credentials type: ${String(parsed.type || 'unknown')}`);
  }
}

function validateOptionalWebhookUrl(urlStr?: string): string | undefined {
  if (urlStr === undefined) return undefined;
  const trimmed = urlStr.trim();
  if (trimmed === '') return '';
  validateWebhookUrlSyntax(trimmed);
  return trimmed;
}

const UserRoleSchema = z.enum(['REQUESTER', 'APPROVER', 'ADMIN', 'AUDITOR']);

const LoginSchema = z.object({
  email: z.string().trim().email('A valid email address is required.'),
  password: z.string().min(1, 'Password is required.').max(256, 'Password is too long.')
});

const GroupJitPolicySchema: z.ZodType<GroupJitPolicy> = z.object({
  groupEmail: z.string().trim().email('Policy groupEmail must be a valid email.'),
  requiredAttributes: z.array(z.string().trim().min(1).max(64)).default([]),
  autoApproval: z.boolean().optional(),
  maxDurationMinutes: z.coerce.number().int().min(5).max(240).optional(),
  requiredApprovals: z.coerce.number().int().min(1).max(2).optional(),
  allowBreakGlass: z.boolean().optional(),
  lastCertifiedAt: z.string().optional(),
  lastCertifiedBy: z.string().optional(),
  attestationDueAt: z.string().optional()
});

const UpdateConfigSchema = z.object({
  mode: z.enum(['MOCK', 'LIVE']).optional(),
  domain: z.string().trim().min(1, 'Domain cannot be empty.').max(253).optional(),
  serviceAccountJson: z.string().max(65536).optional(),
  serviceAccountEmail: z.string().trim().max(254).optional(),
  adminEmail: z.string().trim().max(254).optional(),
  autoApproval: z.boolean().optional(),
  groupPolicies: z.array(GroupJitPolicySchema).optional(),
  webhookUrl: z.string().trim().max(2048).optional(),
  eligibleAttributes: z.array(z.string().trim().min(1).max(64)).optional(),
  attestationIntervalDays: z.coerce
    .number()
    .int('Attestation interval must be a whole number of days.')
    .min(1, 'Attestation interval must be at least 1 day.')
    .max(3650, 'Attestation interval cannot exceed 3650 days.')
    .optional(),
  governance: OrphanAttestationConfigSchema.partial().optional(),
  complianceProfilePreset: z.enum(['STANDARD', 'SOC2_TYPE2', 'ISO27001', 'DORA_NIS2']).optional()
});

const CreateUserSchema = z.object({
  email: z.string().trim().email('A valid work email is required.'),
  name: z.string().trim().min(1, 'Display name is required.').max(120),
  role: UserRoleSchema,
  password: z
    .string()
    .min(8, 'Password policy error: Password must be at least 8 characters long.')
    .max(256, 'Password cannot exceed 256 characters.'),
  attributes: z.array(z.string().trim().min(1).max(64)).optional(),
  assignedSpaces: z.array(z.string().trim().min(1).max(128)).optional()
});

const UpdateUserSchema = z.object({
  name: z.string().trim().min(1, 'Display name is required.').max(120),
  role: UserRoleSchema,
  password: z.string().max(256).optional(),
  attributes: z.array(z.string().trim().min(1).max(64)).optional(),
  assignedSpaces: z.array(z.string().trim().min(1).max(128)).optional()
});

const SpaceMutationSchema = z.object({
  name: z.string().trim().min(1, 'Space name is required.').max(120),
  domain: z.string().trim().min(1, 'Workspace domain is required.').max(253),
  adminEmail: z.string().trim().email('A valid delegated operator email is required.'),
  serviceAccountJson: z.string().max(65536).optional(),
  serviceAccountEmail: z.string().trim().max(254).optional(),
  autoApproval: z.boolean().optional(),
  groupPolicies: z.array(GroupJitPolicySchema).optional(),
  webhookUrl: z.string().trim().max(2048).optional()
});

const AttestPolicySchema = z.object({
  groupEmail: z.string().trim().email('Valid group email is required.')
});

const TestWebhookSchema = z.object({
  webhookUrl: z.string().trim().min(1, 'Webhook URL is required.').max(2048)
});

const RemediateOrphanSchema = z.object({
  groupEmail: z.string().trim().email('Valid group email is required.'),
  memberEmail: z.string().trim().email('Valid member email is required.')
});

const CreateJitRequestSchema = z.object({
  groupEmail: z.string().trim().email('Invalid group email address.'),
  groupName: z
    .string()
    .trim()
    .min(1, 'Group name is required.')
    .max(200, 'Group name is too long.'),
  justification: z
    .string()
    .trim()
    .min(3, 'Justification must be at least 3 characters.')
    .max(2000, 'Justification cannot exceed 2000 characters.'),
  durationMinutes: z.coerce
    .number()
    .int('Duration must be a whole number of minutes.')
    .min(5, 'Duration must be at least 5 minutes.')
    .max(240, 'Duration cannot exceed 240 minutes (4 hours).'),
  ticketId: z
    .string()
    .trim()
    .max(64, 'Ticket ID cannot exceed 64 characters.')
    .regex(/^[A-Za-z0-9_#\-/:.\s]*$/, 'Ticket ID contains invalid characters.')
    .optional(),
  isBreakGlass: z.boolean().optional(),
  scheduledStartAt: z.string().trim().min(10).optional(),
  timeZone: z.string().trim().min(1).max(80).optional(),
  spaceId: z.string().trim().optional()
});

const ReviewActionSchema = z.object({
  reviewNote: z.string().trim().max(500, 'Review note cannot exceed 500 characters.').optional()
});

function sanitizeSpaceForClient(s: SpaceConfig, isAdmin: boolean): SpaceConfig {
  const hasServiceAccount = !!(s.serviceAccountJson && s.serviceAccountJson.trim() !== '');
  return {
    id: s.id,
    name: s.name,
    domain: s.domain,
    adminEmail: isAdmin ? s.adminEmail : '',
    ...(isAdmin
      ? {
          serviceAccountEmail: s.serviceAccountEmail,
          hasServiceAccount,
          webhookUrl: s.webhookUrl
        }
      : {}),
    autoApproval: s.autoApproval,
    groupPolicies: s.groupPolicies
  };
}

async function resolveSpaceSettings(groupEmail: string) {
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
    return {
      spaceId: space.id,
      spaceName: space.name,
      autoApproval: space.autoApproval,
      groupPolicies: space.groupPolicies || [],
      isSpace: true
    };
  }

  return {
    spaceId: undefined,
    spaceName: 'Global',
    autoApproval: config.autoApproval,
    groupPolicies: config.groupPolicies || [],
    isSpace: false
  };
}

function sendInternalError(
  res: express.Response,
  component: string,
  actionDesc: string,
  error: unknown
) {
  const msg = (error as Error)?.message || 'Unknown internal error';
  logStructured('ERROR', component, actionDesc, { error: msg });
  const isProd = process.env.NODE_ENV === 'production';
  return res.status(500).json({
    error: isProd ? `${actionDesc}. Check server logs for details.` : msg
  });
}

export interface CreateAppOptions {
  disableRateLimiting?: boolean;
}

export function createApp(options: CreateAppOptions = {}): express.Express {
  const app = express();

  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  const isProd = process.env.NODE_ENV === 'production' || process.env.AUTH_MODE === 'IAP';

  // Enterprise HTTP Security Headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https://*.googleusercontent.com; connect-src 'self' https://accounts.google.com https://*.google.com; frame-src 'self' https://accounts.google.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self' https://accounts.google.com"
    );
    if (isProd) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  if (!isProd) {
    logStructured('INFO', 'CORS', 'Development mode: enabling CORS for http://localhost:3000');
    app.use(
      cors({
        origin: 'http://localhost:3000',
        credentials: true
      })
    );
  } else {
    logStructured('INFO', 'CORS', 'Production/IAP mode: same-origin serving active');
  }

  app.use(express.json({ limit: '100kb' }));

  const passthrough: express.RequestHandler = (_req, _res, next) => next();

  const authLimiter = options.disableRateLimiting
    ? passthrough
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 15,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many authentication attempts, please try again after 15 minutes.' }
      });

  const apiLimiter = options.disableRateLimiting
    ? passthrough
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 120,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many requests, please try again later.' }
      });

  // Authentication middleware supporting IAP SSO or Local Bearer Token sessions
  const requireAuth = async (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    if (process.env.AUTH_MODE === 'IAP') {
      const iapEmailHeader = req.headers['x-goog-authenticated-user-email'] as string;
      const iapJwt = req.headers['x-goog-iap-jwt-assertion'] as string;

      if (!iapEmailHeader || !iapJwt) {
        return res
          .status(401)
          .json({ error: 'Unauthorized. Missing Google IAP authentication headers.' });
      }

      const audience = (process.env.IAP_AUDIENCE || '').trim();
      if (!audience) {
        logStructured('ERROR', 'SECURITY', 'AUTH_MODE is IAP, but IAP_AUDIENCE is not set');
        return res
          .status(500)
          .json({ error: 'Server Misconfiguration: IAP_AUDIENCE is not configured.' });
      }

      try {
        let ticket;
        try {
          const pubkeys = await getIapPubkeysCached(false);
          ticket = await oAuth2Client.verifySignedJwtWithCertsAsync(
            iapJwt,
            pubkeys,
            audience,
            ['https://cloud.google.com/iap']
          );
        } catch {
          // Retry once with refreshed IAP public keys in case of key rotation
          const freshPubkeys = await getIapPubkeysCached(true);
          ticket = await oAuth2Client.verifySignedJwtWithCertsAsync(
            iapJwt,
            freshPubkeys,
            audience,
            ['https://cloud.google.com/iap']
          );
        }
        const payload = ticket.getPayload();

        if (!payload || !payload.email) {
          return res.status(401).json({ error: 'Unauthorized. Invalid IAP JWT payload.' });
        }

        const email = payload.email.toLowerCase().trim();
        const user = await getUserByEmail(email);
        if (!user) {
          return res.status(403).json({
            error: `Access Denied. User '${email}' is not configured in the JIT portal. Please contact an administrator.`
          });
        }

        (req as any).user = user;
        next();
      } catch (err) {
        return res.status(401).json({
          error: `Unauthorized. Google IAP JWT verification failed: ${(err as Error).message}`
        });
      }
      return;
    }

    const authHeader = req.headers['authorization'];
    const rawToken =
      authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : undefined;

    if (!rawToken) {
      return res.status(401).json({ error: 'Unauthorized. Missing session token.' });
    }
    const session = await getSession(rawToken);
    if (!session || session.expiresAt <= Date.now()) {
      if (session) await deleteSession(rawToken);
      return res.status(401).json({ error: 'Unauthorized. Session has expired or is invalid.' });
    }
    const user = await getUserByEmail(session.email);
    if (!user) {
      return res.status(401).json({ error: 'User profile no longer exists.' });
    }
    (req as any).user = user;
    next();
  };

  const requireRole = (allowedRoles: UserRole[]) => {
    return (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const user = (req as any).user as User;
      if (!user || !allowedRoles.includes(user.role)) {
        return res.status(403).json({
          error: `Forbidden. Your role '${user?.role || 'Unknown'}' is not authorized to perform this action.`
        });
      }
      next();
    };
  };

  // Health & Readiness Probes
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  app.get('/readyz', async (_req, res) => {
    if (process.env.AUTH_MODE === 'IAP' && !(process.env.IAP_AUDIENCE || '').trim()) {
      return res
        .status(503)
        .json({ status: 'not_ready', reason: 'IAP_AUDIENCE is not configured' });
    }
    try {
      await initDb();
      return res.json({ status: 'ready', timestamp: new Date().toISOString() });
    } catch (err) {
      logStructured('ERROR', 'HEALTH', 'Readiness probe failed', {
        error: (err as Error).message
      });
      return res.status(503).json({ status: 'not_ready', reason: 'Database unavailable' });
    }
  });

  // Real-time Server-Sent Events stream (authenticated via Authorization header or IAP — never URL query tokens)
  app.get('/api/events', requireAuth, (req, res) => {
    const user = (req as any).user as User;
    const { accepted, unregister } = registerSseClient(res, user);
    if (!accepted) {
      return res.status(503).json({ error: 'Event stream capacity reached. Retry shortly.' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    res.write(
      `data: ${JSON.stringify({ type: 'CONNECTED', timestamp: new Date().toISOString() })}\n\n`
    );

    const heartbeat = setInterval(() => {
      try {
        res.write(`: heartbeat\n\n`);
      } catch {
        clearInterval(heartbeat);
        unregister();
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      unregister();
    });
  });

  // 1. Authentication Endpoints
  app.get('/api/auth/status', async (_req, res) => {
    const authMode = process.env.AUTH_MODE || 'LOCAL';
    let showBootstrapHint = false;
    if (authMode !== 'IAP' && process.env.NODE_ENV !== 'production') {
      try {
        const bootstrapUser = await getUserByEmail('superadmin@company.com');
        if (bootstrapUser && verifyPassword('password', bootstrapUser.password || '')) {
          showBootstrapHint = true;
        }
      } catch {
        showBootstrapHint = false;
      }
    }
    res.json({ authMode, showBootstrapHint });
  });

  app.post('/api/auth/login', authLimiter, async (req, res) => {
    if (process.env.AUTH_MODE === 'IAP') {
      return res
        .status(403)
        .json({ error: 'Local password authentication is disabled when AUTH_MODE is IAP.' });
    }
    try {
      const parsed = LoginSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: parsed.error.issues[0]?.message || 'Email and password are required.' });
      }
      const { email, password } = parsed.data;
      const user = await getUserByEmail(email);
      const isValid = verifyPassword(password, user?.password || '');
      if (!user || !isValid) {
        logStructured('WARNING', 'AUTH', `Failed login attempt for ${email}`);
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      if (user.password && !user.password.startsWith('v2:')) {
        const updatedUser = { ...user, password: hashPassword(password) };
        await updateUser(user.email, updatedUser);
      }

      const token = crypto.randomBytes(32).toString('hex');
      await saveSession(token, user.email, Date.now() + SESSION_TTL_MS);

      logStructured('INFO', 'AUTH', `Authenticated session for ${user.email}`);
      const { password: _, ...safeUser } = user;
      res.json({ token, user: safeUser });
    } catch (error) {
      return sendInternalError(res, 'AUTH', 'Login handler failed', error);
    }
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    const user = (req as any).user as User;
    const { password: _, ...safeUser } = user;
    res.json({
      user: safeUser,
      authMode: process.env.AUTH_MODE || 'LOCAL'
    });
  });

  app.post('/api/auth/logout', requireAuth, async (req, res) => {
    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring(7).trim();
      await deleteSession(token);
    }
    res.json({ success: true });
  });

  // 2. Config Endpoints
  app.get('/api/config', requireAuth, async (req, res) => {
    try {
      const user = (req as any).user as User;
      const isAdmin = user.role === 'ADMIN';
      const config = await getConfig();

      const governance = normalizeGovernanceConfig(config.governance);
      const basePayload = {
        mode: config.mode,
        domain: config.domain,
        autoApproval: config.autoApproval,
        groupPolicies: config.groupPolicies || [],
        eligibleAttributes: config.eligibleAttributes || [],
        attestationIntervalDays:
          config.attestationIntervalDays !== undefined ? config.attestationIntervalDays : 90,
        governance: isAdmin
          ? governance
          : {
              complianceProfile: governance.complianceProfile,
              maxScheduledLeadDays: governance.maxScheduledLeadDays,
              maxRecurringSpanDays: governance.maxRecurringSpanDays,
              lastSweepAt: governance.lastSweepAt
            }
      };

      if (!isAdmin) {
        return res.json(basePayload);
      }

      return res.json({
        ...basePayload,
        serviceAccountEmail: config.serviceAccountEmail || '',
        hasServiceAccount: !!(config.serviceAccountJson || process.env.GWS_SERVICE_ACCOUNT_JSON),
        adminEmail: config.adminEmail,
        webhookUrl: config.webhookUrl
      });
    } catch (error) {
      return sendInternalError(res, 'CONFIG', 'Failed to load configuration', error);
    }
  });

  app.post('/api/config', apiLimiter, requireAuth, requireRole(['ADMIN']), async (req, res) => {
    try {
      const parsed = UpdateConfigSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: parsed.error.issues[0]?.message || 'Invalid configuration payload.' });
      }

      const {
        mode,
        domain,
        serviceAccountJson,
        serviceAccountEmail,
        adminEmail,
        autoApproval,
        groupPolicies,
        webhookUrl,
        eligibleAttributes,
        attestationIntervalDays,
        governance: governanceInput,
        complianceProfilePreset
      } = parsed.data;
      const actor = ((req as any).user as User).email;

      if (serviceAccountJson !== undefined && serviceAccountJson.trim() !== '') {
        validateOptionalCredentialsJson(serviceAccountJson);
      }

      const validatedWebhook = validateOptionalWebhookUrl(webhookUrl);
      const currentConfig = await getConfig();
      const currentGovernance = normalizeGovernanceConfig(currentConfig.governance);

      let nextGovernance = currentGovernance;
      let presetAttestationDays: number | undefined;
      if (complianceProfilePreset) {
        const preset = COMPLIANCE_PRESETS[complianceProfilePreset];
        nextGovernance = normalizeGovernanceConfig({
          ...preset.governance,
          protectedPrincipals: currentGovernance.protectedPrincipals,
          lastSweepAt: currentGovernance.lastSweepAt
        });
        presetAttestationDays = preset.attestationIntervalDays;
      }
      if (governanceInput) {
        nextGovernance = normalizeGovernanceConfig({
          ...nextGovernance,
          ...governanceInput,
          lastSweepAt: currentGovernance.lastSweepAt
        });
      }

      const newConfig = {
        ...currentConfig,
        mode: mode || currentConfig.mode,
        domain: domain ? domain.toLowerCase() : currentConfig.domain,
        autoApproval: typeof autoApproval === 'boolean' ? autoApproval : currentConfig.autoApproval,
        adminEmail: adminEmail !== undefined ? adminEmail : currentConfig.adminEmail,
        serviceAccountJson:
          serviceAccountJson !== undefined ? serviceAccountJson : currentConfig.serviceAccountJson,
        serviceAccountEmail:
          serviceAccountEmail !== undefined
            ? serviceAccountEmail
            : currentConfig.serviceAccountEmail,
        groupPolicies:
          groupPolicies !== undefined ? groupPolicies : currentConfig.groupPolicies || [],
        webhookUrl: validatedWebhook !== undefined ? validatedWebhook : currentConfig.webhookUrl,
        eligibleAttributes:
          eligibleAttributes !== undefined
            ? eligibleAttributes
            : currentConfig.eligibleAttributes || [],
        attestationIntervalDays:
          attestationIntervalDays !== undefined
            ? attestationIntervalDays
            : presetAttestationDays !== undefined
              ? presetAttestationDays
              : currentConfig.attestationIntervalDays !== undefined
                ? currentConfig.attestationIntervalDays
                : 90,
        governance: nextGovernance
      };

      await saveConfig(newConfig);
      clearGoogleTokenCache();
      await addLog(
        actor,
        'UPDATE_CONFIG',
        `Updated system configuration. Mode: ${newConfig.mode}, AutoApproval: ${newConfig.autoApproval}, Profile: ${newConfig.governance.complianceProfile}`
      );
      broadcastEvent('CONFIG_UPDATED');

      res.json({
        success: true,
        config: {
          mode: newConfig.mode,
          domain: newConfig.domain,
          autoApproval: newConfig.autoApproval,
          serviceAccountEmail: newConfig.serviceAccountEmail || '',
          hasServiceAccount: !!(newConfig.serviceAccountJson || process.env.GWS_SERVICE_ACCOUNT_JSON),
          adminEmail: newConfig.adminEmail,
          groupPolicies: newConfig.groupPolicies,
          webhookUrl: newConfig.webhookUrl,
          eligibleAttributes: newConfig.eligibleAttributes,
          attestationIntervalDays: newConfig.attestationIntervalDays,
          governance: newConfig.governance
        }
      });
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  app.post(
    '/api/config/test-webhook',
    apiLimiter,
    requireAuth,
    requireRole(['ADMIN']),
    async (req, res) => {
      try {
        const parsed = TestWebhookSchema.safeParse(req.body);
        if (!parsed.success) {
          return res
            .status(400)
            .json({ error: parsed.error.issues[0]?.message || 'Webhook URL is required.' });
        }
        await dispatchTestWebhook(parsed.data.webhookUrl);
        res.json({ success: true });
      } catch (error) {
        res.status(400).json({ error: (error as Error).message });
      }
    }
  );

  app.post(
    '/api/config/policies/attest',
    apiLimiter,
    requireAuth,
    requireRole(['ADMIN']),
    async (req, res) => {
      try {
        const parsed = AttestPolicySchema.safeParse(req.body);
        if (!parsed.success) {
          return res
            .status(400)
            .json({ error: parsed.error.issues[0]?.message || 'Group Email is required.' });
        }
        const { groupEmail } = parsed.data;
        const actor = ((req as any).user as User).email;

        const config = await getConfig();
        const policyIndex = (config.groupPolicies || []).findIndex(
          (p) => p.groupEmail.toLowerCase() === groupEmail.toLowerCase()
        );
        if (policyIndex === -1) {
          return res.status(404).json({ error: 'Policy not found for this group.' });
        }

        const sweepResult = await runOrphanAttestationSweep({
          triggeredBy: actor,
          triggerType: 'POLICY_CERTIFY',
          spaceId: 'global',
          groupEmail
        });
        const orphanedMembers = sweepResult.orphanedMembersByGroup[groupEmail.toLowerCase()] || [];

        if (orphanedMembers.length > 0) {
          await sendNotification(groupEmail, {
            title: '⚠️ [SECURITY WARNING] Orphaned Access Detected',
            message: `During attestation review of global group ${groupEmail}, orphaned access was detected. Direct members with no active JIT session: ${orphanedMembers.join(', ')}.`
          });
          await addLog(
            'SYSTEM',
            'ORPHANED_ACCESS_DETECTED',
            `Orphaned members detected in group ${groupEmail}: ${orphanedMembers.join(', ')}`
          );
        }

        const intervalDays = config.attestationIntervalDays || 90;
        const now = new Date();
        const policy = config.groupPolicies![policyIndex];
        policy.lastCertifiedAt = now.toISOString();
        policy.lastCertifiedBy = actor;
        policy.attestationDueAt = new Date(
          now.getTime() + intervalDays * 24 * 3600000
        ).toISOString();

        await saveConfig(config);
        await addLog(
          actor,
          'ATTEST_POLICY',
          `Attested JIT policy for global group ${groupEmail}. Certified: ${now.toISOString()}`
        );
        broadcastEvent('POLICY_ATTESTED', { groupEmail }, { spaceId: 'global' });

        res.json({
          success: true,
          policy,
          orphanedMembers,
          findings: sweepResult.findings,
          campaign: sweepResult.campaign
        });
      } catch (error) {
        return sendInternalError(res, 'ATTESTATION', 'Failed to certify global policy', error);
      }
    }
  );

  app.post(
    '/api/spaces/:spaceId/policies/attest',
    apiLimiter,
    requireAuth,
    requireRole(['ADMIN']),
    async (req, res) => {
      try {
        const { spaceId } = req.params;
        const parsed = AttestPolicySchema.safeParse(req.body);
        if (!parsed.success) {
          return res
            .status(400)
            .json({ error: parsed.error.issues[0]?.message || 'Group Email is required.' });
        }
        const { groupEmail } = parsed.data;
        const actor = ((req as any).user as User).email;

        const spaces = await getSpaces();
        const spaceIndex = spaces.findIndex((s) => s.id === spaceId);
        if (spaceIndex === -1) {
          return res.status(404).json({ error: 'Space not found.' });
        }

        const space = spaces[spaceIndex];
        const policyIndex = (space.groupPolicies || []).findIndex(
          (p) => p.groupEmail.toLowerCase() === groupEmail.toLowerCase()
        );
        if (policyIndex === -1) {
          return res.status(404).json({ error: 'Policy not found for this group in space.' });
        }

        const config = await getConfig();
        const sweepResult = await runOrphanAttestationSweep({
          triggeredBy: actor,
          triggerType: 'POLICY_CERTIFY',
          spaceId,
          groupEmail
        });
        const orphanedMembers = sweepResult.orphanedMembersByGroup[groupEmail.toLowerCase()] || [];

        if (orphanedMembers.length > 0) {
          await sendNotification(groupEmail, {
            title: '⚠️ [SECURITY WARNING] Orphaned Access Detected',
            message: `During attestation review of group ${groupEmail} in Space [${space.name}], orphaned access was detected: ${orphanedMembers.join(', ')}.`
          });
          await addLog(
            'SYSTEM',
            'ORPHANED_ACCESS_DETECTED',
            `Orphaned members detected in space ${space.name} group ${groupEmail}: ${orphanedMembers.join(', ')}`
          );
        }

        const intervalDays = config.attestationIntervalDays || 90;
        const now = new Date();
        const policy = space.groupPolicies![policyIndex];
        policy.lastCertifiedAt = now.toISOString();
        policy.lastCertifiedBy = actor;
        policy.attestationDueAt = new Date(
          now.getTime() + intervalDays * 24 * 3600000
        ).toISOString();

        await saveSpace(space);
        await addLog(
          actor,
          'ATTEST_POLICY',
          `Attested JIT policy for group ${groupEmail} in Space ${space.name}. Certified: ${now.toISOString()}`
        );
        broadcastEvent('POLICY_ATTESTED', { groupEmail, spaceId }, { spaceId });

        res.json({
          success: true,
          policy,
          orphanedMembers,
          findings: sweepResult.findings,
          campaign: sweepResult.campaign
        });
      } catch (error) {
        return sendInternalError(res, 'ATTESTATION', 'Failed to certify space policy', error);
      }
    }
  );

  // One-Click Orphaned Member Remediation
  app.post(
    '/api/config/policies/remediate-orphan',
    apiLimiter,
    requireAuth,
    requireRole(['ADMIN']),
    async (req, res) => {
      try {
        const parsed = RemediateOrphanSchema.safeParse(req.body);
        if (!parsed.success) {
          return res
            .status(400)
            .json({ error: parsed.error.issues[0]?.message || 'Invalid input.' });
        }
        const { groupEmail, memberEmail } = parsed.data;
        const actor = ((req as any).user as User).email;
        const config = await getConfig();

        const policyExists = (config.groupPolicies || []).some(
          (p) => p.groupEmail.toLowerCase() === groupEmail.toLowerCase()
        );
        if (!policyExists) {
          return res.status(404).json({ error: 'Policy not found for this global group.' });
        }

        const lowerMember = memberEmail.toLowerCase();
        if (
          lowerMember === 'superadmin@company.com' ||
          lowerMember === (config.adminEmail || '').toLowerCase()
        ) {
          return res.status(400).json({ error: 'Cannot remove protected operator/admin account.' });
        }

        const activeRequests = await getActiveRequests();
        const hasActiveGrant = activeRequests.some(
          (r) =>
            r.groupEmail.toLowerCase() === groupEmail.toLowerCase() &&
            r.requesterEmail.toLowerCase() === lowerMember
        );
        if (hasActiveGrant) {
          return res.status(409).json({
            error: 'Member currently holds an active JIT lease. Revoke the active session instead.'
          });
        }

        await removeGroupMember(groupEmail, memberEmail);
        const openFindings = await getOrphanFindings();
        for (const f of openFindings) {
          if (
            (f.status === 'OPEN' || f.status === 'WAIVED') &&
            f.groupEmail.toLowerCase() === groupEmail.toLowerCase() &&
            f.memberEmail.toLowerCase() === lowerMember
          ) {
            await mutateOrphanFinding<OrphanFinding | undefined>(f.id, (cur) => {
              if (!cur) return { result: undefined };
              const next: OrphanFinding = {
                ...cur,
                status: 'REMEDIATED',
                resolvedAt: new Date().toISOString(),
                resolvedBy: actor,
                resolutionNote: 'Removed via policy access review remediation.'
              };
              return { next, result: next };
            });
          }
        }
        await addLog(
          actor,
          'REMEDIATE_ORPHANED_ACCESS',
          `Removed unauthorized direct member ${memberEmail} from global group ${groupEmail}`
        );
        await sendNotification(groupEmail, {
          title: '🛡️ Orphaned Access Remediated',
          message: `Administrator ${actor} removed unauthorized standing member ${memberEmail} from ${groupEmail}.`
        });
        broadcastEvent('ORPHAN_REMEDIATED', { groupEmail, memberEmail }, { adminOnly: true });

        res.json({ success: true });
      } catch (error) {
        return sendInternalError(res, 'REMEDIATION', 'Failed to remediate orphaned member', error);
      }
    }
  );

  app.post(
    '/api/spaces/:spaceId/policies/remediate-orphan',
    apiLimiter,
    requireAuth,
    requireRole(['ADMIN']),
    async (req, res) => {
      try {
        const { spaceId } = req.params;
        const parsed = RemediateOrphanSchema.safeParse(req.body);
        if (!parsed.success) {
          return res
            .status(400)
            .json({ error: parsed.error.issues[0]?.message || 'Invalid input.' });
        }
        const { groupEmail, memberEmail } = parsed.data;
        const actor = ((req as any).user as User).email;

        const spaces = await getSpaces();
        const space = spaces.find((s) => s.id === spaceId);
        if (!space) {
          return res.status(404).json({ error: 'Space not found.' });
        }

        const policyExists = (space.groupPolicies || []).some(
          (p) => p.groupEmail.toLowerCase() === groupEmail.toLowerCase()
        );
        if (!policyExists) {
          return res.status(404).json({ error: 'Policy not found for this group in space.' });
        }

        const config = await getConfig();
        const lowerMember = memberEmail.toLowerCase();
        if (
          lowerMember === 'superadmin@company.com' ||
          lowerMember === (space.adminEmail || '').toLowerCase() ||
          lowerMember === (config.adminEmail || '').toLowerCase()
        ) {
          return res.status(400).json({ error: 'Cannot remove protected operator/admin account.' });
        }

        const activeRequests = await getActiveRequests();
        const hasActiveGrant = activeRequests.some(
          (r) =>
            r.groupEmail.toLowerCase() === groupEmail.toLowerCase() &&
            r.requesterEmail.toLowerCase() === lowerMember
        );
        if (hasActiveGrant) {
          return res.status(409).json({
            error: 'Member currently holds an active JIT lease. Revoke the active session instead.'
          });
        }

        await removeGroupMember(groupEmail, memberEmail);
        const openFindings = await getOrphanFindings();
        for (const f of openFindings) {
          if (
            (f.status === 'OPEN' || f.status === 'WAIVED') &&
            f.groupEmail.toLowerCase() === groupEmail.toLowerCase() &&
            f.memberEmail.toLowerCase() === lowerMember
          ) {
            await mutateOrphanFinding<OrphanFinding | undefined>(f.id, (cur) => {
              if (!cur) return { result: undefined };
              const next: OrphanFinding = {
                ...cur,
                status: 'REMEDIATED',
                resolvedAt: new Date().toISOString(),
                resolvedBy: actor,
                resolutionNote: `Removed via Space '${space.name}' policy remediation.`
              };
              return { next, result: next };
            });
          }
        }
        await addLog(
          actor,
          'REMEDIATE_ORPHANED_ACCESS',
          `Removed unauthorized direct member ${memberEmail} from group ${groupEmail} in Space ${space.name}`
        );
        await sendNotification(groupEmail, {
          title: '🛡️ Orphaned Access Remediated',
          message: `Administrator ${actor} removed unauthorized standing member ${memberEmail} from ${groupEmail} (Space: ${space.name}).`
        });
        broadcastEvent(
          'ORPHAN_REMEDIATED',
          { groupEmail, memberEmail, spaceId },
          { adminOnly: true }
        );

        res.json({ success: true });
      } catch (error) {
        return sendInternalError(res, 'REMEDIATION', 'Failed to remediate orphaned member', error);
      }
    }
  );

  // 2.5. User Management Endpoints (ADMIN only)
  app.get('/api/users', requireAuth, requireRole(['ADMIN']), async (_req, res) => {
    try {
      const users = await getUsers();
      const safeUsers = users.map((u) => {
        const { password: _, ...safeUser } = u;
        return safeUser;
      });
      res.json(safeUsers);
    } catch (error) {
      return sendInternalError(res, 'USERS', 'Failed to fetch users', error);
    }
  });

  app.post('/api/users', apiLimiter, requireAuth, requireRole(['ADMIN']), async (req, res) => {
    try {
      const actor = ((req as any).user as User).email;
      const parsed = CreateUserSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: parsed.error.issues[0]?.message || 'Invalid user data.' });
      }

      const { email, name, role, password, attributes, assignedSpaces } = parsed.data;

      const newUser: User = {
        email: email.toLowerCase(),
        name,
        role,
        password,
        attributes: attributes || [],
        assignedSpaces: assignedSpaces || []
      };

      await createUser(newUser);
      await addLog(actor, 'CREATE_USER', `Created user account: ${newUser.email} with role ${role}`);

      const { password: _, ...safeNewUser } = newUser;
      res.status(201).json({ success: true, user: safeNewUser });
    } catch (error) {
      const message = (error as Error).message;
      if (message.includes('already exists')) {
        return res.status(409).json({ error: message });
      }
      return sendInternalError(res, 'USERS', 'Failed to create user', error);
    }
  });

  app.put('/api/users/:email', apiLimiter, requireAuth, requireRole(['ADMIN']), async (req, res) => {
    try {
      const actor = ((req as any).user as User).email;
      const emailToUpdate = req.params.email.toLowerCase().trim();
      const parsed = UpdateUserSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: parsed.error.issues[0]?.message || 'Invalid user update data.' });
      }

      const { name, role, password, attributes, assignedSpaces } = parsed.data;

      const passwordChanged = Boolean(password && password.trim() !== '');
      if (passwordChanged && password!.length < 8) {
        return res
          .status(400)
          .json({ error: 'Password policy error: Password must be at least 8 characters long.' });
      }

      if (emailToUpdate === actor.toLowerCase() && role !== 'ADMIN') {
        return res
          .status(400)
          .json({ error: 'Lockout Guard: You cannot demote your own Admin role.' });
      }

      const existingUser = await getUserByEmail(emailToUpdate);
      if (!existingUser) {
        return res.status(404).json({ error: `User with email ${emailToUpdate} not found.` });
      }
      const roleChanged = existingUser.role !== role;

      const updatedUser: User = {
        email: emailToUpdate,
        name,
        role,
        password: password || '',
        attributes: attributes ?? existingUser.attributes ?? [],
        assignedSpaces: assignedSpaces ?? existingUser.assignedSpaces ?? []
      };

      await updateUser(emailToUpdate, updatedUser);

      if ((passwordChanged || roleChanged) && emailToUpdate !== actor.toLowerCase()) {
        await deleteSessionsByEmail(emailToUpdate);
      }

      await addLog(actor, 'UPDATE_USER', `Updated user account: ${emailToUpdate}`);

      const { password: _, ...safeUpdated } = updatedUser;
      res.json({ success: true, user: safeUpdated });
    } catch (error) {
      return sendInternalError(res, 'USERS', 'Failed to update user', error);
    }
  });

  app.delete(
    '/api/users/:email',
    apiLimiter,
    requireAuth,
    requireRole(['ADMIN']),
    async (req, res) => {
      try {
        const actor = ((req as any).user as User).email;
        const emailToDelete = req.params.email.toLowerCase().trim();

        if (emailToDelete === actor.toLowerCase()) {
          return res
            .status(400)
            .json({ error: 'Lockout Guard: You cannot delete your own active Admin account.' });
        }

        const existingUser = await getUserByEmail(emailToDelete);
        if (!existingUser) {
          return res.status(404).json({ error: `User with email ${emailToDelete} not found.` });
        }

        await deleteSessionsByEmail(emailToDelete);
        await deleteUser(emailToDelete);
        await addLog(actor, 'DELETE_USER', `Deleted user account: ${emailToDelete}`);

        res.json({ success: true });
      } catch (error) {
        return sendInternalError(res, 'USERS', 'Failed to delete user', error);
      }
    }
  );

  // 2.7. Spaces CRUD Endpoints
  app.get('/api/spaces', requireAuth, async (req, res) => {
    try {
      const spaces = await getSpaces();
      const user = (req as any).user as User;
      const isAdmin = user.role === 'ADMIN';
      const isAuditor = user.role === 'AUDITOR';

      const visibleSpaces =
        isAdmin || isAuditor
          ? spaces
          : spaces.filter((s) => (user.assignedSpaces || []).includes(s.id));

      res.json(visibleSpaces.map((s) => sanitizeSpaceForClient(s, isAdmin)));
    } catch (error) {
      return sendInternalError(res, 'SPACES', 'Failed to list spaces', error);
    }
  });

  app.post('/api/spaces', apiLimiter, requireAuth, requireRole(['ADMIN']), async (req, res) => {
    try {
      const actor = ((req as any).user as User).email;
      const parsed = SpaceMutationSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: parsed.error.issues[0]?.message || 'Invalid space configuration.' });
      }

      const {
        name,
        domain,
        adminEmail,
        serviceAccountJson,
        serviceAccountEmail,
        autoApproval,
        groupPolicies,
        webhookUrl
      } = parsed.data;

      if (serviceAccountJson && serviceAccountJson.trim() !== '') {
        validateOptionalCredentialsJson(serviceAccountJson);
      }
      const validatedWebhook = validateOptionalWebhookUrl(webhookUrl);

      const newSpace: SpaceConfig = {
        id: generateId('space'),
        name,
        domain: domain.toLowerCase(),
        adminEmail: adminEmail.toLowerCase(),
        serviceAccountJson:
          serviceAccountJson && serviceAccountJson.trim() !== '' ? serviceAccountJson : undefined,
        serviceAccountEmail: serviceAccountEmail || undefined,
        autoApproval: Boolean(autoApproval),
        groupPolicies: groupPolicies || [],
        webhookUrl: validatedWebhook || undefined
      };

      await saveSpace(newSpace);
      clearGoogleTokenCache();
      await addLog(
        actor,
        'CREATE_SPACE',
        `Created space '${newSpace.name}' for domain '${newSpace.domain}'`
      );
      broadcastEvent('CONFIG_UPDATED');
      res.status(201).json({ success: true, space: sanitizeSpaceForClient(newSpace, true) });
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  app.put('/api/spaces/:id', apiLimiter, requireAuth, requireRole(['ADMIN']), async (req, res) => {
    try {
      const actor = ((req as any).user as User).email;
      const { id } = req.params;
      const parsed = SpaceMutationSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: parsed.error.issues[0]?.message || 'Invalid space configuration.' });
      }

      const existingSpaces = await getSpaces();
      const existingSpace = existingSpaces.find((s) => s.id === id);
      if (!existingSpace) {
        return res.status(404).json({ error: 'Space not found.' });
      }

      const {
        name,
        domain,
        adminEmail,
        serviceAccountJson,
        serviceAccountEmail,
        autoApproval,
        groupPolicies,
        webhookUrl
      } = parsed.data;

      if (serviceAccountJson && serviceAccountJson.trim() !== '') {
        validateOptionalCredentialsJson(serviceAccountJson);
      }
      const validatedWebhook = validateOptionalWebhookUrl(webhookUrl);

      const resolvedSaJson =
        serviceAccountJson !== undefined
          ? serviceAccountJson.trim() !== ''
            ? serviceAccountJson
            : undefined
          : existingSpace.serviceAccountJson;

      const updatedSpace: SpaceConfig = {
        id,
        name,
        domain: domain.toLowerCase(),
        adminEmail: adminEmail.toLowerCase(),
        serviceAccountJson: resolvedSaJson,
        serviceAccountEmail: serviceAccountEmail || undefined,
        autoApproval: Boolean(autoApproval),
        groupPolicies: groupPolicies || [],
        webhookUrl: validatedWebhook || undefined
      };

      await saveSpace(updatedSpace);
      clearGoogleTokenCache();
      await addLog(actor, 'UPDATE_SPACE', `Updated space '${updatedSpace.name}' config.`);
      broadcastEvent('CONFIG_UPDATED');
      res.json({ success: true, space: sanitizeSpaceForClient(updatedSpace, true) });
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  app.delete(
    '/api/spaces/:id',
    apiLimiter,
    requireAuth,
    requireRole(['ADMIN']),
    async (req, res) => {
      try {
        const actor = ((req as any).user as User).email;
        const { id } = req.params;

        const existingSpaces = await getSpaces();
        if (!existingSpaces.some((s) => s.id === id)) {
          return res.status(404).json({ error: 'Space not found.' });
        }

        await deleteSpace(id);
        clearGoogleTokenCache();
        await addLog(actor, 'DELETE_SPACE', `Deleted space with ID ${id}`);
        broadcastEvent('CONFIG_UPDATED');
        res.json({ success: true });
      } catch (error) {
        return sendInternalError(res, 'SPACES', 'Failed to delete space', error);
      }
    }
  );

  // 3. Groups Endpoints
  app.get('/api/groups', requireAuth, async (req, res) => {
    try {
      const user = (req as any).user as User;
      const groups = await listGroups();

      if (user.role === 'ADMIN') {
        return res.json(groups);
      }

      const config = await getConfig();
      const spaces = await getSpaces();
      const assigned = user.assignedSpaces || [];
      const allowedGroupEmails = new Set<string>();

      if (user.role === 'AUDITOR' || assigned.includes('global')) {
        for (const policy of config.groupPolicies || []) {
          allowedGroupEmails.add(policy.groupEmail.toLowerCase());
        }
      }

      for (const space of spaces) {
        if (user.role === 'AUDITOR' || assigned.includes(space.id)) {
          for (const policy of space.groupPolicies || []) {
            allowedGroupEmails.add(policy.groupEmail.toLowerCase());
          }
        }
      }

      return res.json(groups.filter((g) => allowedGroupEmails.has(g.email.toLowerCase())));
    } catch (error) {
      return sendInternalError(res, 'GROUPS', 'Failed to list groups', error);
    }
  });

  // 4. Requests Endpoints
  app.get('/api/requests', requireAuth, async (req, res) => {
    try {
      const requests = await getRequests();
      const user = (req as any).user as User;

      if (user.role === 'ADMIN' || user.role === 'AUDITOR') {
        return res.json(requests);
      }

      const userEmail = user.email.toLowerCase();
      if (user.role === 'REQUESTER') {
        return res.json(requests.filter((r) => r.requesterEmail.toLowerCase() === userEmail));
      }

      // APPROVER sees their own requests plus requests in their assigned spaces
      const assigned = user.assignedSpaces || [];
      const filtered = requests.filter((r) => {
        const isOwner = r.requesterEmail.toLowerCase() === userEmail;
        const rSpace = r.spaceId || 'global';
        return isOwner || assigned.includes(rSpace);
      });

      res.json(filtered);
    } catch (error) {
      return sendInternalError(res, 'REQUESTS', 'Failed to list requests', error);
    }
  });

  app.post(
    '/api/requests',
    apiLimiter,
    requireAuth,
    requireRole(['REQUESTER', 'APPROVER', 'ADMIN']),
    async (req, res) => {
      try {
        const parsedBody = CreateJitRequestSchema.safeParse(req.body);
        if (!parsedBody.success) {
          const firstIssue = parsedBody.error.issues[0];
          return res
            .status(400)
            .json({ error: firstIssue ? firstIssue.message : 'Invalid request payload.' });
        }

        const {
          groupEmail,
          groupName,
          justification,
          durationMinutes,
          ticketId: rawTicketId,
          isBreakGlass,
          scheduledStartAt: rawScheduledStartAt,
          timeZone: rawTimeZone,
          spaceId: requestedSpaceId
        } = parsedBody.data;
        const cleanTicketId =
          rawTicketId && rawTicketId.trim() !== '' ? rawTicketId.trim() : undefined;
        const isScheduledGrant = Boolean(rawScheduledStartAt);
        const cleanTimeZone = rawTimeZone?.trim() || (isScheduledGrant ? 'UTC' : undefined);

        if (isBreakGlass && isScheduledGrant) {
          return res.status(400).json({
            error: 'Emergency break-glass cannot be combined with a future scheduled start time.'
          });
        }

        if (cleanTimeZone && !isValidIanaTimeZone(cleanTimeZone)) {
          return res.status(400).json({ error: `Invalid IANA time zone '${cleanTimeZone}'.` });
        }

        const config = await getConfig();
        const governance = normalizeGovernanceConfig(config.governance);
        let scheduledStartIso: string | undefined;
        let scheduledEndIso: string | undefined;

        if (isScheduledGrant && rawScheduledStartAt) {
          const startMs = Date.parse(rawScheduledStartAt);
          const nowMs = Date.now();
          const maxLeadMs = governance.maxScheduledLeadDays * 24 * 3600 * 1000;
          if (!Number.isFinite(startMs) || startMs < nowMs + 30_000) {
            return res.status(400).json({
              error: 'Scheduled start time must be a valid timestamp at least 30 seconds in the future.'
            });
          }
          if (startMs - nowMs > maxLeadMs) {
            return res.status(400).json({
              error: `Scheduled start exceeds compliance policy lead-time limit of ${governance.maxScheduledLeadDays} days.`
            });
          }
          scheduledStartIso = new Date(startMs).toISOString();
          scheduledEndIso = new Date(startMs + durationMinutes * 60000).toISOString();
        }

        const user = (req as any).user as User;
        const requesterEmail = user.email;

        const resolvedSettings = await resolveSpaceSettings(groupEmail);
        const targetSpace = resolvedSettings.spaceId || 'global';

        // Never trust client-supplied spaceId to move a request into another space's approval queue
        if (requestedSpaceId && requestedSpaceId !== targetSpace) {
          return res.status(400).json({
            error: `Space mismatch: group '${groupEmail}' belongs to space '${resolvedSettings.spaceName}'.`
          });
        }

        if (user.role !== 'ADMIN') {
          const assigned = user.assignedSpaces || [];
          if (!assigned.includes(targetSpace)) {
            return res.status(403).json({
              error: `Access Denied. You are not authorized to submit JIT requests for the space '${resolvedSettings.spaceName}'.`
            });
          }
        }

        // Strict allowlist enforcement: only groups with an explicit JIT policy may be requested
        const policy = resolvedSettings.groupPolicies.find(
          (p) => p.groupEmail.toLowerCase() === groupEmail.toLowerCase()
        );
        if (!policy) {
          return res.status(403).json({
            error: `Access Denied. Group '${groupEmail}' is not configured as an eligible JIT group in '${resolvedSettings.spaceName}'.`
          });
        }

        if (policy.requiredAttributes && policy.requiredAttributes.length > 0) {
          const userAttrs = user.attributes || [];
          const missingAttributes = policy.requiredAttributes.filter(
            (attr) => !userAttrs.includes(attr)
          );
          if (missingAttributes.length > 0) {
            return res.status(403).json({
              error: `Access Denied. Membership in this group requires authorization tags: ${missingAttributes.join(', ')}`
            });
          }
        }

        // Prevent duplicate overlapping ACTIVE, PENDING, or SCHEDULED leases for the same requester + group
        const existingRequests = await getRequests();
        const duplicateLease = existingRequests.find((r) => {
          if (
            r.requesterEmail.toLowerCase() !== requesterEmail.toLowerCase() ||
            r.groupEmail.toLowerCase() !== groupEmail.toLowerCase()
          ) {
            return false;
          }
          if (!isScheduledGrant) {
            return (
              r.status === 'ACTIVE' ||
              (r.status === 'PENDING' && !r.scheduledStartAt)
            );
          }
          if (r.status !== 'ACTIVE' && r.status !== 'PENDING' && r.status !== 'SCHEDULED') {
            return false;
          }
          const reqStart = Date.parse(scheduledStartIso!);
          const reqEnd = Date.parse(scheduledEndIso!);
          const existStart = r.scheduledStartAt
            ? Date.parse(r.scheduledStartAt)
            : Date.parse(r.activatedAt || r.requestedAt);
          const existEnd = r.scheduledEndAt
            ? Date.parse(r.scheduledEndAt)
            : r.expiresAt
              ? Date.parse(r.expiresAt)
              : existStart + r.durationMinutes * 60000;
          return reqStart < existEnd && existStart < reqEnd;
        });
        if (duplicateLease) {
          return res.status(409).json({
            error: isScheduledGrant
              ? 'An overlapping active, pending, or scheduled PAM grant already exists for this window.'
              : duplicateLease.status === 'ACTIVE'
                ? 'You already have an active lease for this group. Use +30m extension if more time is needed.'
                : 'You already have a pending request awaiting approval for this group.'
          });
        }

        const maxAllowedDuration = policy.maxDurationMinutes || 240;
        if (!isBreakGlass && durationMinutes > maxAllowedDuration) {
          return res.status(400).json({
            error: `Requested duration (${durationMinutes}m) exceeds policy maximum of ${maxAllowedDuration} minutes for this group.`
          });
        }

        // Emergency Break-Glass Elevation Path
        if (isBreakGlass) {
          if (!policy.allowBreakGlass) {
            return res.status(403).json({
              error: 'Emergency break-glass elevation is not permitted by policy for this group.'
            });
          }
          const canBreakGlass =
            user.role === 'ADMIN' || (user.attributes || []).includes('oncall');
          if (!canBreakGlass) {
            return res.status(403).json({
              error: "Emergency break-glass requires the 'oncall' attribute or ADMIN role."
            });
          }
          if (!cleanTicketId || cleanTicketId.length < 3) {
            return res.status(400).json({
              error:
                'An incident or ticket ID (e.g. INC-1234) is mandatory for break-glass elevation.'
            });
          }

          const bgDuration = Math.min(durationMinutes, 30);
          const nowIso = new Date().toISOString();

          await addGroupMember(groupEmail, requesterEmail);

          const bgRequest: JitRequest = {
            id: generateId('req'),
            requesterEmail,
            groupEmail,
            groupName,
            justification,
            ticketId: cleanTicketId,
            isBreakGlass: true,
            durationMinutes: bgDuration,
            requestedAt: nowIso,
            status: 'ACTIVE',
            approverEmail: 'SYSTEM (Break-Glass)',
            approvedAt: nowIso,
            activatedAt: nowIso,
            expiresAt: new Date(Date.now() + bgDuration * 60000).toISOString(),
            spaceId: resolvedSettings.spaceId
          };

          await saveRequest(bgRequest);
          await addLog(
            requesterEmail,
            'BREAK_GLASS_JIT',
            `EMERGENCY BREAK-GLASS activated for ${groupName} (${bgDuration}m, Ticket: ${cleanTicketId}, Space: ${resolvedSettings.spaceName}). Reason: ${justification}`
          );

          await sendNotification(groupEmail, {
            title: '🚨 EMERGENCY BREAK-GLASS ACTIVATED',
            message: `On-call responder ${requesterEmail} invoked emergency break-glass access to ${groupName} (${resolvedSettings.spaceName}) under incident ${cleanTicketId}.`,
            requestDetails: {
              id: bgRequest.id,
              requesterEmail,
              groupEmail,
              durationMinutes: bgDuration,
              justification,
              ticketId: cleanTicketId,
              isBreakGlass: true,
              status: 'ACTIVE'
            }
          });

          broadcastEvent(
            'REQUEST_CREATED',
            { requestId: bgRequest.id, isBreakGlass: true },
            { spaceId: bgRequest.spaceId, requesterEmail }
          );
          return res.status(201).json({ success: true, request: bgRequest });
        }

        const requiredApprovals =
          policy.requiredApprovals && policy.requiredApprovals >= 2 ? 2 : 1;

        const newRequest: JitRequest = {
          id: generateId('req'),
          requesterEmail,
          groupEmail,
          groupName,
          justification,
          ticketId: cleanTicketId,
          grantType: isScheduledGrant ? 'SCHEDULED' : 'IMMEDIATE',
          ...(isScheduledGrant
            ? {
                scheduledStartAt: scheduledStartIso,
                scheduledEndAt: scheduledEndIso,
                timeZone: cleanTimeZone
              }
            : {}),
          durationMinutes,
          requestedAt: new Date().toISOString(),
          status: 'PENDING',
          approvals: [],
          requiredApprovals,
          spaceId: resolvedSettings.spaceId
        };

        await addLog(
          requesterEmail,
          isScheduledGrant ? 'REQUEST_SCHEDULED_PAM' : 'REQUEST_JIT',
          `Requested ${isScheduledGrant ? `scheduled PAM window starting ${scheduledStartIso} (${cleanTimeZone})` : 'temporary membership'} in ${groupName} for ${durationMinutes}m${cleanTicketId ? ` [${cleanTicketId}]` : ''} (Space: ${resolvedSettings.spaceName}). Reason: ${justification}`
        );

        const isAutoApproved = resolvedSettings.autoApproval || Boolean(policy.autoApproval);
        if (isAutoApproved && isScheduledGrant) {
          const nowIso = new Date().toISOString();
          newRequest.status = 'SCHEDULED';
          newRequest.approverEmail = 'SYSTEM (Auto-Approved)';
          newRequest.approvedAt = nowIso;

          await saveRequest(newRequest);
          await addLog(
            'SYSTEM',
            'SCHEDULE_PAM_GRANT',
            `Scheduled auto-approved PAM grant ${newRequest.id} for ${requesterEmail} in ${groupName} (${scheduledStartIso} → ${scheduledEndIso})`
          );

          await sendNotification(groupEmail, {
            title: '📅 Scheduled PAM Grant APPROVED (Auto-Approved)',
            message: `Scheduled PAM grant for ${requesterEmail} to ${groupName} (${resolvedSettings.spaceName}) is queued to activate at ${scheduledStartIso}.`,
            requestDetails: {
              id: newRequest.id,
              requesterEmail,
              groupEmail,
              durationMinutes,
              justification,
              ticketId: cleanTicketId,
              scheduledStartAt: scheduledStartIso,
              timeZone: cleanTimeZone,
              status: 'SCHEDULED'
            }
          });

          broadcastEvent(
            'REQUEST_CREATED',
            { requestId: newRequest.id },
            { spaceId: newRequest.spaceId, requesterEmail }
          );
          return res.status(201).json({ success: true, request: newRequest });
        }

        if (isAutoApproved) {
          try {
            await addGroupMember(groupEmail, requesterEmail);

            newRequest.status = 'ACTIVE';
            newRequest.activatedAt = new Date().toISOString();
            newRequest.expiresAt = new Date(Date.now() + durationMinutes * 60000).toISOString();
            newRequest.approverEmail = 'SYSTEM (Auto-Approved)';
            newRequest.approvedAt = new Date().toISOString();

            await saveRequest(newRequest);
            await addLog(
              'SYSTEM',
              'ACTIVATE_JIT',
              `Added ${requesterEmail} to group ${groupName} (Auto-Approved, Space: ${resolvedSettings.spaceName}). Expiry: ${newRequest.expiresAt}`
            );

            await sendNotification(groupEmail, {
              title: 'JIT Request APPROVED (Auto-Approved)',
              message: `JIT request for ${requesterEmail} to join group ${groupName} in Space ${resolvedSettings.spaceName} was automatically approved and activated.`,
              requestDetails: {
                id: newRequest.id,
                requesterEmail,
                groupEmail,
                durationMinutes,
                justification,
                ticketId: cleanTicketId,
                status: 'ACTIVE'
              }
            });

            broadcastEvent(
              'REQUEST_CREATED',
              { requestId: newRequest.id },
              { spaceId: newRequest.spaceId, requesterEmail }
            );
            return res.status(201).json({ success: true, request: newRequest });
          } catch (err) {
            newRequest.status = 'PENDING';
            await saveRequest(newRequest);
            await addLog(
              'SYSTEM',
              'ACTIVATE_ERROR',
              `Failed adding ${requesterEmail} to group ${groupName}: ${(err as Error).message}`
            );

            await sendNotification(groupEmail, {
              title: 'JIT Request PENDING (Auto-Activation Failed)',
              message: `JIT request for ${requesterEmail} to join group ${groupName} failed automatic provisioning: ${(err as Error).message}`,
              requestDetails: {
                id: newRequest.id,
                requesterEmail,
                groupEmail,
                durationMinutes,
                justification,
                ticketId: cleanTicketId,
                status: 'PENDING'
              }
            });

            broadcastEvent(
              'REQUEST_CREATED',
              { requestId: newRequest.id },
              { spaceId: newRequest.spaceId, requesterEmail }
            );
            return res.status(502).json({
              success: false,
              error: `Auto-approval failed to provision group membership: ${(err as Error).message}`,
              request: newRequest
            });
          }
        } else {
          await saveRequest(newRequest);

          await sendNotification(groupEmail, {
            title: isScheduledGrant ? '📅 Scheduled PAM Request PENDING' : 'JIT Request PENDING',
            message: `${isScheduledGrant ? `Scheduled PAM grant (${scheduledStartIso}, ${cleanTimeZone})` : 'JIT request'} for ${requesterEmail} to join group ${groupName} (Space: ${resolvedSettings.spaceName}) is pending peer approval (${requiredApprovals} required).`,
            requestDetails: {
              id: newRequest.id,
              requesterEmail,
              groupEmail,
              durationMinutes,
              justification,
              ticketId: cleanTicketId,
              scheduledStartAt: scheduledStartIso,
              timeZone: cleanTimeZone,
              status: 'PENDING'
            }
          });

          broadcastEvent(
            'REQUEST_CREATED',
            { requestId: newRequest.id },
            { spaceId: newRequest.spaceId, requesterEmail }
          );
          res.status(201).json({ success: true, request: newRequest });
        }
      } catch (error) {
        return sendInternalError(res, 'REQUESTS', 'Failed to create JIT request', error);
      }
    }
  );

  app.post(
    '/api/requests/:id/approve',
    apiLimiter,
    requireAuth,
    requireRole(['APPROVER', 'ADMIN']),
    async (req, res) => {
      try {
        const { id } = req.params;
        const parsed = ReviewActionSchema.safeParse(req.body || {});
        if (!parsed.success) {
          return res
            .status(400)
            .json({ error: parsed.error.issues[0]?.message || 'Invalid review input.' });
        }
        const cleanNote =
          parsed.data.reviewNote && parsed.data.reviewNote.trim() !== ''
            ? parsed.data.reviewNote.trim()
            : undefined;

        const approver = (req as any).user as User;
        const approverEmail = approver.email;
        const nowIso = new Date().toISOString();

        type ApprovalTxResult =
          | { outcome: 'ERROR'; statusCode: number; error: string }
          | {
              outcome: 'PARTIAL';
              request: JitRequest;
              approvedCount: number;
              requiredCount: number;
            }
          | {
              outcome: 'SCHEDULED';
              request: JitRequest;
              updatedApprovals: JitApprovalEntry[];
            }
          | {
              outcome: 'READY_TO_PROVISION';
              previous: JitRequest;
              claimed: JitRequest;
              updatedApprovals: JitApprovalEntry[];
            };

        const txResult = await mutateRequest<ApprovalTxResult>(id, (request) => {
          if (!request) {
            return { result: { outcome: 'ERROR', statusCode: 404, error: 'Request not found.' } };
          }
          if (request.status !== 'PENDING') {
            return {
              result: {
                outcome: 'ERROR',
                statusCode: 400,
                error: `Cannot approve request in ${request.status} status.`
              }
            };
          }
          if (request.requesterEmail.toLowerCase() === approverEmail.toLowerCase()) {
            return {
              result: {
                outcome: 'ERROR',
                statusCode: 400,
                error:
                  'Self-approval is not allowed. An independent peer must authorize your request.'
              }
            };
          }

          const targetSpace = request.spaceId || 'global';
          if (
            approver.role !== 'ADMIN' &&
            !(approver.assignedSpaces || []).includes(targetSpace)
          ) {
            return {
              result: {
                outcome: 'ERROR',
                statusCode: 403,
                error: `Forbidden. You are not authorized to approve requests for space '${targetSpace}'.`
              }
            };
          }

          const existingApprovals: JitApprovalEntry[] = request.approvals || [];
          if (
            existingApprovals.some(
              (a) => a.approverEmail.toLowerCase() === approverEmail.toLowerCase()
            )
          ) {
            return {
              result: {
                outcome: 'ERROR',
                statusCode: 400,
                error:
                  'You have already recorded your approval. Another independent peer must complete the quorum.'
              }
            };
          }

          const updatedApprovals: JitApprovalEntry[] = [
            ...existingApprovals,
            { approverEmail, approvedAt: nowIso, ...(cleanNote ? { note: cleanNote } : {}) }
          ];
          const requiredCount =
            request.requiredApprovals && request.requiredApprovals >= 2
              ? request.requiredApprovals
              : 1;

          if (updatedApprovals.length < requiredCount) {
            const partialRequest: JitRequest = {
              ...request,
              approvals: updatedApprovals,
              reviewNote: cleanNote || request.reviewNote
            };
            return {
              next: partialRequest,
              result: {
                outcome: 'PARTIAL',
                request: partialRequest,
                approvedCount: updatedApprovals.length,
                requiredCount
              }
            };
          }

          // If this is a future-scheduled PAM grant, transition to SCHEDULED without provisioning yet
          if (request.scheduledStartAt) {
            const startMs = Date.parse(request.scheduledStartAt);
            const endMs = request.scheduledEndAt
              ? Date.parse(request.scheduledEndAt)
              : startMs + request.durationMinutes * 60000;
            if (Number.isFinite(endMs) && endMs <= Date.now()) {
              return {
                result: {
                  outcome: 'ERROR',
                  statusCode: 400,
                  error: 'Scheduled PAM window has already ended and cannot be approved.'
                }
              };
            }
            if (Number.isFinite(startMs) && startMs > Date.now()) {
              const scheduledReq: JitRequest = {
                ...request,
                status: 'SCHEDULED',
                approvals: updatedApprovals,
                approverEmail: updatedApprovals.map((a) => a.approverEmail).join(', '),
                approvedAt: nowIso,
                reviewNote: cleanNote || request.reviewNote
              };
              return {
                next: scheduledReq,
                result: {
                  outcome: 'SCHEDULED',
                  request: scheduledReq,
                  updatedApprovals
                }
              };
            }
          }

          // Atomically transition to intermediate APPROVED state before invoking Google Directory API
          const claimed: JitRequest = {
            ...request,
            status: 'APPROVED',
            approvals: updatedApprovals,
            approverEmail: updatedApprovals.map((a) => a.approverEmail).join(', '),
            approvedAt: nowIso,
            reviewNote: cleanNote || request.reviewNote
          };
          return {
            next: claimed,
            result: {
              outcome: 'READY_TO_PROVISION',
              previous: request,
              claimed,
              updatedApprovals
            }
          };
        });

        if (txResult.outcome === 'ERROR') {
          return res.status(txResult.statusCode).json({ error: txResult.error });
        }

        if (txResult.outcome === 'PARTIAL') {
          const { request: partialRequest, approvedCount, requiredCount } = txResult;
          await addLog(
            approverEmail,
            'APPROVE_JIT',
            `Recorded peer approval (${approvedCount}/${requiredCount}) on ${partialRequest.id} for ${partialRequest.requesterEmail}${cleanNote ? ` — Note: ${cleanNote}` : ''}`
          );
          await sendNotification(partialRequest.groupEmail, {
            title: `JIT Request Quorum Progress (${approvedCount}/${requiredCount})`,
            message: `${approverEmail} recorded approval ${approvedCount} of ${requiredCount} for ${partialRequest.requesterEmail} (${partialRequest.groupName}). Awaiting one additional peer approver.`,
            requestDetails: {
              id: partialRequest.id,
              requesterEmail: partialRequest.requesterEmail,
              groupEmail: partialRequest.groupEmail,
              durationMinutes: partialRequest.durationMinutes,
              justification: partialRequest.justification,
              ticketId: partialRequest.ticketId,
              reviewNote: cleanNote,
              status: 'PENDING'
            }
          });
          broadcastEvent(
            'REQUEST_UPDATED',
            { requestId: partialRequest.id },
            { spaceId: partialRequest.spaceId, requesterEmail: partialRequest.requesterEmail }
          );
          return res.json({ success: true, quorumPending: true, request: partialRequest });
        }

        if (txResult.outcome === 'SCHEDULED') {
          const { request: scheduledRequest, updatedApprovals } = txResult;
          const allApproversLabel = updatedApprovals.map((a) => a.approverEmail).join(', ');
          await addLog(
            approverEmail,
            'APPROVE_JIT',
            `Approved scheduled PAM request ${scheduledRequest.id} for ${scheduledRequest.requesterEmail}${cleanNote ? ` — Note: ${cleanNote}` : ''}`
          );
          await addLog(
            'SYSTEM',
            'SCHEDULE_PAM_GRANT',
            `Queued PAM grant ${scheduledRequest.id} for ${scheduledRequest.requesterEmail} in ${scheduledRequest.groupName}. Activation at ${scheduledRequest.scheduledStartAt}`
          );
          await sendNotification(scheduledRequest.groupEmail, {
            title: '📅 Scheduled PAM Grant APPROVED',
            message: `Scheduled PAM grant for ${scheduledRequest.requesterEmail} to ${scheduledRequest.groupName} was approved by ${allApproversLabel}. Access will automatically activate at ${scheduledRequest.scheduledStartAt}.`,
            requestDetails: {
              id: scheduledRequest.id,
              requesterEmail: scheduledRequest.requesterEmail,
              groupEmail: scheduledRequest.groupEmail,
              durationMinutes: scheduledRequest.durationMinutes,
              justification: scheduledRequest.justification,
              ticketId: scheduledRequest.ticketId,
              scheduledStartAt: scheduledRequest.scheduledStartAt,
              timeZone: scheduledRequest.timeZone,
              reviewNote: cleanNote || scheduledRequest.reviewNote,
              status: 'SCHEDULED'
            }
          });
          broadcastEvent(
            'REQUEST_UPDATED',
            { requestId: scheduledRequest.id },
            { spaceId: scheduledRequest.spaceId, requesterEmail: scheduledRequest.requesterEmail }
          );
          return res.json({ success: true, request: scheduledRequest });
        }

        const { previous, claimed, updatedApprovals } = txResult;
        try {
          await addGroupMember(claimed.groupEmail, claimed.requesterEmail);

          const activatedAt = new Date().toISOString();
          const allApproversLabel = updatedApprovals.map((a) => a.approverEmail).join(', ');
          const computedExpiry =
            claimed.scheduledEndAt && Date.parse(claimed.scheduledEndAt) > Date.now()
              ? claimed.scheduledEndAt
              : new Date(Date.now() + claimed.durationMinutes * 60000).toISOString();
          const activeRequest: JitRequest = {
            ...claimed,
            status: 'ACTIVE',
            activatedAt,
            expiresAt: computedExpiry
          };

          await updateRequest(activeRequest);
          await addLog(
            approverEmail,
            'APPROVE_JIT',
            `Approved JIT request ${activeRequest.id} for ${activeRequest.requesterEmail}${cleanNote ? ` — Note: ${cleanNote}` : ''}`
          );
          await addLog(
            'SYSTEM',
            'ACTIVATE_JIT',
            `Added ${activeRequest.requesterEmail} to group ${activeRequest.groupName}. Expiry: ${activeRequest.expiresAt}`
          );

          await sendNotification(activeRequest.groupEmail, {
            title: 'JIT Request APPROVED',
            message: `JIT request for ${activeRequest.requesterEmail} to join group ${activeRequest.groupName} has been approved by ${allApproversLabel} and is now active.`,
            requestDetails: {
              id: activeRequest.id,
              requesterEmail: activeRequest.requesterEmail,
              groupEmail: activeRequest.groupEmail,
              durationMinutes: activeRequest.durationMinutes,
              justification: activeRequest.justification,
              ticketId: activeRequest.ticketId,
              reviewNote: cleanNote || activeRequest.reviewNote,
              status: 'ACTIVE'
            }
          });

          broadcastEvent(
            'REQUEST_UPDATED',
            { requestId: activeRequest.id },
            { spaceId: activeRequest.spaceId, requesterEmail: activeRequest.requesterEmail }
          );
          res.json({ success: true, request: activeRequest });
        } catch (err) {
          // Roll back to prior PENDING state so provisioning can be retried
          await updateRequest(previous);
          await addLog(
            approverEmail,
            'APPROVE_ERROR',
            `Failed adding member for request ${claimed.id}: ${(err as Error).message}`
          );
          res
            .status(502)
            .json({ error: `Provisioning group membership failed: ${(err as Error).message}` });
        }
      } catch (error) {
        return sendInternalError(res, 'REQUESTS', 'Failed to approve request', error);
      }
    }
  );

  app.post(
    '/api/requests/:id/deny',
    apiLimiter,
    requireAuth,
    requireRole(['APPROVER', 'ADMIN']),
    async (req, res) => {
      try {
        const { id } = req.params;
        const parsed = ReviewActionSchema.safeParse(req.body || {});
        if (!parsed.success) {
          return res
            .status(400)
            .json({ error: parsed.error.issues[0]?.message || 'Invalid review input.' });
        }
        const cleanNote =
          parsed.data.reviewNote && parsed.data.reviewNote.trim() !== ''
            ? parsed.data.reviewNote.trim()
            : undefined;

        const approver = (req as any).user as User;
        const approverEmail = approver.email;

        type DenyTxResult =
          | { outcome: 'ERROR'; statusCode: number; error: string }
          | { outcome: 'DENIED'; request: JitRequest };

        const txResult = await mutateRequest<DenyTxResult>(id, (request) => {
          if (!request) {
            return { result: { outcome: 'ERROR', statusCode: 404, error: 'Request not found.' } };
          }
          if (request.status !== 'PENDING') {
            return {
              result: {
                outcome: 'ERROR',
                statusCode: 400,
                error: `Cannot deny request in ${request.status} status.`
              }
            };
          }
          if (request.requesterEmail.toLowerCase() === approverEmail.toLowerCase()) {
            return {
              result: {
                outcome: 'ERROR',
                statusCode: 400,
                error: 'Self-denial via peer approval is not allowed.'
              }
            };
          }

          const targetSpace = request.spaceId || 'global';
          if (
            approver.role !== 'ADMIN' &&
            !(approver.assignedSpaces || []).includes(targetSpace)
          ) {
            return {
              result: {
                outcome: 'ERROR',
                statusCode: 403,
                error: `Forbidden. You are not authorized to deny requests for space '${targetSpace}'.`
              }
            };
          }

          const denied: JitRequest = {
            ...request,
            status: 'DENIED',
            approverEmail,
            approvedAt: new Date().toISOString(),
            reviewNote: cleanNote
          };
          return { next: denied, result: { outcome: 'DENIED', request: denied } };
        });

        if (txResult.outcome === 'ERROR') {
          return res.status(txResult.statusCode).json({ error: txResult.error });
        }

        const updatedRequest = txResult.request;
        await addLog(
          approverEmail,
          'DENY_JIT',
          `Denied membership request ${updatedRequest.id} for ${updatedRequest.requesterEmail}${cleanNote ? ` — Reason: ${cleanNote}` : ''}`
        );

        await sendNotification(updatedRequest.groupEmail, {
          title: 'JIT Request DENIED',
          message: `JIT request for ${updatedRequest.requesterEmail} to join group ${updatedRequest.groupName} was rejected by ${approverEmail}.`,
          requestDetails: {
            id: updatedRequest.id,
            requesterEmail: updatedRequest.requesterEmail,
            groupEmail: updatedRequest.groupEmail,
            durationMinutes: updatedRequest.durationMinutes,
            justification: updatedRequest.justification,
            ticketId: updatedRequest.ticketId,
            reviewNote: cleanNote,
            status: 'DENIED'
          }
        });

        broadcastEvent(
          'REQUEST_UPDATED',
          { requestId: updatedRequest.id },
          { spaceId: updatedRequest.spaceId, requesterEmail: updatedRequest.requesterEmail }
        );
        res.json({ success: true, request: updatedRequest });
      } catch (error) {
        return sendInternalError(res, 'REQUESTS', 'Failed to deny request', error);
      }
    }
  );

  // Extend Active JIT Session (+30 minutes, max 2 extensions, within policy maxDurationMinutes)
  app.post('/api/requests/:id/extend', apiLimiter, requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const user = (req as any).user as User;
      const actor = user.email;

      const existing = await getRequestById(id);
      if (!existing) {
        return res.status(404).json({ error: 'Request not found.' });
      }

      const resolvedSettings = await resolveSpaceSettings(existing.groupEmail);
      const policy = resolvedSettings.groupPolicies.find(
        (p) => p.groupEmail.toLowerCase() === existing.groupEmail.toLowerCase()
      );
      const maxAllowed = policy?.maxDurationMinutes || 240;

      type ExtendTxResult =
        | { outcome: 'ERROR'; statusCode: number; error: string }
        | { outcome: 'EXTENDED'; request: JitRequest };

      const txResult = await mutateRequest<ExtendTxResult>(id, (request) => {
        if (!request) {
          return { result: { outcome: 'ERROR', statusCode: 404, error: 'Request not found.' } };
        }
        if (request.status !== 'ACTIVE' || !request.expiresAt) {
          return {
            result: {
              outcome: 'ERROR',
              statusCode: 400,
              error: 'Only active sessions can be extended.'
            }
          };
        }
        if (request.isBreakGlass) {
          return {
            result: {
              outcome: 'ERROR',
              statusCode: 400,
              error:
                'Emergency break-glass sessions cannot be extended. Submit a standard peer-reviewed request.'
            }
          };
        }

        const isOwner = request.requesterEmail.toLowerCase() === actor.toLowerCase();
        if (!isOwner && user.role !== 'ADMIN') {
          return {
            result: {
              outcome: 'ERROR',
              statusCode: 403,
              error: 'Only the session owner or an Administrator can extend an active session.'
            }
          };
        }

        const currentExtensions = request.extendedCount || 0;
        if (currentExtensions >= 2) {
          return {
            result: {
              outcome: 'ERROR',
              statusCode: 400,
              error: 'Maximum of 2 session extensions (+60m total) reached for this elevation.'
            }
          };
        }

        if (request.durationMinutes + 30 > maxAllowed) {
          return {
            result: {
              outcome: 'ERROR',
              statusCode: 400,
              error: `Cannot extend beyond policy maximum duration of ${maxAllowed} minutes.`
            }
          };
        }

        const newExpiresAt = new Date(
          Math.max(Date.now(), new Date(request.expiresAt).getTime()) + 30 * 60000
        ).toISOString();

        const updated: JitRequest = {
          ...request,
          durationMinutes: request.durationMinutes + 30,
          expiresAt: newExpiresAt,
          extendedCount: currentExtensions + 1
        };
        return { next: updated, result: { outcome: 'EXTENDED', request: updated } };
      });

      if (txResult.outcome === 'ERROR') {
        return res.status(txResult.statusCode).json({ error: txResult.error });
      }

      const updatedRequest = txResult.request;
      await addLog(
        actor,
        'EXTEND_JIT',
        `Extended active JIT session ${updatedRequest.id} for ${updatedRequest.groupName} by +30m (New expiry: ${updatedRequest.expiresAt})`
      );

      await sendNotification(updatedRequest.groupEmail, {
        title: 'JIT Session EXTENDED (+30m)',
        message: `${actor} extended active JIT membership in ${updatedRequest.groupName} by 30 minutes.`,
        requestDetails: {
          id: updatedRequest.id,
          requesterEmail: updatedRequest.requesterEmail,
          groupEmail: updatedRequest.groupEmail,
          durationMinutes: updatedRequest.durationMinutes,
          justification: updatedRequest.justification,
          ticketId: updatedRequest.ticketId,
          status: 'ACTIVE'
        }
      });

      broadcastEvent(
        'REQUEST_UPDATED',
        { requestId: updatedRequest.id },
        { spaceId: updatedRequest.spaceId, requesterEmail: updatedRequest.requesterEmail }
      );
      res.json({ success: true, request: updatedRequest });
    } catch (error) {
      return sendInternalError(res, 'REQUESTS', 'Failed to extend active session', error);
    }
  });

  app.post('/api/requests/:id/revoke', apiLimiter, requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const user = (req as any).user as User;
      const actor = user.email;

      type RevokeTxResult =
        | { outcome: 'ERROR'; statusCode: number; error: string }
        | { outcome: 'CLAIMED'; previous: JitRequest; revoked: JitRequest };

      const txResult = await mutateRequest<RevokeTxResult>(id, (request) => {
        if (!request) {
          return { result: { outcome: 'ERROR', statusCode: 404, error: 'Request not found.' } };
        }
        if (request.status !== 'ACTIVE') {
          return {
            result: {
              outcome: 'ERROR',
              statusCode: 400,
              error: `Cannot revoke request in ${request.status} status.`
            }
          };
        }
        if (user.role === 'AUDITOR') {
          return {
            result: {
              outcome: 'ERROR',
              statusCode: 403,
              error: 'Forbidden. Auditors are not authorized to revoke access.'
            }
          };
        }
        if (
          user.role === 'REQUESTER' &&
          request.requesterEmail.toLowerCase() !== actor.toLowerCase()
        ) {
          return {
            result: {
              outcome: 'ERROR',
              statusCode: 403,
              error: 'Forbidden. Requesters are only allowed to revoke their own sessions.'
            }
          };
        }

        const targetSpace = request.spaceId || 'global';
        if (
          user.role === 'APPROVER' &&
          request.requesterEmail.toLowerCase() !== actor.toLowerCase() &&
          !(user.assignedSpaces || []).includes(targetSpace)
        ) {
          return {
            result: {
              outcome: 'ERROR',
              statusCode: 403,
              error: `Forbidden. You are not authorized to revoke requests in space '${targetSpace}'.`
            }
          };
        }

        const revoked: JitRequest = {
          ...request,
          status: 'REVOKED',
          revokedAt: new Date().toISOString()
        };
        return { next: revoked, result: { outcome: 'CLAIMED', previous: request, revoked } };
      });

      if (txResult.outcome === 'ERROR') {
        return res.status(txResult.statusCode).json({ error: txResult.error });
      }

      const { previous, revoked } = txResult;
      try {
        const stillHasOtherActiveLease = await hasOtherActiveRequestForGrant(
          revoked.id,
          revoked.requesterEmail,
          revoked.groupEmail
        );
        if (!stillHasOtherActiveLease) {
          await removeGroupMember(revoked.groupEmail, revoked.requesterEmail);
        }

        await addLog(
          actor,
          'REVOKE_JIT',
          `Manually removed ${revoked.requesterEmail} from group ${revoked.groupName}`
        );

        await sendNotification(revoked.groupEmail, {
          title: 'JIT Request REVOKED',
          message: `JIT access for ${revoked.requesterEmail} to group ${revoked.groupName} was manually revoked by ${actor}.`,
          requestDetails: {
            id: revoked.id,
            requesterEmail: revoked.requesterEmail,
            groupEmail: revoked.groupEmail,
            durationMinutes: revoked.durationMinutes,
            justification: revoked.justification,
            ticketId: revoked.ticketId,
            isBreakGlass: revoked.isBreakGlass,
            status: 'REVOKED'
          }
        });

        broadcastEvent(
          'REQUEST_UPDATED',
          { requestId: revoked.id },
          { spaceId: revoked.spaceId, requesterEmail: revoked.requesterEmail }
        );
        res.json({ success: true, request: revoked });
      } catch (err) {
        await updateRequest(previous);
        res.status(502).json({ error: `Revocation failed: ${(err as Error).message}` });
      }
    } catch (error) {
      return sendInternalError(res, 'REQUESTS', 'Failed to revoke request', error);
    }
  });

  // Cancel a PENDING or SCHEDULED PAM grant before activation
  app.post('/api/requests/:id/cancel', apiLimiter, requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const user = (req as any).user as User;
      const actor = user.email;

      type CancelTxResult =
        | { outcome: 'ERROR'; statusCode: number; error: string }
        | { outcome: 'CANCELLED'; request: JitRequest };

      const txResult = await mutateRequest<CancelTxResult>(id, (request) => {
        if (!request) {
          return { result: { outcome: 'ERROR', statusCode: 404, error: 'Request not found.' } };
        }
        if (request.status !== 'PENDING' && request.status !== 'SCHEDULED') {
          return {
            result: {
              outcome: 'ERROR',
              statusCode: 400,
              error: `Only PENDING or SCHEDULED grants can be cancelled (current: ${request.status}).`
            }
          };
        }
        if (user.role === 'AUDITOR') {
          return {
            result: {
              outcome: 'ERROR',
              statusCode: 403,
              error: 'Forbidden. Auditors cannot cancel grants.'
            }
          };
        }
        const isOwner = request.requesterEmail.toLowerCase() === actor.toLowerCase();
        const targetSpace = request.spaceId || 'global';
        const allowed =
          user.role === 'ADMIN' ||
          isOwner ||
          (user.role === 'APPROVER' && (user.assignedSpaces || []).includes(targetSpace));

        if (!allowed) {
          return {
            result: {
              outcome: 'ERROR',
              statusCode: 403,
              error: 'Forbidden. You are not authorized to cancel this request.'
            }
          };
        }

        const cancelled: JitRequest = {
          ...request,
          status: 'CANCELLED',
          cancelledAt: new Date().toISOString(),
          cancelledBy: actor
        };
        return { next: cancelled, result: { outcome: 'CANCELLED', request: cancelled } };
      });

      if (txResult.outcome === 'ERROR') {
        return res.status(txResult.statusCode).json({ error: txResult.error });
      }

      const cancelledReq = txResult.request;
      await addLog(
        actor,
        'CANCEL_SCHEDULED_PAM',
        `Cancelled ${cancelledReq.grantType || 'JIT'} request ${cancelledReq.id} for ${cancelledReq.requesterEmail} -> ${cancelledReq.groupEmail}`
      );
      await sendNotification(cancelledReq.groupEmail, {
        title: 'PAM Grant CANCELLED',
        message: `${actor} cancelled scheduled/pending PAM grant ${cancelledReq.id} for ${cancelledReq.requesterEmail} (${cancelledReq.groupName}).`,
        requestDetails: {
          id: cancelledReq.id,
          requesterEmail: cancelledReq.requesterEmail,
          groupEmail: cancelledReq.groupEmail,
          durationMinutes: cancelledReq.durationMinutes,
          justification: cancelledReq.justification,
          ticketId: cancelledReq.ticketId,
          scheduledStartAt: cancelledReq.scheduledStartAt,
          timeZone: cancelledReq.timeZone,
          status: 'CANCELLED'
        }
      });
      broadcastEvent(
        'REQUEST_UPDATED',
        { requestId: cancelledReq.id },
        { spaceId: cancelledReq.spaceId, requesterEmail: cancelledReq.requesterEmail }
      );
      return res.json({ success: true, request: cancelledReq });
    } catch (error) {
      return sendInternalError(res, 'REQUESTS', 'Failed to cancel PAM grant', error);
    }
  });

  // 4.5. Cloud Scheduler / Internal Expiration Trigger Endpoint (Cloud Run scale-to-zero safe)
  const verifyCronSecret = (req: express.Request): boolean => {
    const configuredSecret = (process.env.CRON_SECRET || '').trim();
    const providedSecret = (
      (req.headers['x-cron-secret'] as string) ||
      (req.headers['authorization']?.startsWith('Bearer ')
        ? req.headers['authorization'].substring(7)
        : '') ||
      ''
    ).trim();

    if (!configuredSecret || !providedSecret) {
      return false;
    }
    const bufA = Buffer.from(configuredSecret, 'utf-8');
    const bufB = Buffer.from(providedSecret, 'utf-8');
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
  };

  app.post('/api/internal/cron/expire', apiLimiter, async (req, res) => {
    if (verifyCronSecret(req)) {
      try {
        const scheduled = await processScheduledGrants();
        const revokedCount = await checkExpiredRequests();
        return res.json({
          success: true,
          revokedCount,
          ...scheduled,
          timestamp: new Date().toISOString()
        });
      } catch (err) {
        return sendInternalError(res, 'CRON', 'Expiration cron failed', err);
      }
    }

    return requireAuth(req, res, () => {
      return requireRole(['ADMIN'])(req, res, async () => {
        try {
          const scheduled = await processScheduledGrants();
          const revokedCount = await checkExpiredRequests();
          return res.json({
            success: true,
            revokedCount,
            ...scheduled,
            timestamp: new Date().toISOString()
          });
        } catch (err) {
          return sendInternalError(res, 'CRON', 'Manual expiration trigger failed', err);
        }
      });
    });
  });

  // Register Recurring PAM Schedules, Orphan Account Attestation, Governance Pack, and Cron Routes
  registerPamGovernanceRoutes(app, {
    requireAuth,
    requireRole,
    apiLimiter,
    verifyCronSecret,
    sanitizeCsvField,
    resolveSpaceSettings,
    sendInternalError
  });

  // 5. Logs Endpoints
  app.get('/api/logs', requireAuth, requireRole(['ADMIN', 'AUDITOR']), async (_req, res) => {
    try {
      const logs = await getLogs();
      res.json(logs);
    } catch (error) {
      return sendInternalError(res, 'LOGS', 'Failed to read audit logs', error);
    }
  });

  app.get('/api/logs/export', requireAuth, requireRole(['ADMIN', 'AUDITOR']), async (_req, res) => {
    try {
      const logs = await getAllLogs();

      const csvRows = [['ID', 'Timestamp', 'Actor', 'Action', 'Details']];
      for (const log of logs) {
        csvRows.push([log.id, log.timestamp, log.actor, log.action, log.details]);
      }
      const csvContent = csvRows.map((row) => row.map(sanitizeCsvField).join(',')).join('\n');

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename=gws-jit-audit-logs-${Date.now()}.csv`
      );
      res.status(200).send(csvContent);
    } catch (error) {
      return sendInternalError(res, 'LOGS', 'Failed to export audit logs', error);
    }
  });

  // 6. Documentation Endpoints
  app.get('/api/docs', requireAuth, async (req, res) => {
    try {
      const fs = await import('fs/promises');
      const type = req.query.type === 'manual' ? 'USER_MANUAL.md' : 'README.md';

      let docPath = '';
      const possiblePaths = [
        path.join(process.cwd(), type),
        path.join(process.cwd(), '..', type),
        path.join(__dirname, '..', '..', type),
        path.join(__dirname, '..', type)
      ];

      for (const p of possiblePaths) {
        try {
          await fs.access(p);
          docPath = p;
          break;
        } catch {
          // Check next candidate path
        }
      }

      if (!docPath) {
        throw new Error(`File ${type} not found in any standard location.`);
      }

      const content = await fs.readFile(docPath, 'utf8');
      res.json({ content });
    } catch (error) {
      logStructured('ERROR', 'DOCS', 'Documentation read error', {
        error: (error as Error).message
      });
      res.status(500).json({ error: 'Failed to read system documentation.' });
    }
  });

  // Serve frontend static assets in production
  const frontendDistPath = path.join(__dirname, '../../frontend/dist');
  app.use(express.static(frontendDistPath));

  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) {
      return next();
    }
    res.sendFile(path.join(frontendDistPath, 'index.html'), (err) => {
      if (err) {
        next();
      }
    });
  });

  // Return clean JSON 404 for unknown API paths
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  return app;
}
