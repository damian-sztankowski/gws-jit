import {
  getActiveRequests,
  getScheduledRequests,
  claimExpiredRequest,
  rollbackExpiredClaim,
  claimScheduledRequestForActivation,
  rollbackScheduledActivationClaim,
  hasOtherActiveRequestForGrant,
  mutateRequest,
  saveRequest,
  getPamSchedules,
  mutatePamSchedule,
  getOrphanFindings,
  saveOrphanFinding,
  saveAttestationCampaign,
  getConfig,
  saveConfig,
  getSpaces,
  getUsers,
  getUserByEmail,
  generateId,
  addLog
} from './db.js';
import {
  addGroupMember,
  removeGroupMember,
  listGroupMembers,
  getDirectoryUserProfile
} from './google.js';
import {
  classifyOrphanReasons,
  computeNextOccurrenceUtc,
  computeOrphanSeverity,
  normalizeGovernanceConfig
} from './governance.js';
import { sendNotification } from './notifications.js';
import { broadcastEvent, logStructured } from './events.js';
import {
  AttestationCampaign,
  GroupJitPolicy,
  JitRequest,
  OrphanFinding,
  PamSchedule
} from './types.js';

let intervalId: NodeJS.Timeout | null = null;
let isExpirationRunning = false;
let isScheduledGrantRunning = false;
let isAttestationRunning = false;

export interface ScheduledGrantsTickResult {
  materializedCount: number;
  activatedCount: number;
  failedCount: number;
  missedCount: number;
}

export interface PamTickResult extends ScheduledGrantsTickResult {
  revokedCount: number;
  attestationTriggered: boolean;
}

export async function checkExpiredRequests(): Promise<number> {
  if (isExpirationRunning) {
    return 0;
  }

  isExpirationRunning = true;
  let revokedCount = 0;
  try {
    const activeRequests = await getActiveRequests();
    const now = new Date();

    for (const req of activeRequests) {
      if (req.expiresAt && new Date(req.expiresAt) <= now) {
        const revokedAt = new Date().toISOString();
        const claimed = await claimExpiredRequest(req.id, revokedAt);
        if (!claimed) {
          continue;
        }

        logStructured('INFO', 'SCHEDULER', `Revoking expired JIT membership for ${req.requesterEmail}`, {
          requestId: req.id,
          groupEmail: req.groupEmail
        });

        try {
          const stillHasOtherActiveLease = await hasOtherActiveRequestForGrant(
            req.id,
            req.requesterEmail,
            req.groupEmail
          );

          if (!stillHasOtherActiveLease) {
            await removeGroupMember(req.groupEmail, req.requesterEmail);
          } else {
            logStructured(
              'INFO',
              'SCHEDULER',
              `Retaining directory membership for ${req.requesterEmail} in ${req.groupEmail} due to another active lease`,
              { requestId: req.id }
            );
          }

          revokedCount++;
          await addLog(
            'SYSTEM',
            'REVOKE_JIT',
            `Automatically expired PAM lease ${req.id} for ${req.requesterEmail} in group ${req.groupName} (Duration expired)`
          );

          await sendNotification(req.groupEmail, {
            title: 'JIT Access EXPIRED',
            message: `JIT access for ${req.requesterEmail} to group ${req.groupName} has expired and has been automatically revoked.`,
            requestDetails: {
              id: req.id,
              requesterEmail: req.requesterEmail,
              groupEmail: req.groupEmail,
              durationMinutes: req.durationMinutes,
              justification: req.justification,
              ticketId: req.ticketId,
              isBreakGlass: req.isBreakGlass,
              scheduledStartAt: req.scheduledStartAt,
              timeZone: req.timeZone,
              status: 'EXPIRED'
            }
          });

          broadcastEvent(
            'REQUEST_EXPIRED',
            { requestId: req.id, groupEmail: req.groupEmail },
            { spaceId: req.spaceId, requesterEmail: req.requesterEmail }
          );
        } catch (error) {
          logStructured('ERROR', 'SCHEDULER', `Failed to auto-revoke request ${req.id}`, {
            error: (error as Error).message
          });
          await rollbackExpiredClaim(req.id);
          await addLog(
            'SYSTEM',
            'REVOKE_ERROR',
            `Failed to auto-revoke group membership in ${req.groupName} for ${req.requesterEmail}: ${(error as Error).message}`
          );
        }
      }
    }
  } catch (error) {
    logStructured('ERROR', 'SCHEDULER', 'Error in checkExpiredRequests loop', {
      error: (error as Error).message
    });
  } finally {
    isExpirationRunning = false;
  }
  return revokedCount;
}

async function resolvePolicyForGroup(
  groupEmail: string,
  spaceId?: string
): Promise<{ policy?: GroupJitPolicy; spaceName: string }> {
  const config = await getConfig();
  const spaces = await getSpaces();
  const norm = groupEmail.toLowerCase().trim();

  if (spaceId) {
    const space = spaces.find((s) => s.id === spaceId);
    if (space) {
      const policy = (space.groupPolicies || []).find(
        (p) => p.groupEmail.toLowerCase().trim() === norm
      );
      return { policy, spaceName: space.name };
    }
  }

  for (const space of spaces) {
    const policy = (space.groupPolicies || []).find(
      (p) => p.groupEmail.toLowerCase().trim() === norm
    );
    if (policy) {
      return { policy, spaceName: space.name };
    }
  }

  const globalPolicy = (config.groupPolicies || []).find(
    (p) => p.groupEmail.toLowerCase().trim() === norm
  );
  return { policy: globalPolicy, spaceName: 'Global' };
}

/**
 * Materializes due recurring PAM schedules into SCHEDULED grants and activates
 * due SCHEDULED grants after running pre-activation ABAC, policy, and Directory health checks.
 */
export async function processScheduledGrants(): Promise<ScheduledGrantsTickResult> {
  const stats: ScheduledGrantsTickResult = {
    materializedCount: 0,
    activatedCount: 0,
    failedCount: 0,
    missedCount: 0
  };

  if (isScheduledGrantRunning) {
    return stats;
  }

  isScheduledGrantRunning = true;
  try {
    const now = new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    // 1. Materialize due recurring PAM schedules atomically
    const schedules = await getPamSchedules();
    for (const schedule of schedules) {
      if (schedule.status !== 'ACTIVE') continue;

      if (Date.parse(schedule.endsOn) <= nowMs) {
        await mutatePamSchedule(schedule.id, (cur) => {
          if (!cur || cur.status !== 'ACTIVE') return { result: false };
          return {
            next: { ...cur, status: 'EXPIRED', nextRunAt: undefined },
            result: true
          };
        });
        await addLog(
          'SYSTEM',
          'EXPIRE_PAM_SCHEDULE',
          `Recurring PAM schedule '${schedule.name}' (${schedule.id}) reached end date ${schedule.endsOn}`
        );
        continue;
      }

      if (!schedule.nextRunAt || Date.parse(schedule.nextRunAt) > nowMs) {
        continue;
      }

      const tx = await mutatePamSchedule<{
        claimed: boolean;
        windowStartIso?: string;
        grantId?: string;
        updatedSchedule?: PamSchedule;
      }>(schedule.id, (cur) => {
        if (!cur || cur.status !== 'ACTIVE' || !cur.nextRunAt) {
          return { result: { claimed: false } };
        }
        const dueMs = Date.parse(cur.nextRunAt);
        if (!Number.isFinite(dueMs) || dueMs > nowMs) {
          return { result: { claimed: false } };
        }

        const windowStart = new Date(dueMs);
        const nextRunAfter = computeNextOccurrenceUtc(cur, windowStart, false);
        const grantId = generateId('req');
        const nextSchedule: PamSchedule = {
          ...cur,
          lastTriggeredAt: nowIso,
          lastGrantId: grantId,
          occurrenceCount: (cur.occurrenceCount || 0) + 1,
          nextRunAt: nextRunAfter || undefined,
          status: nextRunAfter ? 'ACTIVE' : 'EXPIRED'
        };
        return {
          next: nextSchedule,
          result: {
            claimed: true,
            windowStartIso: windowStart.toISOString(),
            grantId,
            updatedSchedule: nextSchedule
          }
        };
      });

      if (!tx.claimed || !tx.windowStartIso || !tx.grantId) {
        continue;
      }

      const windowStartMs = Date.parse(tx.windowStartIso);
      const windowEndMs = windowStartMs + schedule.durationMinutes * 60000;

      // Skip materialization if the entire maintenance window was already in the past
      if (windowEndMs <= nowMs) {
        stats.missedCount++;
        await addLog(
          'SYSTEM',
          'MISSED_PAM_SCHEDULE_WINDOW',
          `Skipped elapsed recurring window (${tx.windowStartIso}) for schedule '${schedule.name}' (${schedule.id})`
        );
        continue;
      }

      const grant: JitRequest = {
        id: tx.grantId,
        requesterEmail: schedule.requesterEmail,
        groupEmail: schedule.groupEmail,
        groupName: schedule.groupName,
        justification: `[Scheduled: ${schedule.name}] ${schedule.justification}`,
        ticketId: schedule.ticketId,
        grantType: 'RECURRING_INSTANCE',
        scheduleId: schedule.id,
        sourceOrphanFindingId: schedule.sourceOrphanFindingId,
        scheduledStartAt: tx.windowStartIso,
        scheduledEndAt: new Date(windowEndMs).toISOString(),
        timeZone: schedule.timeZone,
        durationMinutes: schedule.durationMinutes,
        requestedAt: nowIso,
        status: 'SCHEDULED',
        approverEmail: schedule.approverEmail || 'SYSTEM (Approved Schedule)',
        approvedAt: schedule.approvedAt || schedule.createdAt,
        approvals: schedule.approvals,
        requiredApprovals: schedule.requiredApprovals,
        spaceId: schedule.spaceId
      };

      await saveRequest(grant);
      stats.materializedCount++;
      await addLog(
        'SYSTEM',
        'MATERIALIZE_SCHEDULED_PAM',
        `Materialized scheduled PAM grant ${grant.id} from recurring schedule '${schedule.name}' (${schedule.id}) for ${schedule.requesterEmail} -> ${schedule.groupEmail}`
      );
      broadcastEvent(
        'SCHEDULE_UPDATED',
        { scheduleId: schedule.id, requestId: grant.id },
        { spaceId: schedule.spaceId, requesterEmail: schedule.requesterEmail }
      );
    }

    // 2. Activate due SCHEDULED grants with pre-activation safety validation
    const scheduledRequests = await getScheduledRequests();
    const openFindings = (await getOrphanFindings()).filter((f) => f.status === 'OPEN');

    for (const req of scheduledRequests) {
      if (!req.scheduledStartAt) continue;
      const startMs = Date.parse(req.scheduledStartAt);
      if (!Number.isFinite(startMs) || startMs > nowMs) {
        continue;
      }

      const endMs = req.scheduledEndAt
        ? Date.parse(req.scheduledEndAt)
        : startMs + req.durationMinutes * 60000;

      if (!Number.isFinite(endMs) || endMs <= nowMs) {
        await mutateRequest(req.id, (cur) => {
          if (!cur || cur.status !== 'SCHEDULED') return { result: false };
          return {
            next: {
              ...cur,
              status: 'EXPIRED',
              failureReason: 'Scheduled window ended before activation could run.'
            },
            result: true
          };
        });
        stats.missedCount++;
        await addLog(
          'SYSTEM',
          'SCHEDULED_GRANT_MISSED',
          `Scheduled PAM grant ${req.id} for ${req.requesterEmail} expired before activation window ran`
        );
        continue;
      }

      // Pre-activation Guard 1: Group policy still exists
      const { policy, spaceName } = await resolvePolicyForGroup(req.groupEmail, req.spaceId);
      let blockReason: string | null = null;
      if (!policy) {
        blockReason = `Group '${req.groupEmail}' is no longer an eligible PAM policy in '${spaceName}'.`;
      }

      // Pre-activation Guard 2: Portal user ABAC re-verification (if user is registered in portal)
      if (!blockReason && policy && policy.requiredAttributes && policy.requiredAttributes.length > 0) {
        const portalUser = await getUserByEmail(req.requesterEmail);
        if (portalUser) {
          const userAttrs = portalUser.attributes || [];
          const missing = policy.requiredAttributes.filter((a) => !userAttrs.includes(a));
          if (missing.length > 0) {
            blockReason = `Requester no longer satisfies required ABAC tags: ${missing.join(', ')}.`;
          }
        } else if (!req.sourceOrphanFindingId) {
          blockReason = `Requester '${req.requesterEmail}' is no longer registered in the PAM portal.`;
        }
      }

      // Pre-activation Guard 3: Workspace Directory suspended/archived check
      if (!blockReason) {
        const { profile } = await getDirectoryUserProfile(req.requesterEmail, req.groupEmail);
        if (profile && (!profile.existsInDirectory || profile.suspended || profile.archived)) {
          blockReason = `Requester Workspace account '${req.requesterEmail}' is suspended, archived, or absent in Google Directory.`;
        }
      }

      // Pre-activation Guard 4: Unresolved CRITICAL suspended-account orphan finding
      if (!blockReason) {
        const suspendedOrphan = openFindings.find(
          (f) =>
            f.memberEmail.toLowerCase() === req.requesterEmail.toLowerCase() &&
            f.reasons.includes('SUSPENDED_ACCOUNT')
        );
        if (suspendedOrphan) {
          blockReason = `Activation blocked by unresolved CRITICAL orphan finding ${suspendedOrphan.id} (SUSPENDED_ACCOUNT).`;
        }
      }

      if (blockReason) {
        await mutateRequest(req.id, (cur) => {
          if (!cur || cur.status !== 'SCHEDULED') return { result: false };
          return {
            next: { ...cur, status: 'FAILED', failureReason: blockReason! },
            result: true
          };
        });
        stats.failedCount++;
        await addLog(
          'SYSTEM',
          'SCHEDULED_GRANT_BLOCKED',
          `Blocked scheduled PAM grant ${req.id} for ${req.requesterEmail} -> ${req.groupEmail}: ${blockReason}`
        );
        await sendNotification(req.groupEmail, {
          title: '🛑 Scheduled PAM Grant BLOCKED',
          message: `Pre-activation security guard blocked scheduled access for ${req.requesterEmail} to ${req.groupName}: ${blockReason}`,
          requestDetails: {
            id: req.id,
            requesterEmail: req.requesterEmail,
            groupEmail: req.groupEmail,
            durationMinutes: req.durationMinutes,
            justification: req.justification,
            ticketId: req.ticketId,
            scheduledStartAt: req.scheduledStartAt,
            timeZone: req.timeZone,
            status: 'FAILED'
          }
        });
        broadcastEvent(
          'REQUEST_UPDATED',
          { requestId: req.id, status: 'FAILED' },
          { spaceId: req.spaceId, requesterEmail: req.requesterEmail }
        );
        continue;
      }

      const expiresAtIso = new Date(endMs).toISOString();
      const claimed = await claimScheduledRequestForActivation(req.id, nowIso, expiresAtIso);
      if (!claimed) continue;

      try {
        await addGroupMember(req.groupEmail, req.requesterEmail);
        stats.activatedCount++;

        await addLog(
          'SYSTEM',
          'ACTIVATE_SCHEDULED_PAM',
          `Activated scheduled PAM grant ${req.id} for ${req.requesterEmail} in ${req.groupName} (Window ends: ${expiresAtIso})`
        );

        await sendNotification(req.groupEmail, {
          title: '⏱️ Scheduled PAM Grant ACTIVATED',
          message: `Scheduled privileged access for ${req.requesterEmail} to ${req.groupName} is now active until ${expiresAtIso}.`,
          requestDetails: {
            id: req.id,
            requesterEmail: req.requesterEmail,
            groupEmail: req.groupEmail,
            durationMinutes: req.durationMinutes,
            justification: req.justification,
            ticketId: req.ticketId,
            scheduledStartAt: req.scheduledStartAt,
            timeZone: req.timeZone,
            status: 'ACTIVE'
          }
        });

        broadcastEvent(
          'REQUEST_UPDATED',
          { requestId: req.id, status: 'ACTIVE' },
          { spaceId: req.spaceId, requesterEmail: req.requesterEmail }
        );
      } catch (err) {
        logStructured('ERROR', 'SCHEDULER', `Failed to activate scheduled PAM grant ${req.id}`, {
          error: (err as Error).message
        });
        await rollbackScheduledActivationClaim(req.id);
        await addLog(
          'SYSTEM',
          'ACTIVATE_ERROR',
          `Failed to activate scheduled PAM grant ${req.id} for ${req.requesterEmail}: ${(err as Error).message}`
        );
      }
    }
  } catch (error) {
    logStructured('ERROR', 'SCHEDULER', 'Error in processScheduledGrants loop', {
      error: (error as Error).message
    });
  } finally {
    isScheduledGrantRunning = false;
  }

  return stats;
}

export interface OrphanSweepOptions {
  triggeredBy: string;
  triggerType: 'SCHEDULED' | 'MANUAL' | 'POLICY_CERTIFY';
  spaceId?: string;
  groupEmail?: string;
}

export interface OrphanSweepResult {
  campaign: AttestationCampaign;
  findings: OrphanFinding[];
  orphanedMembersByGroup: Record<string, string[]>;
}

/**
 * Runs a unified Orphaned Account Attestation sweep across Global + Tenant Space policies:
 * - Expires elapsed time-bound waivers
 * - Reconciles live Google Workspace group memberships against active PAM grants & waivers
 * - Enriches members with read-only Directory user status (suspended, archived, stale login)
 * - Auto-resolves findings when members are no longer present in Google Workspace
 * - Optionally auto-remediates suspended accounts and SLA-overdue orphans per compliance policy
 */
export async function runOrphanAttestationSweep(
  options: OrphanSweepOptions
): Promise<OrphanSweepResult> {
  if (isAttestationRunning) {
    throw new Error('An orphan attestation sweep is already in progress. Retry shortly.');
  }

  isAttestationRunning = true;
  const startedAt = new Date().toISOString();
  const campaignId = generateId('camp');

  try {
    const config = await getConfig();
    const spaces = await getSpaces();
    const governance = normalizeGovernanceConfig(config.governance);
    const activeRequests = await getActiveRequests();
    const portalUsers = await getUsers();
    const existingFindings = await getOrphanFindings();

    const portalUserEmails = new Set(portalUsers.map((u) => u.email.toLowerCase().trim()));
    const now = new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    interface ScanTarget {
      spaceId?: string;
      spaceName: string;
      adminEmail?: string;
      policy: GroupJitPolicy;
    }

    const targets: ScanTarget[] = [];
    const filterGroup = options.groupEmail?.toLowerCase().trim();

    if (!options.spaceId || options.spaceId === 'global') {
      for (const policy of config.groupPolicies || []) {
        if (!filterGroup || policy.groupEmail.toLowerCase().trim() === filterGroup) {
          targets.push({
            spaceId: undefined,
            spaceName: 'Global',
            adminEmail: config.adminEmail,
            policy
          });
        }
      }
    }

    for (const space of spaces) {
      if (options.spaceId && options.spaceId !== space.id) continue;
      for (const policy of space.groupPolicies || []) {
        if (!filterGroup || policy.groupEmail.toLowerCase().trim() === filterGroup) {
          targets.push({
            spaceId: space.id,
            spaceName: space.name,
            adminEmail: space.adminEmail || config.adminEmail,
            policy
          });
        }
      }
    }

    let groupsScanned = 0;
    let membersInspected = 0;
    let directoryUserLookupActive = false;
    let findingsOpened = 0;
    let findingsUpdated = 0;
    let autoRemediatedCount = 0;
    let waiversExpiredCount = 0;
    const errors: string[] = [];
    const orphanedMembersByGroup: Record<string, string[]> = {};
    const touchedFindings: OrphanFinding[] = [];

    // 1. Expire elapsed waivers in scope first
    const targetGroupKeys = new Set(targets.map((t) => t.policy.groupEmail.toLowerCase().trim()));
    for (const f of existingFindings) {
      if (f.status !== 'WAIVED') continue;
      if (!targetGroupKeys.has(f.groupEmail.toLowerCase().trim())) continue;
      if (f.waivedUntil && Date.parse(f.waivedUntil) <= nowMs) {
        const nextReasons = Array.from(new Set([...f.reasons, 'WAIVER_EXPIRED'])) as OrphanFinding['reasons'];
        const reopened: OrphanFinding = {
          ...f,
          campaignId,
          status: 'OPEN',
          reasons: nextReasons,
          severity: computeOrphanSeverity(nextReasons),
          lastSeenAt: nowIso,
          slaDueAt: new Date(nowMs + governance.remediationGraceHours * 3600000).toISOString(),
          resolvedAt: undefined,
          resolvedBy: undefined,
          resolutionNote: `Previous waiver expired on ${f.waivedUntil}. Re-attestation required.`
        };
        await saveOrphanFinding(reopened);
        waiversExpiredCount++;
        await addLog(
          'SYSTEM',
          'ORPHAN_WAIVER_EXPIRED',
          `Attestation waiver ${f.id} for ${f.memberEmail} in ${f.groupEmail} expired and was re-opened`
        );
      }
    }

    // Refresh findings after waiver expiry updates
    const currentFindings = await getOrphanFindings();

    // 2. Scan each target group policy
    for (const target of targets) {
      const groupEmail = target.policy.groupEmail;
      const groupKey = groupEmail.toLowerCase().trim();
      const groupName = groupEmail;
      orphanedMembersByGroup[groupKey] = [];

      let members: string[];
      try {
        members = await listGroupMembers(groupEmail);
        groupsScanned++;
      } catch (err) {
        errors.push(`${groupEmail}: ${(err as Error).message}`);
        continue;
      }

      const protectedSet = new Set<string>(
        [
          'superadmin@company.com',
          config.adminEmail || '',
          target.adminEmail || '',
          ...governance.protectedPrincipals
        ]
          .map((e) => e.toLowerCase().trim())
          .filter(Boolean)
      );

      const activeLeaseMembers = new Set(
        activeRequests
          .filter((r) => r.groupEmail.toLowerCase().trim() === groupKey)
          .map((r) => r.requesterEmail.toLowerCase().trim())
      );

      const presentMembers = new Set(members.map((m) => m.toLowerCase().trim()));

      // Auto-close OPEN findings for members no longer present in the group
      for (const existing of currentFindings) {
        if (
          existing.status === 'OPEN' &&
          existing.groupEmail.toLowerCase().trim() === groupKey &&
          !presentMembers.has(existing.memberEmail.toLowerCase().trim())
        ) {
          const closed: OrphanFinding = {
            ...existing,
            status: 'REMEDIATED',
            resolvedAt: nowIso,
            resolvedBy: 'SYSTEM (Directory Sync)',
            resolutionNote: 'Account is no longer a member of the Google Workspace group.'
          };
          await saveOrphanFinding(closed);
        }
      }

      for (const rawMember of presentMembers) {
        if (protectedSet.has(rawMember)) continue;
        membersInspected++;

        const hasActiveGrant = activeLeaseMembers.has(rawMember);
        const { profile, scopeAvailable } = await getDirectoryUserProfile(rawMember, groupEmail);
        if (scopeAvailable) {
          directoryUserLookupActive = true;
        }

        const isSuspendedOrArchived = Boolean(
          profile && (!profile.existsInDirectory || profile.suspended || profile.archived)
        );

        // Legitimate active PAM lease holder with healthy directory account -> skip
        if (hasActiveGrant && !isSuspendedOrArchived) {
          continue;
        }

        // Active unexpired waiver on healthy account -> skip
        const activeWaiver = currentFindings.find(
          (f) =>
            f.status === 'WAIVED' &&
            f.groupEmail.toLowerCase().trim() === groupKey &&
            f.memberEmail.toLowerCase().trim() === rawMember &&
            (!f.waivedUntil || Date.parse(f.waivedUntil) > nowMs)
        );
        if (activeWaiver && !isSuspendedOrArchived) {
          continue;
        }

        const existingOpen = currentFindings.find(
          (f) =>
            f.status === 'OPEN' &&
            f.groupEmail.toLowerCase().trim() === groupKey &&
            f.memberEmail.toLowerCase().trim() === rawMember
        );

        const expiredWaiverFlag = Boolean(existingOpen?.reasons.includes('WAIVER_EXPIRED'));
        const reasons = classifyOrphanReasons({
          hasActiveGrant,
          isPortalRegistered: portalUserEmails.has(rawMember),
          directorySnapshot: profile,
          staleAccountDays: governance.staleAccountDays,
          expiredWaiver: expiredWaiverFlag
        });

        if (reasons.length === 0) continue;

        const severity = computeOrphanSeverity(reasons, target.policy);
        orphanedMembersByGroup[groupKey].push(rawMember);

        let finding: OrphanFinding;
        if (existingOpen) {
          finding = {
            ...existingOpen,
            campaignId,
            reasons,
            severity,
            directorySnapshot: profile || existingOpen.directorySnapshot,
            lastSeenAt: nowIso
          };
          findingsUpdated++;
        } else {
          finding = {
            id: generateId('orph'),
            campaignId,
            spaceId: target.spaceId,
            spaceName: target.spaceName,
            groupEmail,
            groupName,
            memberEmail: rawMember,
            reasons,
            severity,
            status: 'OPEN',
            directorySnapshot: profile || undefined,
            detectedAt: nowIso,
            lastSeenAt: nowIso,
            slaDueAt: new Date(nowMs + governance.remediationGraceHours * 3600000).toISOString()
          };
          findingsOpened++;
        }

        // Policy-driven Auto-Remediation
        const shouldAutoRemediateSuspended =
          governance.autoRemediateSuspended && reasons.includes('SUSPENDED_ACCOUNT');
        const shouldAutoRemediateOverdue =
          governance.autoRemediateOverdueOrphans && Date.parse(finding.slaDueAt) <= nowMs;

        if (shouldAutoRemediateSuspended || shouldAutoRemediateOverdue) {
          try {
            await removeGroupMember(groupEmail, rawMember);
            const autoReason = shouldAutoRemediateSuspended
              ? 'Auto-remediated suspended/archived account per compliance policy.'
              : `Auto-remediated after ${governance.remediationGraceHours}h attestation SLA grace window expired.`;

            finding = {
              ...finding,
              status: 'AUTO_REMEDIATED',
              resolvedAt: nowIso,
              resolvedBy: 'SYSTEM (Auto-Remediation)',
              resolutionNote: autoReason
            };
            autoRemediatedCount++;

            // Remove from currently orphaned list since it has been remediated
            orphanedMembersByGroup[groupKey] = orphanedMembersByGroup[groupKey].filter(
              (m) => m !== rawMember
            );

            await addLog(
              'SYSTEM',
              'AUTO_REMEDIATE_ORPHAN',
              `Auto-removed orphaned member ${rawMember} from ${groupEmail} (${reasons.join(', ')})`
            );
            await sendNotification(groupEmail, {
              title: '🛡️ [AUTO-REMEDIATED] Orphaned Account Removed',
              message: `Automated governance policy removed ${rawMember} from ${groupEmail} (${target.spaceName}). Reason: ${autoReason}`
            });
          } catch (err) {
            errors.push(`Auto-remediate ${rawMember} in ${groupEmail}: ${(err as Error).message}`);
          }
        }

        await saveOrphanFinding(finding);
        touchedFindings.push(finding);
      }

      if (orphanedMembersByGroup[groupKey].length > 0 && options.triggerType !== 'POLICY_CERTIFY') {
        await sendNotification(groupEmail, {
          title: '⚠️ [ATTESTATION SWEEP] Orphaned Accounts Detected',
          message: `Attestation campaign ${campaignId} found ${orphanedMembersByGroup[groupKey].length} unattested member(s) in ${groupEmail} (${target.spaceName}): ${orphanedMembersByGroup[groupKey].join(', ')}.`
        });
        await addLog(
          'SYSTEM',
          'ORPHANED_ACCESS_DETECTED',
          `Attestation sweep ${campaignId} flagged orphaned accounts in ${groupEmail}: ${orphanedMembersByGroup[groupKey].join(', ')}`
        );
      }
    }

    const completedAt = new Date().toISOString();
    const campaign: AttestationCampaign = {
      id: campaignId,
      triggeredBy: options.triggeredBy,
      triggerType: options.triggerType,
      spaceId: options.spaceId,
      startedAt,
      completedAt,
      groupsScanned,
      membersInspected,
      directoryUserLookupActive,
      findingsOpened,
      findingsUpdated,
      autoRemediatedCount,
      waiversExpiredCount,
      status: errors.length > 0 ? 'PARTIAL_ERROR' : 'COMPLETED',
      ...(errors.length > 0 ? { errors } : {})
    };

    await saveAttestationCampaign(campaign);

    // Record lastSweepAt on full sweeps so scheduled ticks respect sweepIntervalHours
    if (!options.groupEmail && !options.spaceId) {
      const freshConfig = await getConfig();
      await saveConfig({
        ...freshConfig,
        governance: {
          ...normalizeGovernanceConfig(freshConfig.governance),
          lastSweepAt: completedAt
        }
      });
    }

    await addLog(
      options.triggeredBy,
      'ATTESTATION_SWEEP_COMPLETED',
      `Orphan attestation sweep ${campaignId} (${options.triggerType}) scanned ${groupsScanned} group(s): ${findingsOpened} new, ${findingsUpdated} updated, ${autoRemediatedCount} auto-remediated, ${waiversExpiredCount} expired waiver(s)`
    );

    broadcastEvent(
      'ATTESTATION_COMPLETED',
      {
        campaignId,
        findingsOpened,
        autoRemediatedCount
      },
      { adminOnly: true }
    );

    return {
      campaign,
      findings: touchedFindings,
      orphanedMembersByGroup
    };
  } finally {
    isAttestationRunning = false;
  }
}

export async function runPamTick(includeAutoAttestationSweep = false): Promise<PamTickResult> {
  const scheduled = await processScheduledGrants();
  const revokedCount = await checkExpiredRequests();
  let attestationTriggered = false;

  if (includeAutoAttestationSweep && !isAttestationRunning) {
    try {
      const config = await getConfig();
      const gov = normalizeGovernanceConfig(config.governance);
      const lastSweepMs = gov.lastSweepAt ? Date.parse(gov.lastSweepAt) : 0;
      const intervalMs = gov.sweepIntervalHours * 3600 * 1000;
      if (!lastSweepMs || Date.now() - lastSweepMs >= intervalMs) {
        await runOrphanAttestationSweep({
          triggeredBy: 'SYSTEM (Scheduled Sweep)',
          triggerType: 'SCHEDULED'
        });
        attestationTriggered = true;
      }
    } catch (err) {
      logStructured('ERROR', 'SCHEDULER', 'Periodic orphan attestation sweep failed', {
        error: (err as Error).message
      });
    }
  }

  return {
    ...scheduled,
    revokedCount,
    attestationTriggered
  };
}

export function startScheduler(intervalMs: number = 30000) {
  if (intervalId) return;

  logStructured(
    'INFO',
    'SCHEDULER',
    `Starting PAM grant & expiration scheduler (interval: ${intervalMs / 1000}s)`
  );
  void runPamTick(false);
  intervalId = setInterval(() => {
    void runPamTick(true);
  }, intervalMs);
}

export function stopScheduler() {
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
    logStructured('INFO', 'SCHEDULER', 'Stopped PAM grant & expiration scheduler');
  }
}
