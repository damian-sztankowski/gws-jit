import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

let tempDir = '';
let server: Server;
let baseUrl = '';

let computeNextOccurrenceUtc: typeof import('../src/governance.js').computeNextOccurrenceUtc;
let classifyOrphanReasons: typeof import('../src/governance.js').classifyOrphanReasons;
let computeOrphanSeverity: typeof import('../src/governance.js').computeOrphanSeverity;
let GovernancePackSchema: typeof import('../src/governance.js').GovernancePackSchema;

let updateRequest: typeof import('../src/db.js').updateRequest;
let savePamSchedule: typeof import('../src/db.js').savePamSchedule;
let saveOrphanFinding: typeof import('../src/db.js').saveOrphanFinding;
let getOrphanFindings: typeof import('../src/db.js').getOrphanFindings;
let getRequestById: typeof import('../src/db.js').getRequestById;

let listGroupMembers: typeof import('../src/google.js').listGroupMembers;
let resetMockDirectoryState: typeof import('../src/google.js').resetMockDirectoryState;
let setMockDirectoryUserForTests: typeof import('../src/google.js').setMockDirectoryUserForTests;
let addMockDirectoryMemberForTests: typeof import('../src/google.js').addMockDirectoryMemberForTests;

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
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gws-jit-pam-pack-test-'));
  process.env.JIT_DB_PATH = path.join(tempDir, 'db.json');
  process.env.NODE_ENV = 'test';
  process.env.AUTH_MODE = 'LOCAL';
  process.env.CRON_SECRET = 'pam-pack-test-secret-0123456789abcdef0123456789';

  const dbMod = await import('../src/db.js');
  const govMod = await import('../src/governance.js');
  const googleMod = await import('../src/google.js');
  const appMod = await import('../src/app.js');

  dbMod.resetDbStateForTests();
  googleMod.resetMockDirectoryState();

  computeNextOccurrenceUtc = govMod.computeNextOccurrenceUtc;
  classifyOrphanReasons = govMod.classifyOrphanReasons;
  computeOrphanSeverity = govMod.computeOrphanSeverity;
  GovernancePackSchema = govMod.GovernancePackSchema;

  updateRequest = dbMod.updateRequest;
  savePamSchedule = dbMod.savePamSchedule;
  saveOrphanFinding = dbMod.saveOrphanFinding;
  getOrphanFindings = dbMod.getOrphanFindings;
  getRequestById = dbMod.getRequestById;

  listGroupMembers = googleMod.listGroupMembers;
  resetMockDirectoryState = googleMod.resetMockDirectoryState;
  setMockDirectoryUserForTests = googleMod.setMockDirectoryUserForTests;
  addMockDirectoryMemberForTests = googleMod.addMockDirectoryMemberForTests;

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
  resetMockDirectoryState();
  if (server) {
    const eventsMod = await import('../src/events.js');
    eventsMod.closeAllSseClients();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (tempDir) {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

describe('Governance Primitives: Recurrence, Orphan Classification, and Presets', () => {
  it('computes deterministic UTC occurrences for DAILY, WEEKLY, and MONTHLY schedules', () => {
    const base = new Date('2026-06-01T00:00:00.000Z'); // Monday
    const end = '2026-08-31T23:59:59.000Z';

    const daily = computeNextOccurrenceUtc(
      {
        frequency: 'DAILY',
        startTimeUtc: '02:30',
        startsOn: base.toISOString(),
        endsOn: end
      },
      new Date('2026-06-01T02:30:00.000Z'),
      false
    );
    assert.equal(daily, '2026-06-02T02:30:00.000Z');

    const weekly = computeNextOccurrenceUtc(
      {
        frequency: 'WEEKLY',
        daysOfWeek: [0, 3], // Sun, Wed
        startTimeUtc: '04:00',
        startsOn: base.toISOString(),
        endsOn: end
      },
      base,
      true
    );
    assert.equal(weekly, '2026-06-03T04:00:00.000Z'); // Wednesday

    const monthly = computeNextOccurrenceUtc(
      {
        frequency: 'MONTHLY',
        dayOfMonth: 15,
        startTimeUtc: '01:00',
        startsOn: base.toISOString(),
        endsOn: end
      },
      base,
      true
    );
    assert.equal(monthly, '2026-06-15T01:00:00.000Z');

    const expired = computeNextOccurrenceUtc(
      {
        frequency: 'DAILY',
        startTimeUtc: '02:00',
        startsOn: '2026-01-01T00:00:00.000Z',
        endsOn: '2026-01-05T00:00:00.000Z'
      },
      new Date('2026-01-06T00:00:00.000Z'),
      true
    );
    assert.equal(expired, null);
  });

  it('classifies orphan signals and computes deterministic risk severity', () => {
    const suspendedReasons = classifyOrphanReasons({
      hasActiveGrant: false,
      isPortalRegistered: false,
      directorySnapshot: { email: 'gone@company.com', existsInDirectory: true, suspended: true },
      staleAccountDays: 60
    });
    assert.ok(suspendedReasons.includes('STANDING_BYPASS'));
    assert.ok(suspendedReasons.includes('SUSPENDED_ACCOUNT'));
    assert.ok(suspendedReasons.includes('UNMAPPED_IDENTITY'));
    assert.equal(computeOrphanSeverity(suspendedReasons), 'CRITICAL');

    const staleReasons = classifyOrphanReasons({
      hasActiveGrant: false,
      isPortalRegistered: true,
      directorySnapshot: {
        email: 'stale@company.com',
        existsInDirectory: true,
        suspended: false,
        inactiveDays: 75
      },
      staleAccountDays: 60
    });
    assert.deepEqual(staleReasons, ['STANDING_BYPASS', 'STALE_ACCOUNT']);
    assert.equal(computeOrphanSeverity(staleReasons, { groupEmail: 'x@c.com', requiredAttributes: [], requiredApprovals: 2 }), 'CRITICAL');
    assert.equal(computeOrphanSeverity(staleReasons, { groupEmail: 'x@c.com', requiredAttributes: [], requiredApprovals: 1 }), 'HIGH');
  });

  it('validates all bundled standardized Governance Pack presets on disk', async () => {
    const presetDir = path.resolve(process.cwd(), '..', 'governance-pack', 'presets');
    const files = ['soc2-type2.pack.json', 'iso27001.pack.json', 'dora-nis2.pack.json'];
    for (const f of files) {
      const raw = await fs.readFile(path.join(presetDir, f), 'utf-8');
      const parsed = GovernancePackSchema.safeParse(JSON.parse(raw));
      assert.equal(parsed.success, true, `Expected preset ${f} to satisfy GovernancePackSchema`);
    }
  });
});

describe('Scheduled PAM Grants + Orphan Account Attestation End-to-End', () => {
  let adminToken = '';
  let requesterToken = '';
  let approverToken = '';
  let auditorToken = '';

  it('authenticates admin and provisions requester, approver, and auditor accounts', async () => {
    const login = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'superadmin@company.com', password: 'password' }
    });
    assert.equal(login.status, 200);
    adminToken = login.data.token;

    const users = [
      {
        email: 'sre@company.com',
        name: 'SRE Operator',
        role: 'REQUESTER',
        password: 'Password123!',
        attributes: ['oncall', 'security', 'cdt'],
        assignedSpaces: ['global']
      },
      {
        email: 'lead@company.com',
        name: 'Team Lead',
        role: 'APPROVER',
        password: 'Password123!',
        attributes: ['oncall', 'security'],
        assignedSpaces: ['global']
      },
      {
        email: 'sec-auditor@company.com',
        name: 'Security Auditor',
        role: 'AUDITOR',
        password: 'Password123!',
        attributes: [],
        assignedSpaces: ['global']
      }
    ];
    for (const u of users) {
      const res = await api('/api/users', { method: 'POST', token: adminToken, body: u });
      assert.equal(res.status, 201);
    }

    requesterToken = (
      await api('/api/auth/login', {
        method: 'POST',
        body: { email: 'sre@company.com', password: 'Password123!' }
      })
    ).data.token;
    approverToken = (
      await api('/api/auth/login', {
        method: 'POST',
        body: { email: 'lead@company.com', password: 'Password123!' }
      })
    ).data.token;
    auditorToken = (
      await api('/api/auth/login', {
        method: 'POST',
        body: { email: 'sec-auditor@company.com', password: 'Password123!' }
      })
    ).data.token;
  });

  it('queues scheduled PAM grants on approval, enforces window overlap & cancellation, and activates via pam-tick', async () => {
    const start1 = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const start2NonOverlap = new Date(Date.now() + 6 * 3600 * 1000).toISOString();

    // Reject break-glass combined with scheduledStartAt
    const invalidBg = await api('/api/requests', {
      method: 'POST',
      token: requesterToken,
      body: {
        groupEmail: 'gws-security-ops@company.com',
        groupName: 'GWS Security Ops Group',
        justification: 'Invalid combo',
        ticketId: 'INC-100',
        isBreakGlass: true,
        scheduledStartAt: start1,
        durationMinutes: 30
      }
    });
    assert.equal(invalidBg.status, 400);

    // Create scheduled one-time grant
    const create1 = await api('/api/requests', {
      method: 'POST',
      token: requesterToken,
      body: {
        groupEmail: 'gws-user-admins@company.com',
        groupName: 'GWS User Admins Group',
        justification: 'Planned quarterly directory cleanup window',
        ticketId: 'CHG-3010',
        scheduledStartAt: start1,
        timeZone: 'Europe/Warsaw',
        durationMinutes: 60
      }
    });
    assert.equal(create1.status, 201);
    assert.equal(create1.data.request.status, 'PENDING');
    assert.equal(create1.data.request.grantType, 'SCHEDULED');
    const req1Id = create1.data.request.id;

    // Overlapping scheduled request for same group must fail with 409
    const overlapRes = await api('/api/requests', {
      method: 'POST',
      token: requesterToken,
      body: {
        groupEmail: 'gws-user-admins@company.com',
        groupName: 'GWS User Admins Group',
        justification: 'Overlapping window',
        scheduledStartAt: new Date(Date.parse(start1) + 15 * 60000).toISOString(),
        timeZone: 'UTC',
        durationMinutes: 30
      }
    });
    assert.equal(overlapRes.status, 409);

    // Non-overlapping future window for same group IS allowed
    const create2 = await api('/api/requests', {
      method: 'POST',
      token: requesterToken,
      body: {
        groupEmail: 'gws-user-admins@company.com',
        groupName: 'GWS User Admins Group',
        justification: 'Second non-overlapping maintenance window',
        scheduledStartAt: start2NonOverlap,
        timeZone: 'UTC',
        durationMinutes: 30
      }
    });
    assert.equal(create2.status, 201);

    // Cancel second request before approval
    const cancel2 = await api(`/api/requests/${create2.data.request.id}/cancel`, {
      method: 'POST',
      token: requesterToken
    });
    assert.equal(cancel2.status, 200);
    assert.equal(cancel2.data.request.status, 'CANCELLED');

    // Peer approves first scheduled grant -> transitions to SCHEDULED (NOT ACTIVE yet!)
    const approve1 = await api(`/api/requests/${req1Id}/approve`, {
      method: 'POST',
      token: approverToken,
      body: { reviewNote: 'Change window verified' }
    });
    assert.equal(approve1.status, 200);
    assert.equal(approve1.data.request.status, 'SCHEDULED');

    // Member is NOT yet in Google Workspace group before window starts
    const membersBefore = await listGroupMembers('gws-user-admins@company.com');
    assert.equal(membersBefore.includes('sre@company.com'), false);

    // Move scheduledStartAt to now - 2s and trigger /api/internal/cron/pam-tick
    await updateRequest({
      ...approve1.data.request,
      scheduledStartAt: new Date(Date.now() - 2000).toISOString(),
      scheduledEndAt: new Date(Date.now() + 58 * 60000).toISOString()
    });

    const tickRes = await api('/api/internal/cron/pam-tick', {
      method: 'POST',
      headers: { 'X-Cron-Secret': process.env.CRON_SECRET! }
    });
    assert.equal(tickRes.status, 200);
    assert.equal(tickRes.data.activatedCount, 1);

    const activeGrant = await getRequestById(req1Id);
    assert.equal(activeGrant?.status, 'ACTIVE');
    const membersAfter = await listGroupMembers('gws-user-admins@company.com');
    assert.equal(membersAfter.includes('sre@company.com'), true);

    // Revoke to leave clean state
    const rev = await api(`/api/requests/${req1Id}/revoke`, {
      method: 'POST',
      token: requesterToken
    });
    assert.equal(rev.status, 200);
  });

  it('blocks scheduled PAM grant activation if requester becomes suspended in Google Workspace', async () => {
    const futureStart = new Date(Date.now() + 3600 * 1000).toISOString();
    const created = await api('/api/requests', {
      method: 'POST',
      token: requesterToken,
      body: {
        groupEmail: 'gws-user-admins@company.com',
        groupName: 'GWS User Admins Group',
        justification: 'Scheduled task before offboarding',
        scheduledStartAt: futureStart,
        timeZone: 'UTC',
        durationMinutes: 30
      }
    });
    assert.equal(created.status, 201);
    const reqId = created.data.request.id;

    const approved = await api(`/api/requests/${reqId}/approve`, {
      method: 'POST',
      token: approverToken
    });
    assert.equal(approved.data.request.status, 'SCHEDULED');

    // Simulate user offboarding/suspension before window opens
    setMockDirectoryUserForTests('sre@company.com', {
      email: 'sre@company.com',
      existsInDirectory: true,
      suspended: true,
      archived: false
    });

    await updateRequest({
      ...approved.data.request,
      scheduledStartAt: new Date(Date.now() - 2000).toISOString(),
      scheduledEndAt: new Date(Date.now() + 28 * 60000).toISOString()
    });

    const tickRes = await api('/api/internal/cron/pam-tick', {
      method: 'POST',
      headers: { 'X-Cron-Secret': process.env.CRON_SECRET! }
    });
    assert.equal(tickRes.status, 200);
    assert.equal(tickRes.data.failedCount, 1);

    const failedGrant = await getRequestById(reqId);
    assert.equal(failedGrant?.status, 'FAILED');
    assert.ok(failedGrant?.failureReason?.includes('suspended'));

    // Restore healthy directory profile for sre@company.com
    setMockDirectoryUserForTests('sre@company.com', {
      email: 'sre@company.com',
      existsInDirectory: true,
      suspended: false,
      archived: false,
      inactiveDays: 0
    });
  });

  it('creates, approves, pauses/resumes, and materializes recurring PAM schedules', async () => {
    const createSched = await api('/api/schedules', {
      method: 'POST',
      token: requesterToken,
      body: {
        name: 'Weekly Sunday Patch Window',
        groupEmail: 'gws-user-admins@company.com',
        groupName: 'GWS User Admins Group',
        justification: 'Recurring weekly user lifecycle maintenance',
        ticketId: 'CHG-5001',
        frequency: 'WEEKLY',
        daysOfWeek: [0, 3],
        startTimeUtc: '02:00',
        timeZone: 'Europe/Warsaw',
        durationMinutes: 60,
        startsOn: new Date(Date.now() - 3600 * 1000).toISOString(),
        endsOn: new Date(Date.now() + 30 * 86400 * 1000).toISOString()
      }
    });
    assert.equal(createSched.status, 201);
    const schedId = createSched.data.schedule.id;
    assert.equal(createSched.data.schedule.status, 'PENDING_APPROVAL');

    // Self-approval blocked
    const selfApp = await api(`/api/schedules/${schedId}/approve`, {
      method: 'POST',
      token: requesterToken
    });
    assert.equal(selfApp.status, 403);

    // Approver approves -> ACTIVE
    const appRes = await api(`/api/schedules/${schedId}/approve`, {
      method: 'POST',
      token: approverToken,
      body: { reviewNote: 'Approved for Q4' }
    });
    assert.equal(appRes.status, 200);
    assert.equal(appRes.data.schedule.status, 'ACTIVE');

    // Pause & resume
    const pauseRes = await api(`/api/schedules/${schedId}/pause`, {
      method: 'POST',
      token: requesterToken
    });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.data.schedule.status, 'PAUSED');

    const resumeRes = await api(`/api/schedules/${schedId}/resume`, {
      method: 'POST',
      token: requesterToken
    });
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.data.schedule.status, 'ACTIVE');

    // Force nextRunAt due and trigger pam-tick -> materializes & activates recurring grant!
    await savePamSchedule({
      ...resumeRes.data.schedule,
      nextRunAt: new Date(Date.now() - 1000).toISOString()
    });

    const tick = await api('/api/internal/cron/pam-tick', {
      method: 'POST',
      headers: { 'X-Cron-Secret': process.env.CRON_SECRET! }
    });
    assert.equal(tick.status, 200);
    assert.equal(tick.data.materializedCount, 1);
    assert.equal(tick.data.activatedCount, 1);

    // Clean up materialized grant and revoke schedule
    const allReqs = (await api('/api/requests', { token: adminToken })).data;
    const instance = allReqs.find((r: any) => r.scheduleId === schedId);
    assert.ok(instance);
    assert.equal(instance.grantType, 'RECURRING_INSTANCE');
    assert.equal(instance.status, 'ACTIVE');

    await api(`/api/requests/${instance.id}/revoke`, { method: 'POST', token: adminToken });
    const revokeSched = await api(`/api/schedules/${schedId}/revoke`, {
      method: 'POST',
      token: adminToken
    });
    assert.equal(revokeSched.status, 200);
    assert.equal(revokeSched.data.schedule.status, 'REVOKED');
  });

  it('runs orphan attestation sweep, enforces waiver expiry, converts orphans to Scheduled PAM, applies DORA pack auto-remediation, and exports SHA-256 evidence', async () => {
    // Requester cannot access attestation endpoints
    const forbiddenOverview = await api('/api/attestation/overview', { token: requesterToken });
    assert.equal(forbiddenOverview.status, 403);

    // Trigger scheduled orphan attestation sweep via Cloud Scheduler endpoint
    const sweepRes = await api('/api/internal/cron/attest', {
      method: 'POST',
      headers: { 'X-Cron-Secret': process.env.CRON_SECRET! }
    });
    assert.equal(sweepRes.status, 200);
    assert.equal(sweepRes.data.campaign.triggerType, 'SCHEDULED');
    assert.equal(sweepRes.data.campaign.directoryUserLookupActive, true);
    assert.ok(sweepRes.data.campaign.findingsOpened >= 3);

    const overview = await api('/api/attestation/overview', { token: auditorToken });
    assert.equal(overview.status, 200);
    const findings = overview.data.findings as any[];

    const suspendedFinding = findings.find(
      (f) => f.memberEmail === 'departed-contractor@company.com' && f.status === 'OPEN'
    );
    const dormantFinding = findings.find(
      (f) => f.memberEmail === 'dormant-admin@company.com' && f.status === 'OPEN'
    );
    const standingFinding = findings.find(
      (f) =>
        f.memberEmail === 'orphaned-user@company.com' &&
        f.groupEmail === 'gws-user-admins@company.com' &&
        f.status === 'OPEN'
    );
    assert.ok(suspendedFinding, 'Expected suspended contractor finding');
    assert.equal(suspendedFinding.severity, 'CRITICAL');
    assert.ok(suspendedFinding.reasons.includes('SUSPENDED_ACCOUNT'));
    assert.ok(dormantFinding, 'Expected dormant admin finding');
    assert.ok(dormantFinding.reasons.includes('STALE_ACCOUNT'));
    assert.ok(standingFinding, 'Expected standing bypass finding');

    // Suspended account CANNOT be waived or converted to Scheduled PAM
    const badWaive = await api(`/api/attestation/findings/${suspendedFinding.id}/waive`, {
      method: 'POST',
      token: adminToken,
      body: {
        waivedUntil: new Date(Date.now() + 7 * 86400 * 1000).toISOString(),
        justification: 'Attempting to waive suspended account'
      }
    });
    assert.equal(badWaive.status, 400);

    const badConvert = await api(
      `/api/attestation/findings/${suspendedFinding.id}/convert-to-pam`,
      {
        method: 'POST',
        token: adminToken,
        body: {
          mode: 'ONE_TIME',
          scheduledStartAt: new Date(Date.now() + 3600 * 1000).toISOString(),
          durationMinutes: 30,
          timeZone: 'UTC',
          justification: 'Attempting to convert suspended account'
        }
      }
    );
    assert.equal(badConvert.status, 400);

    // 1. Waive standing finding on billing group, then expire waiver and confirm re-opening
    const billingStanding = findings.find(
      (f) =>
        f.memberEmail === 'orphaned-user@company.com' &&
        f.groupEmail === 'gws-billing-leads@company.com' &&
        f.status === 'OPEN'
    );
    assert.ok(billingStanding);
    const waiveRes = await api(`/api/attestation/findings/${billingStanding.id}/waive`, {
      method: 'POST',
      token: adminToken,
      body: {
        waivedUntil: new Date(Date.now() + 7 * 86400 * 1000).toISOString(),
        justification: 'Quarter-end finance reconciliation exception',
        ticketId: 'FIN-402'
      }
    });
    assert.equal(waiveRes.status, 200);
    assert.equal(waiveRes.data.finding.status, 'WAIVED');

    // Expire waiver in DB and sweep -> reopens with WAIVER_EXPIRED
    await saveOrphanFinding({
      ...waiveRes.data.finding,
      waivedUntil: new Date(Date.now() - 60000).toISOString()
    });
    const sweepAfterExpiry = await api('/api/attestation/sweep', {
      method: 'POST',
      token: adminToken,
      body: {}
    });
    assert.equal(sweepAfterExpiry.status, 200);
    assert.equal(sweepAfterExpiry.data.campaign.waiversExpiredCount, 1);

    const refreshed = await getOrphanFindings();
    const reopened = refreshed.find((f) => f.id === billingStanding.id);
    assert.equal(reopened?.status, 'OPEN');
    assert.ok(reopened?.reasons.includes('WAIVER_EXPIRED'));

    // 2. Convert standing bypass finding -> ONE_TIME Scheduled PAM grant
    const convertOneTime = await api(
      `/api/attestation/findings/${standingFinding.id}/convert-to-pam`,
      {
        method: 'POST',
        token: adminToken,
        body: {
          mode: 'ONE_TIME',
          scheduledStartAt: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
          durationMinutes: 60,
          timeZone: 'Europe/Warsaw',
          ticketId: 'CHG-7700',
          justification: 'Replace permanent admin role with scheduled maintenance window'
        }
      }
    );
    assert.equal(convertOneTime.status, 201);
    assert.equal(convertOneTime.data.finding.status, 'CONVERTED_TO_SCHEDULED_PAM');
    assert.equal(convertOneTime.data.grant.status, 'SCHEDULED');
    assert.equal(convertOneTime.data.grant.sourceOrphanFindingId, standingFinding.id);

    // Standing member is immediately stripped from Google Workspace group!
    const userAdminsMembers = await listGroupMembers('gws-user-admins@company.com');
    assert.equal(userAdminsMembers.includes('orphaned-user@company.com'), false);

    // 3. Convert dormant admin finding -> RECURRING PAM schedule
    const convertRecurring = await api(
      `/api/attestation/findings/${dormantFinding.id}/convert-to-pam`,
      {
        method: 'POST',
        token: adminToken,
        body: {
          mode: 'RECURRING',
          name: 'Monthly Security Audit Window',
          frequency: 'MONTHLY',
          dayOfMonth: 15,
          startTimeUtc: '03:00',
          timeZone: 'UTC',
          durationMinutes: 60,
          startsOn: new Date().toISOString(),
          endsOn: new Date(Date.now() + 60 * 86400 * 1000).toISOString(),
          ticketId: 'CHG-7701',
          justification: 'Replace dormant direct membership with bounded monthly schedule'
        }
      }
    );
    assert.equal(convertRecurring.status, 201);
    assert.equal(convertRecurring.data.finding.status, 'CONVERTED_TO_SCHEDULED_PAM');
    assert.equal(convertRecurring.data.schedule.status, 'ACTIVE');
    assert.equal(convertRecurring.data.schedule.sourceOrphanFindingId, dormantFinding.id);
    const secOpsMembers = await listGroupMembers('gws-security-ops@company.com');
    assert.equal(secOpsMembers.includes('dormant-admin@company.com'), false);

    // 4. Dry-run & Apply standardized DORA_NIS2 Governance Pack (auto-remediates suspended + overdue orphans!)
    const doraPath = path.resolve(
      process.cwd(),
      '..',
      'governance-pack',
      'presets',
      'dora-nis2.pack.json'
    );
    const doraPack = JSON.parse(await fs.readFile(doraPath, 'utf-8'));

    const dryRunRes = await api('/api/governance/pack/apply', {
      method: 'POST',
      token: adminToken,
      body: { pack: doraPack, dryRun: true }
    });
    assert.equal(dryRunRes.status, 200);
    assert.equal(dryRunRes.data.dryRun, true);
    assert.equal(dryRunRes.data.diff.complianceProfileChanged.to, 'DORA_NIS2');

    const applyRes = await api('/api/governance/pack/apply', {
      method: 'POST',
      token: adminToken,
      body: { pack: doraPack, dryRun: false }
    });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.data.complianceProfile, 'DORA_NIS2');

    // Add a fresh SLA-overdue orphan to verify autoRemediateOverdueOrphans too
    addMockDirectoryMemberForTests('gws-billing-leads@company.com', 'overdue-bypass@company.com');
    await saveOrphanFinding({
      ...reopened!,
      slaDueAt: new Date(Date.now() - 3600 * 1000).toISOString()
    });

    const doraSweep = await api('/api/attestation/sweep', {
      method: 'POST',
      token: adminToken,
      body: {}
    });
    assert.equal(doraSweep.status, 200);
    assert.ok(
      doraSweep.data.campaign.autoRemediatedCount >= 2,
      'DORA_NIS2 sweep must auto-remediate suspended contractor AND SLA-overdue orphan'
    );

    const superAdminsAfter = await listGroupMembers('gws-super-admins@company.com');
    assert.equal(superAdminsAfter.includes('departed-contractor@company.com'), false);

    // 5. Export & cryptographically verify SHA-256 Compliance Evidence Bundle + CSV
    const evidenceRes = await api('/api/governance/evidence?format=json', {
      token: auditorToken
    });
    assert.equal(evidenceRes.status, 200);
    const bundle = evidenceRes.data;
    assert.equal(bundle.schemaVersion, 'gws-jit.evidence/v1');
    assert.equal(bundle.complianceProfile, 'DORA_NIS2');
    assert.equal(bundle.integrity.algorithm, 'SHA-256');
    assert.ok(bundle.summary.convertedToScheduledPamCount >= 2);

    const { integrity, ...payloadWithoutIntegrity } = bundle;
    const recomputedDigest = crypto
      .createHash('sha256')
      .update(JSON.stringify(payloadWithoutIntegrity))
      .digest('hex');
    assert.equal(recomputedDigest, integrity.digest);

    const csvRes = await api('/api/governance/evidence?format=csv', { token: auditorToken });
    assert.equal(csvRes.status, 200);
    assert.ok((csvRes.headers.get('content-type') || '').includes('text/csv'));
    assert.ok(String(csvRes.data).includes('CONVERTED_TO_SCHEDULED_PAM'));
    assert.ok(String(csvRes.data).includes('AUTO_REMEDIATED'));
  });
});
