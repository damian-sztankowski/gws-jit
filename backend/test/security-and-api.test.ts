import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

let tempDir = '';
let server: Server;
let baseUrl = '';

// Helpers populated after setting JIT_DB_PATH before dynamic imports
let hashPassword: (pw: string) => string;
let verifyPassword: (pw: string, hash: string) => boolean;
let isPrivateIp: (ip: string) => boolean;
let validateWebhookUrlSyntax: (url: string) => URL;
let sanitizeCsvField: (val: string) => string;
let validateOptionalCredentialsJson: (raw?: string) => void;
let updateRequest: (req: any) => Promise<void>;

async function api(
  pathname: string,
  opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
) {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  if (opts.token) {
    headers['Authorization'] = `Bearer ${opts.token}`;
  }
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  });
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, data, headers: res.headers };
}

before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gws-jit-test-'));
  process.env.JIT_DB_PATH = path.join(tempDir, 'db.json');
  process.env.NODE_ENV = 'test';
  process.env.AUTH_MODE = 'LOCAL';
  process.env.CRON_SECRET = 'test-cron-secret-0123456789abcdef0123456789';

  const dbMod = await import('../src/db.js');
  const notifMod = await import('../src/notifications.js');
  const appMod = await import('../src/app.js');

  dbMod.resetDbStateForTests();
  hashPassword = dbMod.hashPassword;
  verifyPassword = dbMod.verifyPassword;
  updateRequest = dbMod.updateRequest;
  isPrivateIp = notifMod.isPrivateIp;
  validateWebhookUrlSyntax = notifMod.validateWebhookUrlSyntax;
  sanitizeCsvField = appMod.sanitizeCsvField;
  validateOptionalCredentialsJson = appMod.validateOptionalCredentialsJson;

  const app = appMod.createApp({ disableRateLimiting: true });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    const eventsMod = await import('../src/events.js');
    eventsMod.closeAllSseClients();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (tempDir) {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

describe('Security & Core Primitives', () => {
  it('hashes and verifies v2 PBKDF2 passwords safely', () => {
    const hashed = hashPassword('Str0ng!Passphrase');
    assert.ok(hashed.startsWith('v2:210000:'));
    assert.equal(verifyPassword('Str0ng!Passphrase', hashed), true);
    assert.equal(verifyPassword('wrong-password', hashed), false);
    assert.equal(verifyPassword('anything', ''), false);
    assert.equal(verifyPassword('anything', 'v2:bad:format'), false);
  });

  it('blocks private IPv4, CGNAT, metadata, and IPv6 ULA/link-local/hex-mapped addresses', () => {
    const blocked = [
      '127.0.0.1',
      '0.0.0.0',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '100.127.255.254',
      '198.18.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'febf::1234',
      'ff02::1',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe', // hex representation of 169.254.169.254!
      '::ffff:7f00:1', // hex representation of 127.0.0.1!
      '64:ff9b::10.0.0.1',
      '2001:db8::1',
      'not-an-ip'
    ];

    for (const ip of blocked) {
      assert.equal(isPrivateIp(ip), true, `Expected ${ip} to be blocked as private/reserved`);
    }

    const allowed = [
      '8.8.8.8',
      '1.1.1.1',
      '172.32.0.1',
      '100.128.0.1',
      '2606:4700:4700::1111',
      '2001:4860:4860::8888'
    ];
    for (const ip of allowed) {
      assert.equal(isPrivateIp(ip), false, `Expected public IP ${ip} to be allowed`);
    }
  });

  it('validates webhook URL syntax against SSRF schemes and internal hosts', () => {
    assert.doesNotThrow(() => validateWebhookUrlSyntax('https://hooks.slack.com/services/T1/B2/X3'));
    assert.throws(() => validateWebhookUrlSyntax('http://hooks.slack.com/services/T1/B2/X3'));
    assert.throws(() => validateWebhookUrlSyntax('https://localhost/webhook'));
    assert.throws(() => validateWebhookUrlSyntax('https://metadata.google.internal/computeMetadata'));
    assert.throws(() => validateWebhookUrlSyntax('https://169.254.169.254/latest/meta-data'));
    assert.throws(() => validateWebhookUrlSyntax('https://[::ffff:a9fe:a9fe]/meta'));
    assert.throws(() => validateWebhookUrlSyntax('https://user:pass@hooks.slack.com/test'));
  });

  it('sanitizes CSV formula injection payloads', () => {
    assert.equal(sanitizeCsvField('=CMD()'), `"'=CMD()"`);
    assert.equal(sanitizeCsvField('  +SUM(A1:A2)'), `"'  +SUM(A1:A2)"`);
    assert.equal(sanitizeCsvField('-1+1'), `"'-1+1"`);
    assert.equal(sanitizeCsvField('@SUM(1,2)'), `"'@SUM(1,2)"`);
    assert.equal(sanitizeCsvField('normal "quoted" text'), `"normal ""quoted"" text"`);
  });

  it('enforces REQUIRE_KEYLESS_DWD on raw service_account keys', () => {
    const prev = process.env.REQUIRE_KEYLESS_DWD;
    try {
      process.env.REQUIRE_KEYLESS_DWD = 'true';
      assert.throws(() =>
        validateOptionalCredentialsJson(JSON.stringify({ type: 'service_account' }))
      );
      assert.doesNotThrow(() =>
        validateOptionalCredentialsJson(JSON.stringify({ type: 'external_account' }))
      );
      assert.throws(() => validateOptionalCredentialsJson('not-json'));
    } finally {
      if (prev === undefined) delete process.env.REQUIRE_KEYLESS_DWD;
      else process.env.REQUIRE_KEYLESS_DWD = prev;
    }
  });
});

describe('API RBAC, Quorum, Break-Glass, and Security Integration', () => {
  let adminToken = '';
  let requesterToken = '';
  let approver1Token = '';
  let approver2Token = '';
  let auditorToken = '';
  let tenantSpaceId = '';

  it('serves health, readiness, and auth status probes', async () => {
    const health = await api('/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.data.status, 'ok');

    const ready = await api('/readyz');
    assert.equal(ready.status, 200);
    assert.equal(ready.data.status, 'ready');

    const status = await api('/api/auth/status');
    assert.equal(status.status, 200);
    assert.equal(status.data.authMode, 'LOCAL');
    assert.equal(status.data.showBootstrapHint, true);
  });

  it('authenticates bootstrap admin and enforces login schema validation', async () => {
    const badType = await api('/api/auth/login', {
      method: 'POST',
      body: { email: { $ne: 1 }, password: ['bad'] }
    });
    assert.equal(badType.status, 400);

    const wrongPw = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'superadmin@company.com', password: 'wrong' }
    });
    assert.equal(wrongPw.status, 401);

    const login = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'superadmin@company.com', password: 'password' }
    });
    assert.equal(login.status, 200);
    assert.ok(login.data.token);
    assert.equal(login.data.user.password, undefined);
    adminToken = login.data.token;
  });

  it('rejects SSE token in query string and requires Authorization header', async () => {
    const queryAttempt = await api(`/api/events?token=${encodeURIComponent(adminToken)}`);
    assert.equal(queryAttempt.status, 401);

    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/events`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: controller.signal
    });
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));

    const reader = res.body!.getReader();
    const firstChunk = await reader.read();
    const text = new TextDecoder().decode(firstChunk.value);
    assert.ok(text.includes('"CONNECTED"'));
    controller.abort();
  });

  it('provisions multi-role users, validates webhook SSRF on save, and isolates spaces/secrets', async () => {
    // Reject insecure webhook on config save
    const badWebhook = await api('/api/config', {
      method: 'POST',
      token: adminToken,
      body: { webhookUrl: 'http://169.254.169.254/latest/meta-data' }
    });
    assert.equal(badWebhook.status, 400);

    // Save valid global webhook to test redaction for non-admins
    const goodConfig = await api('/api/config', {
      method: 'POST',
      token: adminToken,
      body: {
        adminEmail: 'operator@company.com',
        webhookUrl: 'https://hooks.slack.com/services/T000/B000/SECRETTOKEN'
      }
    });
    assert.equal(goodConfig.status, 200);

    // Create secondary space
    const spaceRes = await api('/api/spaces', {
      method: 'POST',
      token: adminToken,
      body: {
        name: 'Subsidiary EU',
        domain: 'eu.company.com',
        adminEmail: 'ops@eu.company.com',
        autoApproval: false,
        groupPolicies: [
          {
            groupEmail: 'gws-user-admins@eu.company.com',
            requiredAttributes: ['oncall'],
            maxDurationMinutes: 120,
            requiredApprovals: 1
          }
        ]
      }
    });
    assert.equal(spaceRes.status, 201);
    tenantSpaceId = spaceRes.data.space.id;

    // Updating a nonexistent space ID must return 404 (not create an arbitrary ID)
    const missingSpacePut = await api('/api/spaces/nonexistent-id', {
      method: 'PUT',
      token: adminToken,
      body: {
        name: 'Forged',
        domain: 'forged.example.com',
        adminEmail: 'ops@forged.example.com'
      }
    });
    assert.equal(missingSpacePut.status, 404);

    // Create users across all roles
    const usersToCreate = [
      {
        email: 'req@company.com',
        name: 'Req User',
        role: 'REQUESTER',
        password: 'Password123!',
        attributes: ['oncall', 'security'],
        assignedSpaces: ['global']
      },
      {
        email: 'approver1@company.com',
        name: 'Approver One',
        role: 'APPROVER',
        password: 'Password123!',
        attributes: ['oncall'],
        assignedSpaces: ['global']
      },
      {
        email: 'approver2@company.com',
        name: 'Approver Two',
        role: 'APPROVER',
        password: 'Password123!',
        attributes: ['security'],
        assignedSpaces: ['global']
      },
      {
        email: 'auditor@company.com',
        name: 'Compliance Auditor',
        role: 'AUDITOR',
        password: 'Password123!',
        attributes: [],
        assignedSpaces: ['global']
      }
    ];

    for (const u of usersToCreate) {
      const created = await api('/api/users', { method: 'POST', token: adminToken, body: u });
      assert.equal(created.status, 201);
    }

    requesterToken = (
      await api('/api/auth/login', {
        method: 'POST',
        body: { email: 'req@company.com', password: 'Password123!' }
      })
    ).data.token;
    approver1Token = (
      await api('/api/auth/login', {
        method: 'POST',
        body: { email: 'approver1@company.com', password: 'Password123!' }
      })
    ).data.token;
    approver2Token = (
      await api('/api/auth/login', {
        method: 'POST',
        body: { email: 'approver2@company.com', password: 'Password123!' }
      })
    ).data.token;
    auditorToken = (
      await api('/api/auth/login', {
        method: 'POST',
        body: { email: 'auditor@company.com', password: 'Password123!' }
      })
    ).data.token;

    // Non-admin config must redact webhookUrl and adminEmail
    const reqConfig = await api('/api/config', { token: requesterToken });
    assert.equal(reqConfig.status, 200);
    assert.equal(reqConfig.data.webhookUrl, undefined);
    assert.equal(reqConfig.data.adminEmail, undefined);

    // Non-admin spaces must only include assigned spaces (requester is only in 'global')
    const reqSpaces = await api('/api/spaces', { token: requesterToken });
    assert.equal(reqSpaces.status, 200);
    assert.equal(reqSpaces.data.length, 0);

    // Non-admin groups must not include unassigned EU space groups
    const reqGroups = await api('/api/groups', { token: requesterToken });
    assert.equal(reqGroups.status, 200);
    assert.equal(
      reqGroups.data.some((g: { email: string }) => g.email.endsWith('@eu.company.com')),
      false
    );

    // REQUESTER must NOT see other users' seeded requests
    const reqList = await api('/api/requests', { token: requesterToken });
    assert.equal(reqList.status, 200);
    assert.equal(
      reqList.data.every((r: { requesterEmail: string }) => r.requesterEmail === 'req@company.com'),
      true
    );
  });

  it('blocks unconfigured groups (allowlist) and forged spaceId values', async () => {
    const unconfigured = await api('/api/requests', {
      method: 'POST',
      token: requesterToken,
      body: {
        groupEmail: 'board-executives@company.com',
        groupName: 'Board Executives',
        justification: 'Attempting unauthorized group elevation',
        durationMinutes: 30
      }
    });
    assert.equal(unconfigured.status, 403);

    const forgedSpace = await api('/api/requests', {
      method: 'POST',
      token: requesterToken,
      body: {
        groupEmail: 'gws-user-admins@company.com',
        groupName: 'GWS User Admins Group',
        justification: 'Attempting cross-space approval queue injection',
        durationMinutes: 30,
        spaceId: tenantSpaceId
      }
    });
    assert.equal(forgedSpace.status, 400);
  });

  it('enforces 2-peer quorum, self-approval block, duplicate guard, extension bounds, and revocation', async () => {
    // Submit request for Tier-0 2-peer group (gws-super-admins@company.com, max 60m)
    const createRes = await api('/api/requests', {
      method: 'POST',
      token: requesterToken,
      body: {
        groupEmail: 'gws-super-admins@company.com',
        groupName: 'GWS Super Admins Group',
        justification: 'Investigating critical SSO outage',
        ticketId: 'INC-2048',
        durationMinutes: 60
      }
    });
    assert.equal(createRes.status, 201);
    const reqId = createRes.data.request.id;
    assert.equal(createRes.data.request.status, 'PENDING');
    assert.equal(createRes.data.request.requiredApprovals, 2);

    // Duplicate pending request for same group must be blocked with 409
    const dupRes = await api('/api/requests', {
      method: 'POST',
      token: requesterToken,
      body: {
        groupEmail: 'gws-super-admins@company.com',
        groupName: 'GWS Super Admins Group',
        justification: 'Duplicate submission',
        durationMinutes: 30
      }
    });
    assert.equal(dupRes.status, 409);

    // First peer approval -> quorum 1/2 (still PENDING)
    const approve1 = await api(`/api/requests/${reqId}/approve`, {
      method: 'POST',
      token: approver1Token,
      body: { reviewNote: 'Verified incident ticket' }
    });
    assert.equal(approve1.status, 200);
    assert.equal(approve1.data.quorumPending, true);
    assert.equal(approve1.data.request.status, 'PENDING');

    // Same approver cannot complete quorum twice
    const approve1Again = await api(`/api/requests/${reqId}/approve`, {
      method: 'POST',
      token: approver1Token
    });
    assert.equal(approve1Again.status, 400);

    // Second independent peer completes quorum -> ACTIVE
    const approve2 = await api(`/api/requests/${reqId}/approve`, {
      method: 'POST',
      token: approver2Token,
      body: { reviewNote: 'Second sign-off' }
    });
    assert.equal(approve2.status, 200);
    assert.equal(approve2.data.request.status, 'ACTIVE');

    // Cannot extend beyond 60m policy max
    const extendOverMax = await api(`/api/requests/${reqId}/extend`, {
      method: 'POST',
      token: requesterToken
    });
    assert.equal(extendOverMax.status, 400);

    // Orphan remediation must block removing an active JIT lease holder
    const orphanActiveGuard = await api('/api/config/policies/remediate-orphan', {
      method: 'POST',
      token: adminToken,
      body: {
        groupEmail: 'gws-super-admins@company.com',
        memberEmail: 'req@company.com'
      }
    });
    assert.equal(orphanActiveGuard.status, 409);

    // Owner can early-revoke their own session
    const revokeRes = await api(`/api/requests/${reqId}/revoke`, {
      method: 'POST',
      token: requesterToken
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.data.request.status, 'REVOKED');
  });

  it('enforces break-glass requirements, 30m cap, non-extensibility, and cron auto-expiration', async () => {
    // Missing ticketId rejected
    const noTicket = await api('/api/requests', {
      method: 'POST',
      token: requesterToken,
      body: {
        groupEmail: 'gws-super-admins@company.com',
        groupName: 'GWS Super Admins Group',
        justification: 'P0 production incident',
        isBreakGlass: true,
        durationMinutes: 60
      }
    });
    assert.equal(noTicket.status, 400);

    // Valid break-glass activates immediately and caps at 30m
    const bgRes = await api('/api/requests', {
      method: 'POST',
      token: requesterToken,
      body: {
        groupEmail: 'gws-super-admins@company.com',
        groupName: 'GWS Super Admins Group',
        justification: 'P0 domain lockout recovery',
        ticketId: 'INC-9001',
        isBreakGlass: true,
        durationMinutes: 60
      }
    });
    assert.equal(bgRes.status, 201);
    assert.equal(bgRes.data.request.status, 'ACTIVE');
    assert.equal(bgRes.data.request.durationMinutes, 30);
    const bgRequest = bgRes.data.request;

    // Break-glass cannot be extended
    const bgExtend = await api(`/api/requests/${bgRequest.id}/extend`, {
      method: 'POST',
      token: requesterToken
    });
    assert.equal(bgExtend.status, 400);

    // Force expiry into the past and verify /api/internal/cron/expire revokes it
    await updateRequest({
      ...bgRequest,
      expiresAt: new Date(Date.now() - 60000).toISOString()
    });

    const badCron = await api('/api/internal/cron/expire', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'wrong-secret' }
    });
    assert.equal(badCron.status, 401);

    const goodCron = await api('/api/internal/cron/expire', {
      method: 'POST',
      headers: { 'X-Cron-Secret': process.env.CRON_SECRET! }
    });
    assert.equal(goodCron.status, 200);
    assert.equal(goodCron.data.revokedCount, 1);
  });

  it('enforces audit CSV RBAC and admin lockout guards', async () => {
    const reqExport = await api('/api/logs/export', { token: requesterToken });
    assert.equal(reqExport.status, 403);

    const audExport = await api('/api/logs/export', { token: auditorToken });
    assert.equal(audExport.status, 200);
    assert.ok((audExport.headers.get('content-type') || '').includes('text/csv'));
    assert.ok(String(audExport.data).includes('BREAK_GLASS_JIT'));

    // Admin self-demotion and self-deletion are blocked
    const selfDemote = await api('/api/users/superadmin@company.com', {
      method: 'PUT',
      token: adminToken,
      body: { name: 'Super Admin', role: 'REQUESTER' }
    });
    assert.equal(selfDemote.status, 400);

    const selfDelete = await api('/api/users/superadmin@company.com', {
      method: 'DELETE',
      token: adminToken
    });
    assert.equal(selfDelete.status, 400);
  });
});
