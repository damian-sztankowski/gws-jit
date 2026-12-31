import * as fs from 'fs/promises';
import * as path from 'path';
import { Firestore, FieldValue } from '@google-cloud/firestore';
import crypto from 'crypto';
import {
  JitRequest,
  AppConfig,
  AuditLog,
  User,
  SpaceConfig,
  PamSchedule,
  OrphanFinding,
  AttestationCampaign
} from './types.js';
import { createDefaultGovernanceConfig, normalizeGovernanceConfig } from './governance.js';
import { logStructured } from './events.js';

const PBKDF2_ITERATIONS = 210000;
const DUMMY_SALT = '00000000000000000000000000000000';

export function generateId(prefix: string): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, 64, 'sha512').toString('hex');
  return `v2:${PBKDF2_ITERATIONS}:${salt}:${hash}`;
}

function safeCompareHex(aHex: string, bHex: string): boolean {
  try {
    const bufA = Buffer.from(aHex, 'hex');
    const bufB = Buffer.from(bHex, 'hex');
    if (bufA.length === 0 || bufA.length !== bufB.length) {
      return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash) {
    // Perform dummy derivation to normalize response timing for nonexistent users
    crypto.pbkdf2Sync(password, DUMMY_SALT, PBKDF2_ITERATIONS, 64, 'sha512');
    return false;
  }
  const parts = storedHash.split(':');

  if (parts[0] === 'v2') {
    if (parts.length !== 4) return false;
    const [, iterationsStr, salt, hash] = parts;
    const iterations = parseInt(iterationsStr, 10);
    if (!Number.isFinite(iterations) || iterations <= 0) return false;
    const verifyHash = crypto.pbkdf2Sync(password, salt, iterations, 64, 'sha512').toString('hex');
    return safeCompareHex(hash, verifyHash);
  }

  if (parts.length === 2) {
    const [salt, hash] = parts;
    const verifyHash = crypto.pbkdf2Sync(password, salt, 1000, 64, 'sha512').toString('hex');
    return safeCompareHex(hash, verifyHash);
  }

  crypto.pbkdf2Sync(password, DUMMY_SALT, PBKDF2_ITERATIONS, 64, 'sha512');
  return false;
}

const isFirestore = process.env.DATABASE_ENGINE === 'FIRESTORE';
const firestore = isFirestore ? new Firestore({ ignoreUndefinedProperties: true }) : null;

interface DatabaseSchema {
  requests: JitRequest[];
  config: AppConfig;
  logs: AuditLog[];
  users: User[];
  schedules: PamSchedule[];
  orphanFindings: OrphanFinding[];
  attestationCampaigns: AttestationCampaign[];
}

function getDbFilePath(): string {
  return process.env.JIT_DB_PATH || path.join(process.cwd(), 'db.json');
}

function createDefaultDb(): DatabaseSchema {
  const now = Date.now();
  return {
    requests: [
      {
        id: 'req_1',
        requesterEmail: 'bob@company.com',
        groupEmail: 'gws-user-admins@company.com',
        groupName: 'GWS User Admins Group',
        justification: 'Need to create temporary contractor accounts for onboarding',
        durationMinutes: 60,
        requestedAt: new Date(now - 3600000 * 24).toISOString(),
        status: 'EXPIRED',
        approverEmail: 'alice@company.com',
        approvedAt: new Date(now - 3600000 * 24 + 300000).toISOString(),
        activatedAt: new Date(now - 3600000 * 24 + 300000).toISOString(),
        expiresAt: new Date(now - 3600000 * 24 + 300000 + 3600000).toISOString()
      },
      {
        id: 'req_2',
        requesterEmail: 'charlie@company.com',
        groupEmail: 'gws-super-admins@company.com',
        groupName: 'GWS Super Admins Group',
        justification: 'Emergency audit log export',
        durationMinutes: 30,
        requestedAt: new Date(now - 3600000 * 2).toISOString(),
        status: 'DENIED',
        approverEmail: 'alice@company.com',
        approvedAt: new Date(now - 3600000 * 2 + 120000).toISOString()
      }
    ],
    config: {
      mode: 'MOCK',
      domain: 'company.com',
      serviceAccountEmail: '',
      autoApproval: false,
      spaces: [],
      eligibleAttributes: ['oncall', 'cdt', 'security', 'readonly'],
      attestationIntervalDays: 90,
      governance: createDefaultGovernanceConfig('STANDARD'),
      groupPolicies: [
        {
          groupEmail: 'gws-super-admins@company.com',
          requiredAttributes: ['security'],
          maxDurationMinutes: 60,
          requiredApprovals: 2,
          allowBreakGlass: true,
          lastCertifiedAt: new Date(now).toISOString(),
          lastCertifiedBy: 'system',
          attestationDueAt: new Date(now + 90 * 24 * 3600000).toISOString()
        },
        {
          groupEmail: 'gws-user-admins@company.com',
          requiredAttributes: ['oncall'],
          maxDurationMinutes: 120,
          requiredApprovals: 1,
          lastCertifiedAt: new Date(now).toISOString(),
          lastCertifiedBy: 'system',
          attestationDueAt: new Date(now + 90 * 24 * 3600000).toISOString()
        },
        {
          groupEmail: 'gws-billing-leads@company.com',
          requiredAttributes: ['readonly'],
          maxDurationMinutes: 120,
          requiredApprovals: 1,
          lastCertifiedAt: new Date(now).toISOString(),
          lastCertifiedBy: 'system',
          attestationDueAt: new Date(now + 90 * 24 * 3600000).toISOString()
        },
        {
          groupEmail: 'gws-security-ops@company.com',
          requiredAttributes: ['cdt', 'security'],
          maxDurationMinutes: 120,
          requiredApprovals: 1,
          allowBreakGlass: true,
          lastCertifiedAt: new Date(now).toISOString(),
          lastCertifiedBy: 'system',
          attestationDueAt: new Date(now + 90 * 24 * 3600000).toISOString()
        }
      ]
    },
    logs: [
      {
        id: 'log_1',
        timestamp: new Date(now - 3600000 * 24).toISOString(),
        actor: 'bob@company.com',
        action: 'REQUEST_JIT',
        details:
          'Requested GWS User Admins Group membership for 60m. Reason: Need to create temporary contractor accounts'
      },
      {
        id: 'log_2',
        timestamp: new Date(now - 3600000 * 24 + 300000).toISOString(),
        actor: 'alice@company.com',
        action: 'APPROVE_JIT',
        details: 'Approved request req_1 for bob@company.com'
      },
      {
        id: 'log_3',
        timestamp: new Date(now - 3600000 * 23).toISOString(),
        actor: 'SYSTEM',
        action: 'REVOKE_JIT',
        details: 'Automatically removed bob@company.com from GWS User Admins Group (Expired)'
      }
    ],
    users: [
      {
        email: 'superadmin@company.com',
        name: 'Super Admin',
        role: 'ADMIN',
        password: hashPassword('password'),
        attributes: ['oncall', 'cdt', 'security', 'readonly'],
        assignedSpaces: ['global']
      }
    ],
    schedules: [],
    orphanFindings: [],
    attestationCampaigns: []
  };
}

let initPromise: Promise<DatabaseSchema> | null = null;
let dbWriteChain: Promise<void> = Promise.resolve();

function withDbLock<T>(fn: () => Promise<T>): Promise<T> {
  const result = dbWriteChain.then(fn, fn);
  dbWriteChain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

async function persistJsonDb(data: DatabaseSchema): Promise<void> {
  const dbFile = getDbFilePath();
  await fs.mkdir(path.dirname(dbFile), { recursive: true });
  const tmpFile = `${dbFile}.tmp.${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  await fs.writeFile(tmpFile, JSON.stringify(data, null, 2), 'utf-8');
  await fs.rename(tmpFile, dbFile);
}

export function resetDbStateForTests(): void {
  initPromise = null;
  LOCAL_SESSIONS.clear();
}

export async function initDb(): Promise<DatabaseSchema> {
  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    const defaultDb = createDefaultDb();

    if (isFirestore && firestore) {
      try {
        const configDoc = await firestore.collection('config').doc('system').get();
        if (!configDoc.exists) {
          logStructured('INFO', 'DB', 'Seeding default configuration to Firestore');
          await firestore.collection('config').doc('system').set(defaultDb.config);
        }

        const usersSnap = await firestore.collection('users').limit(1).get();
        if (usersSnap.empty) {
          logStructured('INFO', 'DB', 'Seeding default users to Firestore');
          for (const user of defaultDb.users) {
            const seededUser = {
              ...user,
              password:
                user.password && user.password.startsWith('v2:')
                  ? user.password
                  : hashPassword(user.password || '')
            };
            await firestore.collection('users').doc(user.email.toLowerCase()).set(seededUser);
          }
        }
        return defaultDb;
      } catch (err) {
        initPromise = null;
        logStructured('ERROR', 'DB', 'Failed to initialize/seed Firestore', {
          error: (err as Error).message
        });
        throw err;
      }
    }

    const dbFile = getDbFilePath();
    try {
      const data = await fs.readFile(dbFile, 'utf-8');
      const parsed = JSON.parse(data) as any;
      let modified = false;

      if (!parsed.config) {
        parsed.config = defaultDb.config;
        modified = true;
      }
      if (!Array.isArray(parsed.requests)) {
        parsed.requests = [];
        modified = true;
      }
      if (!Array.isArray(parsed.logs)) {
        parsed.logs = [];
        modified = true;
      }
      if (!Array.isArray(parsed.schedules)) {
        parsed.schedules = [];
        modified = true;
      }
      if (!Array.isArray(parsed.orphanFindings)) {
        parsed.orphanFindings = [];
        modified = true;
      }
      if (!Array.isArray(parsed.attestationCampaigns)) {
        parsed.attestationCampaigns = [];
        modified = true;
      }
      if (!parsed.config.governance) {
        parsed.config.governance = createDefaultGovernanceConfig('STANDARD');
        modified = true;
      } else {
        parsed.config.governance = normalizeGovernanceConfig(parsed.config.governance);
      }

      if (!parsed.config.groupPolicies) {
        const groupEmails = parsed.config.eligibleGroupEmails || [];
        parsed.config.groupPolicies = groupEmails.map((email: string) => ({
          groupEmail: email,
          requiredAttributes: []
        }));
        modified = true;
      }

      if (!parsed.config.eligibleAttributes) {
        parsed.config.eligibleAttributes = ['oncall', 'cdt', 'security', 'readonly'];
        modified = true;
      }

      if (parsed.config.serviceAccountEmail === undefined) {
        parsed.config.serviceAccountEmail = '';
        modified = true;
      }

      if (parsed.config.groupPolicies) {
        parsed.config.groupPolicies = parsed.config.groupPolicies.map((p: any) => {
          if (!p.requiredAttributes) {
            const requiredAttributes: string[] = [];
            if (p.requiresOncall) requiredAttributes.push('oncall');
            if (p.requiresCdt) requiredAttributes.push('cdt');
            if (p.requiresSecurity) requiredAttributes.push('security');
            if (p.requiresReadonly) requiredAttributes.push('readonly');
            modified = true;
            const { requiresOncall, requiresCdt, requiresSecurity, requiresReadonly, ...rest } = p;
            return { ...rest, requiredAttributes };
          }
          return p;
        });
      }

      if (parsed.config.spaces) {
        parsed.config.spaces = parsed.config.spaces.map((s: any) => {
          if (s.serviceAccountEmail === undefined) {
            s.serviceAccountEmail = '';
            modified = true;
          }
          if (s.groupPolicies) {
            s.groupPolicies = s.groupPolicies.map((p: any) => {
              if (!p.requiredAttributes) {
                const requiredAttributes: string[] = [];
                if (p.requiresOncall) requiredAttributes.push('oncall');
                if (p.requiresCdt) requiredAttributes.push('cdt');
                if (p.requiresSecurity) requiredAttributes.push('security');
                if (p.requiresReadonly) requiredAttributes.push('readonly');
                modified = true;
                const { requiresOncall, requiresCdt, requiresSecurity, requiresReadonly, ...rest } =
                  p;
                return { ...rest, requiredAttributes };
              }
              return p;
            });
          }
          return s;
        });
      }

      if (parsed.config.attestationIntervalDays === undefined) {
        parsed.config.attestationIntervalDays = 90;
        modified = true;
      }

      const intervalDays = parsed.config.attestationIntervalDays || 90;

      if (parsed.config.groupPolicies) {
        parsed.config.groupPolicies = parsed.config.groupPolicies.map((p: any) => {
          if (!p.lastCertifiedAt) {
            const now = new Date();
            p.lastCertifiedAt = now.toISOString();
            p.lastCertifiedBy = 'system';
            p.attestationDueAt = new Date(
              now.getTime() + intervalDays * 24 * 3600000
            ).toISOString();
            modified = true;
          }
          return p;
        });
      }

      if (parsed.config.spaces) {
        parsed.config.spaces = parsed.config.spaces.map((s: any) => {
          if (s.groupPolicies) {
            s.groupPolicies = s.groupPolicies.map((p: any) => {
              if (!p.lastCertifiedAt) {
                const now = new Date();
                p.lastCertifiedAt = now.toISOString();
                p.lastCertifiedBy = 'system';
                p.attestationDueAt = new Date(
                  now.getTime() + intervalDays * 24 * 3600000
                ).toISOString();
                modified = true;
              }
              return p;
            });
          }
          return s;
        });
      }

      if (!parsed.users || parsed.users.length === 0) {
        parsed.users = defaultDb.users.map((u) => ({
          ...u,
          password:
            u.password && u.password.startsWith('v2:') ? u.password : hashPassword(u.password || '')
        }));
        modified = true;
      } else {
        parsed.users = parsed.users.map((u: any) => {
          let nextUser = u;
          if (!nextUser.attributes) {
            const attributes: string[] = [];
            if (nextUser.oncall) attributes.push('oncall');
            if (nextUser.cdt) attributes.push('cdt');
            if (nextUser.security) attributes.push('security');
            if (nextUser.readonly) attributes.push('readonly');
            modified = true;
            const { oncall, cdt, security, readonly, ...rest } = nextUser;
            nextUser = { ...rest, attributes };
          }
          if (nextUser.password && !String(nextUser.password).includes(':')) {
            nextUser = { ...nextUser, password: hashPassword(String(nextUser.password)) };
            modified = true;
          }
          return nextUser;
        });

        const hasAdmin = parsed.users.some((u: any) => u.role === 'ADMIN');
        if (!hasAdmin) {
          parsed.users.push({
            email: 'superadmin@company.com',
            name: 'Super Admin',
            role: 'ADMIN',
            password: hashPassword('password'),
            attributes: ['oncall', 'cdt', 'security'],
            assignedSpaces: ['global']
          });
          modified = true;
        }
      }

      if (modified) {
        await persistJsonDb(parsed as DatabaseSchema);
      }
      return parsed as DatabaseSchema;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        await persistJsonDb(defaultDb);
        return defaultDb;
      }
      initPromise = null;
      logStructured('ERROR', 'DB', `Failed to read/parse local database file '${dbFile}'`, {
        error: (error as Error).message
      });
      throw error;
    }
  })();

  return initPromise;
}

export async function readDb(): Promise<DatabaseSchema> {
  return initDb();
}

export async function writeDb(data: DatabaseSchema): Promise<void> {
  return withDbLock(async () => {
    await persistJsonDb(data);
  });
}

export async function getSpaces(): Promise<SpaceConfig[]> {
  if (isFirestore && firestore) {
    await initDb();
    const snapshot = await firestore.collection('spaces').get();
    return snapshot.docs.map((doc) => doc.data() as SpaceConfig);
  }
  const db = await readDb();
  return db.config.spaces || [];
}

export async function saveSpace(space: SpaceConfig): Promise<void> {
  if (isFirestore && firestore) {
    await initDb();
    await firestore.collection('spaces').doc(space.id).set(space);
    return;
  }
  await withDbLock(async () => {
    const db = await readDb();
    if (!db.config.spaces) {
      db.config.spaces = [];
    }
    const index = db.config.spaces.findIndex((s) => s.id === space.id);
    if (index >= 0) {
      db.config.spaces[index] = space;
    } else {
      db.config.spaces.push(space);
    }
    await persistJsonDb(db);
  });
}

export async function deleteSpace(id: string): Promise<void> {
  if (isFirestore && firestore) {
    await initDb();
    await firestore.collection('spaces').doc(id).delete();
    return;
  }
  await withDbLock(async () => {
    const db = await readDb();
    if (db.config.spaces) {
      db.config.spaces = db.config.spaces.filter((s) => s.id !== id);
    }
    await persistJsonDb(db);
  });
}

function sortRequestsNewestFirst(items: JitRequest[]): JitRequest[] {
  return [...items].sort((a, b) => {
    const timeA = Date.parse(a.requestedAt || '') || 0;
    const timeB = Date.parse(b.requestedAt || '') || 0;
    return timeB - timeA;
  });
}

export async function getRequests(): Promise<JitRequest[]> {
  if (isFirestore && firestore) {
    await initDb();
    const snapshot = await firestore.collection('requests').get();
    return sortRequestsNewestFirst(snapshot.docs.map((doc) => doc.data() as JitRequest));
  }
  const db = await readDb();
  return sortRequestsNewestFirst(db.requests);
}

export async function getRequestById(id: string): Promise<JitRequest | undefined> {
  if (isFirestore && firestore) {
    await initDb();
    const doc = await firestore.collection('requests').doc(id).get();
    if (!doc.exists) return undefined;
    return doc.data() as JitRequest;
  }
  const db = await readDb();
  return db.requests.find((r) => r.id === id);
}

export async function getActiveRequests(): Promise<JitRequest[]> {
  if (isFirestore && firestore) {
    await initDb();
    const snapshot = await firestore.collection('requests').where('status', '==', 'ACTIVE').get();
    return snapshot.docs.map((doc) => doc.data() as JitRequest);
  }
  const db = await readDb();
  return db.requests.filter((r) => r.status === 'ACTIVE');
}

export async function getScheduledRequests(): Promise<JitRequest[]> {
  if (isFirestore && firestore) {
    await initDb();
    const snapshot = await firestore.collection('requests').where('status', '==', 'SCHEDULED').get();
    return snapshot.docs.map((doc) => doc.data() as JitRequest);
  }
  const db = await readDb();
  return db.requests.filter((r) => r.status === 'SCHEDULED');
}

export async function claimScheduledRequestForActivation(
  id: string,
  activatedAt: string,
  expiresAt: string
): Promise<boolean> {
  if (isFirestore && firestore) {
    await initDb();
    const docRef = firestore.collection('requests').doc(id);
    return firestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) return false;
      const current = snap.data() as JitRequest;
      if (current.status !== 'SCHEDULED') return false;
      if (!current.scheduledStartAt || new Date(current.scheduledStartAt) > new Date()) {
        return false;
      }
      tx.update(docRef, { status: 'ACTIVE', activatedAt, expiresAt });
      return true;
    });
  }
  return withDbLock(async () => {
    const db = await readDb();
    const idx = db.requests.findIndex((r) => r.id === id);
    if (idx === -1) return false;
    const current = db.requests[idx];
    if (current.status !== 'SCHEDULED') return false;
    if (!current.scheduledStartAt || new Date(current.scheduledStartAt) > new Date()) {
      return false;
    }
    db.requests[idx] = { ...current, status: 'ACTIVE', activatedAt, expiresAt };
    await persistJsonDb(db);
    return true;
  });
}

export async function rollbackScheduledActivationClaim(id: string): Promise<void> {
  if (isFirestore && firestore) {
    await initDb();
    await firestore.collection('requests').doc(id).update({
      status: 'SCHEDULED',
      activatedAt: FieldValue.delete(),
      expiresAt: FieldValue.delete()
    });
    return;
  }
  await withDbLock(async () => {
    const db = await readDb();
    db.requests = db.requests.map((r) => {
      if (r.id !== id) return r;
      const { activatedAt: _a, expiresAt: _e, ...rest } = r;
      return { ...rest, status: 'SCHEDULED' };
    });
    await persistJsonDb(db);
  });
}

export async function hasOtherActiveRequestForGrant(
  excludeId: string,
  requesterEmail: string,
  groupEmail: string
): Promise<boolean> {
  const active = await getActiveRequests();
  const normRequester = requesterEmail.toLowerCase().trim();
  const normGroup = groupEmail.toLowerCase().trim();
  return active.some(
    (r) =>
      r.id !== excludeId &&
      r.requesterEmail.toLowerCase().trim() === normRequester &&
      r.groupEmail.toLowerCase().trim() === normGroup
  );
}

export async function claimExpiredRequest(id: string, revokedAt: string): Promise<boolean> {
  if (isFirestore && firestore) {
    await initDb();
    const docRef = firestore.collection('requests').doc(id);
    return firestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) return false;
      const current = snap.data() as JitRequest;
      if (current.status !== 'ACTIVE') return false;
      if (!current.expiresAt || new Date(current.expiresAt) > new Date()) return false;
      tx.update(docRef, { status: 'EXPIRED', revokedAt });
      return true;
    });
  }
  return withDbLock(async () => {
    const db = await readDb();
    const idx = db.requests.findIndex((r) => r.id === id);
    if (idx === -1) return false;
    const current = db.requests[idx];
    if (current.status !== 'ACTIVE') return false;
    if (!current.expiresAt || new Date(current.expiresAt) > new Date()) return false;
    db.requests[idx] = { ...current, status: 'EXPIRED', revokedAt };
    await persistJsonDb(db);
    return true;
  });
}

export async function rollbackExpiredClaim(id: string): Promise<void> {
  if (isFirestore && firestore) {
    await initDb();
    await firestore.collection('requests').doc(id).update({
      status: 'ACTIVE',
      revokedAt: FieldValue.delete()
    });
    return;
  }
  await withDbLock(async () => {
    const db = await readDb();
    db.requests = db.requests.map((r) => {
      if (r.id !== id) return r;
      const { revokedAt: _ignored, ...rest } = r;
      return { ...rest, status: 'ACTIVE' };
    });
    await persistJsonDb(db);
  });
}

export async function mutateRequest<T>(
  id: string,
  mutator: (current: JitRequest | undefined) => { next?: JitRequest; result: T }
): Promise<T> {
  if (isFirestore && firestore) {
    await initDb();
    const docRef = firestore.collection('requests').doc(id);
    return firestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const current = snap.exists ? (snap.data() as JitRequest) : undefined;
      const { next, result } = mutator(current);
      if (next) {
        tx.set(docRef, next);
      }
      return result;
    });
  }

  return withDbLock(async () => {
    const db = await readDb();
    const idx = db.requests.findIndex((r) => r.id === id);
    const current = idx >= 0 ? db.requests[idx] : undefined;
    const { next, result } = mutator(current);
    if (next && idx >= 0) {
      db.requests[idx] = next;
      await persistJsonDb(db);
    }
    return result;
  });
}

export async function saveRequest(request: JitRequest): Promise<void> {
  if (isFirestore && firestore) {
    await initDb();
    await firestore.collection('requests').doc(request.id).set(request);
    return;
  }
  await withDbLock(async () => {
    const db = await readDb();
    db.requests.push(request);
    await persistJsonDb(db);
  });
}

export async function updateRequest(updated: JitRequest): Promise<void> {
  if (isFirestore && firestore) {
    await initDb();
    await firestore.collection('requests').doc(updated.id).set(updated);
    return;
  }
  await withDbLock(async () => {
    const db = await readDb();
    db.requests = db.requests.map((r) => (r.id === updated.id ? updated : r));
    await persistJsonDb(db);
  });
}

export interface SessionRecord {
  email: string;
  expiresAt: number;
}

const LOCAL_SESSIONS = new Map<string, SessionRecord>();

function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function saveSession(token: string, email: string, expiresAt: number): Promise<void> {
  const tokenHash = hashSessionToken(token);
  const record: SessionRecord = { email: email.toLowerCase().trim(), expiresAt };
  if (isFirestore && firestore) {
    await initDb();
    await firestore.collection('sessions').doc(tokenHash).set(record);
    return;
  }
  LOCAL_SESSIONS.set(tokenHash, record);
}

export async function getSession(token: string): Promise<SessionRecord | undefined> {
  const tokenHash = hashSessionToken(token);
  if (isFirestore && firestore) {
    await initDb();
    const doc = await firestore.collection('sessions').doc(tokenHash).get();
    if (!doc.exists) return undefined;
    const data = doc.data() as SessionRecord;
    if (data.expiresAt <= Date.now()) {
      await firestore.collection('sessions').doc(tokenHash).delete().catch(() => {});
      return undefined;
    }
    return data;
  }

  const cached = LOCAL_SESSIONS.get(tokenHash);
  if (!cached) return undefined;
  if (cached.expiresAt <= Date.now()) {
    LOCAL_SESSIONS.delete(tokenHash);
    return undefined;
  }
  return cached;
}

export async function deleteSession(token: string): Promise<void> {
  const tokenHash = hashSessionToken(token);
  LOCAL_SESSIONS.delete(tokenHash);
  if (isFirestore && firestore) {
    await initDb();
    await firestore.collection('sessions').doc(tokenHash).delete().catch(() => {});
  }
}

export async function deleteSessionsByEmail(email: string): Promise<void> {
  const normalized = email.toLowerCase().trim();
  for (const [hash, session] of LOCAL_SESSIONS) {
    if (session.email.toLowerCase() === normalized) {
      LOCAL_SESSIONS.delete(hash);
    }
  }
  if (isFirestore && firestore) {
    try {
      await initDb();
      const snap = await firestore
        .collection('sessions')
        .where('email', '==', normalized)
        .get();
      if (!snap.empty) {
        const docs = snap.docs;
        for (let i = 0; i < docs.length; i += 450) {
          const batch = firestore.batch();
          docs.slice(i, i + 450).forEach((doc) => batch.delete(doc.ref));
          await batch.commit();
        }
      }
    } catch (err) {
      logStructured('ERROR', 'DB', 'Failed to revoke Firestore sessions for user', {
        error: (err as Error).message
      });
    }
  }
}

export async function cleanupExpiredSessions(): Promise<void> {
  const now = Date.now();
  for (const [hash, session] of LOCAL_SESSIONS) {
    if (session.expiresAt <= now) {
      LOCAL_SESSIONS.delete(hash);
    }
  }
  if (isFirestore && firestore) {
    try {
      await initDb();
      const snap = await firestore
        .collection('sessions')
        .where('expiresAt', '<=', now)
        .limit(450)
        .get();
      if (!snap.empty) {
        const batch = firestore.batch();
        snap.docs.forEach((doc) => batch.delete(doc.ref));
        await batch.commit();
      }
    } catch (err) {
      logStructured('ERROR', 'DB', 'Failed to clean up expired Firestore sessions', {
        error: (err as Error).message
      });
    }
  }
}

export async function getConfig(): Promise<AppConfig> {
  if (isFirestore && firestore) {
    await initDb();
    const doc = await firestore.collection('config').doc('system').get();
    if (!doc.exists) {
      return createDefaultDb().config;
    }
    return doc.data() as AppConfig;
  }
  const db = await readDb();
  return db.config;
}

export async function saveConfig(config: AppConfig): Promise<void> {
  if (isFirestore && firestore) {
    await initDb();
    // Full overwrite ensures cleared fields (e.g. removed webhookUrl or credentials) are deleted
    await firestore.collection('config').doc('system').set(config);
    return;
  }
  await withDbLock(async () => {
    const db = await readDb();
    db.config = config;
    await persistJsonDb(db);
  });
}

export async function getLogs(): Promise<AuditLog[]> {
  if (isFirestore && firestore) {
    await initDb();
    const snapshot = await firestore
      .collection('logs')
      .orderBy('timestamp', 'desc')
      .limit(200)
      .get();
    return snapshot.docs.map((doc) => doc.data() as AuditLog);
  }
  const db = await readDb();
  return db.logs.slice(0, 200);
}

export async function getAllLogs(): Promise<AuditLog[]> {
  if (isFirestore && firestore) {
    await initDb();
    const snapshot = await firestore.collection('logs').orderBy('timestamp', 'desc').get();
    return snapshot.docs.map((doc) => doc.data() as AuditLog);
  }
  const db = await readDb();
  return [...db.logs];
}

export async function addLog(actor: string, action: string, details: string): Promise<void> {
  const newLog: AuditLog = {
    id: generateId('log'),
    timestamp: new Date().toISOString(),
    actor,
    action,
    details
  };
  if (isFirestore && firestore) {
    await initDb();
    await firestore.collection('logs').doc(newLog.id).set(newLog);
    return;
  }
  await withDbLock(async () => {
    const db = await readDb();
    db.logs.unshift(newLog);
    await persistJsonDb(db);
  });
}

export async function getUsers(): Promise<User[]> {
  if (isFirestore && firestore) {
    await initDb();
    const snapshot = await firestore.collection('users').get();
    return snapshot.docs.map((doc) => doc.data() as User);
  }
  const db = await readDb();
  return db.users || [];
}

export async function getUserByEmail(email: string): Promise<User | undefined> {
  const normalizedEmail = email.toLowerCase().trim();
  if (isFirestore && firestore) {
    await initDb();
    const doc = await firestore.collection('users').doc(normalizedEmail).get();
    if (!doc.exists) return undefined;
    return doc.data() as User;
  }
  const db = await readDb();
  return (db.users || []).find((u) => u.email.toLowerCase() === normalizedEmail);
}

export async function createUser(user: User): Promise<void> {
  const normalizedEmail = user.email.toLowerCase().trim();
  const cleanedUser = { ...user, email: normalizedEmail };
  if (cleanedUser.password) {
    cleanedUser.password = hashPassword(cleanedUser.password);
  }
  if (isFirestore && firestore) {
    await initDb();
    const docRef = firestore.collection('users').doc(normalizedEmail);
    await firestore.runTransaction(async (tx) => {
      const doc = await tx.get(docRef);
      if (doc.exists) {
        throw new Error(`User with email ${user.email} already exists.`);
      }
      tx.set(docRef, cleanedUser);
    });
    return;
  }
  await withDbLock(async () => {
    const db = await readDb();
    if (!db.users) db.users = [];
    const exists = db.users.some((u) => u.email.toLowerCase() === normalizedEmail);
    if (exists) {
      throw new Error(`User with email ${user.email} already exists.`);
    }
    db.users.push(cleanedUser);
    await persistJsonDb(db);
  });
}

export async function updateUser(email: string, updated: User): Promise<void> {
  const normalizedEmail = email.toLowerCase().trim();
  const cleanedUpdated = { ...updated, email: normalizedEmail };
  if (isFirestore && firestore) {
    await initDb();
    const docRef = firestore.collection('users').doc(normalizedEmail);
    await firestore.runTransaction(async (tx) => {
      const doc = await tx.get(docRef);
      if (!doc.exists) {
        throw new Error(`User with email ${email} not found.`);
      }
      const existing = doc.data() as User;
      if (!cleanedUpdated.password) {
        cleanedUpdated.password = existing.password;
      } else if (cleanedUpdated.password !== existing.password) {
        cleanedUpdated.password = hashPassword(cleanedUpdated.password);
      }
      tx.set(docRef, cleanedUpdated);
    });
    return;
  }
  await withDbLock(async () => {
    const db = await readDb();
    let found = false;
    db.users = (db.users || []).map((u) => {
      if (u.email.toLowerCase() === normalizedEmail) {
        found = true;
        if (!cleanedUpdated.password) {
          cleanedUpdated.password = u.password;
        } else if (cleanedUpdated.password !== u.password) {
          cleanedUpdated.password = hashPassword(cleanedUpdated.password);
        }
        return cleanedUpdated;
      }
      return u;
    });
    if (!found) {
      throw new Error(`User with email ${email} not found.`);
    }
    await persistJsonDb(db);
  });
}

export async function deleteUser(email: string): Promise<void> {
  const normalizedEmail = email.toLowerCase().trim();
  if (isFirestore && firestore) {
    await initDb();
    const docRef = firestore.collection('users').doc(normalizedEmail);
    const doc = await docRef.get();
    if (!doc.exists) {
      throw new Error(`User with email ${email} not found.`);
    }
    await docRef.delete();
    return;
  }
  await withDbLock(async () => {
    const db = await readDb();
    const initialLength = (db.users || []).length;
    db.users = (db.users || []).filter((u) => u.email.toLowerCase() !== normalizedEmail);
    if (db.users.length === initialLength) {
      throw new Error(`User with email ${email} not found.`);
    }
    await persistJsonDb(db);
  });
}

// ==========================================
// Recurring PAM Grant Schedules Persistence
// ==========================================
function sortSchedulesNewestFirst(items: PamSchedule[]): PamSchedule[] {
  return [...items].sort((a, b) => (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0));
}

export async function getPamSchedules(): Promise<PamSchedule[]> {
  if (isFirestore && firestore) {
    await initDb();
    const snap = await firestore.collection('pam_schedules').get();
    return sortSchedulesNewestFirst(snap.docs.map((d) => d.data() as PamSchedule));
  }
  const db = await readDb();
  return sortSchedulesNewestFirst(db.schedules || []);
}

export async function getPamScheduleById(id: string): Promise<PamSchedule | undefined> {
  if (isFirestore && firestore) {
    await initDb();
    const doc = await firestore.collection('pam_schedules').doc(id).get();
    return doc.exists ? (doc.data() as PamSchedule) : undefined;
  }
  const db = await readDb();
  return (db.schedules || []).find((s) => s.id === id);
}

export async function savePamSchedule(schedule: PamSchedule): Promise<void> {
  if (isFirestore && firestore) {
    await initDb();
    await firestore.collection('pam_schedules').doc(schedule.id).set(schedule);
    return;
  }
  await withDbLock(async () => {
    const db = await readDb();
    if (!db.schedules) db.schedules = [];
    const idx = db.schedules.findIndex((s) => s.id === schedule.id);
    if (idx >= 0) db.schedules[idx] = schedule;
    else db.schedules.push(schedule);
    await persistJsonDb(db);
  });
}

export async function mutatePamSchedule<T>(
  id: string,
  mutator: (current: PamSchedule | undefined) => { next?: PamSchedule; result: T }
): Promise<T> {
  if (isFirestore && firestore) {
    await initDb();
    const docRef = firestore.collection('pam_schedules').doc(id);
    return firestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const current = snap.exists ? (snap.data() as PamSchedule) : undefined;
      const { next, result } = mutator(current);
      if (next) tx.set(docRef, next);
      return result;
    });
  }
  return withDbLock(async () => {
    const db = await readDb();
    if (!db.schedules) db.schedules = [];
    const idx = db.schedules.findIndex((s) => s.id === id);
    const current = idx >= 0 ? db.schedules[idx] : undefined;
    const { next, result } = mutator(current);
    if (next && idx >= 0) {
      db.schedules[idx] = next;
      await persistJsonDb(db);
    }
    return result;
  });
}

// ==========================================
// Orphan Account Attestation Persistence
// ==========================================
function sortFindingsByRiskAndTime(items: OrphanFinding[]): OrphanFinding[] {
  const statusRank: Record<string, number> = {
    OPEN: 0,
    WAIVED: 1,
    CONVERTED_TO_SCHEDULED_PAM: 2,
    AUTO_REMEDIATED: 3,
    REMEDIATED: 4
  };
  const sevRank: Record<string, number> = {
    CRITICAL: 0,
    HIGH: 1,
    MEDIUM: 2
  };
  return [...items].sort((a, b) => {
    const sDiff = (statusRank[a.status] ?? 9) - (statusRank[b.status] ?? 9);
    if (sDiff !== 0) return sDiff;
    const sevDiff = (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9);
    if (sevDiff !== 0) return sevDiff;
    return (Date.parse(b.lastSeenAt || '') || 0) - (Date.parse(a.lastSeenAt || '') || 0);
  });
}

export async function getOrphanFindings(): Promise<OrphanFinding[]> {
  if (isFirestore && firestore) {
    await initDb();
    const snap = await firestore.collection('orphan_findings').get();
    return sortFindingsByRiskAndTime(snap.docs.map((d) => d.data() as OrphanFinding));
  }
  const db = await readDb();
  return sortFindingsByRiskAndTime(db.orphanFindings || []);
}

export async function getOrphanFindingById(id: string): Promise<OrphanFinding | undefined> {
  if (isFirestore && firestore) {
    await initDb();
    const doc = await firestore.collection('orphan_findings').doc(id).get();
    return doc.exists ? (doc.data() as OrphanFinding) : undefined;
  }
  const db = await readDb();
  return (db.orphanFindings || []).find((f) => f.id === id);
}

export async function saveOrphanFinding(finding: OrphanFinding): Promise<void> {
  if (isFirestore && firestore) {
    await initDb();
    await firestore.collection('orphan_findings').doc(finding.id).set(finding);
    return;
  }
  await withDbLock(async () => {
    const db = await readDb();
    if (!db.orphanFindings) db.orphanFindings = [];
    const idx = db.orphanFindings.findIndex((f) => f.id === finding.id);
    if (idx >= 0) db.orphanFindings[idx] = finding;
    else db.orphanFindings.push(finding);
    await persistJsonDb(db);
  });
}

export async function mutateOrphanFinding<T>(
  id: string,
  mutator: (current: OrphanFinding | undefined) => { next?: OrphanFinding; result: T }
): Promise<T> {
  if (isFirestore && firestore) {
    await initDb();
    const docRef = firestore.collection('orphan_findings').doc(id);
    return firestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const current = snap.exists ? (snap.data() as OrphanFinding) : undefined;
      const { next, result } = mutator(current);
      if (next) tx.set(docRef, next);
      return result;
    });
  }
  return withDbLock(async () => {
    const db = await readDb();
    if (!db.orphanFindings) db.orphanFindings = [];
    const idx = db.orphanFindings.findIndex((f) => f.id === id);
    const current = idx >= 0 ? db.orphanFindings[idx] : undefined;
    const { next, result } = mutator(current);
    if (next && idx >= 0) {
      db.orphanFindings[idx] = next;
      await persistJsonDb(db);
    }
    return result;
  });
}

export async function getAttestationCampaigns(): Promise<AttestationCampaign[]> {
  if (isFirestore && firestore) {
    await initDb();
    const snap = await firestore
      .collection('attestation_campaigns')
      .orderBy('startedAt', 'desc')
      .limit(100)
      .get();
    return snap.docs.map((d) => d.data() as AttestationCampaign);
  }
  const db = await readDb();
  return [...(db.attestationCampaigns || [])]
    .sort((a, b) => (Date.parse(b.startedAt || '') || 0) - (Date.parse(a.startedAt || '') || 0))
    .slice(0, 100);
}

export async function saveAttestationCampaign(campaign: AttestationCampaign): Promise<void> {
  if (isFirestore && firestore) {
    await initDb();
    await firestore.collection('attestation_campaigns').doc(campaign.id).set(campaign);
    return;
  }
  await withDbLock(async () => {
    const db = await readDb();
    if (!db.attestationCampaigns) db.attestationCampaigns = [];
    db.attestationCampaigns.unshift(campaign);
    if (db.attestationCampaigns.length > 200) {
      db.attestationCampaigns = db.attestationCampaigns.slice(0, 200);
    }
    await persistJsonDb(db);
  });
}
