import type express from 'express';
import { z } from 'zod';
import {
  addLog,
  generateId,
  getAllLogs,
  getAttestationCampaigns,
  getConfig,
  getOrphanFindingById,
  getOrphanFindings,
  getPamScheduleById,
  getPamSchedules,
  getRequests,
  getSpaces,
  mutateOrphanFinding,
  mutatePamSchedule,
  saveConfig,
  savePamSchedule,
  saveRequest,
  saveSpace
} from './db.js';
import {
  buildComplianceEvidenceBundle,
  buildGovernancePack,
  COMPLIANCE_PRESETS,
  computeNextOccurrenceUtc,
  diffGovernancePack,
  GovernancePackSchema,
  isValidIanaTimeZone,
  normalizeGovernanceConfig,
  parseUtcTimeHm
} from './governance.js';
import { removeGroupMember } from './google.js';
import { runOrphanAttestationSweep, runPamTick } from './scheduler.js';
import { sendNotification } from './notifications.js';
import { broadcastEvent } from './events.js';
import {
  GroupJitPolicy,
  JitApprovalEntry,
  JitRequest,
  OrphanFinding,
  PamSchedule,
  User,
  UserRole
} from './types.js';

export interface PamRoutesDeps {
  requireAuth: express.RequestHandler;
  requireRole: (roles: UserRole[]) => express.RequestHandler;
  apiLimiter: express.RequestHandler;
  verifyCronSecret: (req: express.Request) => boolean;
  sanitizeCsvField: (value: string) => string;
  resolveSpaceSettings: (groupEmail: string) => Promise<{
    spaceId?: string;
    spaceName: string;
    autoApproval: boolean;
    groupPolicies: GroupJitPolicy[];
    isSpace: boolean;
  }>;
  sendInternalError: (
    res: express.Response,
    component: string,
    actionDesc: string,
    error: unknown
  ) => express.Response;
}

const CreatePamScheduleSchema = z.object({
  name: z.string().trim().min(2, 'Schedule name must be at least 2 characters.').max(120),
  groupEmail: z.string().trim().email('Valid group email is required.'),
  groupName: z.string().trim().min(1, 'Group name is required.').max(200),
  justification: z.string().trim().min(3, 'Justification must be at least 3 characters.').max(2000),
  ticketId: z
    .string()
    .trim()
    .max(64)
    .regex(/^[A-Za-z0-9_#\-/:.\s]*$/, 'Ticket ID contains invalid characters.')
    .optional(),
  frequency: z.enum(['DAILY', 'WEEKLY', 'MONTHLY']),
  daysOfWeek: z.array(z.coerce.number().int().min(0).max(6)).max(7).optional(),
  dayOfMonth: z.coerce.number().int().min(1).max(28).optional(),
  startTimeUtc: z
    .string()
    .trim()
    .regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'startTimeUtc must be in HH:MM 24-hour UTC format.'),
  timeZone: z.string().trim().min(1).max(80).default('UTC'),
  durationMinutes: z.coerce.number().int().min(5).max(240),
  startsOn: z.string().trim().min(10, 'startsOn ISO timestamp is required.'),
  endsOn: z.string().trim().min(10, 'endsOn ISO timestamp is required.'),
  spaceId: z.string().trim().optional()
});

const ReviewNoteSchema = z.object({
  reviewNote: z.string().trim().max(500).optional()
});

const SweepRequestSchema = z.object({
  spaceId: z.string().trim().optional(),
  groupEmail: z.string().trim().email().optional()
});

const RemediateFindingSchema = z.object({
  note: z.string().trim().max(500).optional(),
  ticketId: z
    .string()
    .trim()
    .max(64)
    .regex(/^[A-Za-z0-9_#\-/:.\s]*$/, 'Ticket ID contains invalid characters.')
    .optional()
});

const WaiveFindingSchema = z.object({
  waivedUntil: z.string().trim().min(10, 'Waiver expiration timestamp is required.'),
  justification: z.string().trim().min(5, 'Attestation justification must be at least 5 characters.').max(1000),
  ticketId: z
    .string()
    .trim()
    .max(64)
    .regex(/^[A-Za-z0-9_#\-/:.\s]*$/, 'Ticket ID contains invalid characters.')
    .optional()
});

const ConvertOrphanToPamSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('ONE_TIME'),
    scheduledStartAt: z.string().trim().min(10, 'scheduledStartAt ISO timestamp is required.'),
    durationMinutes: z.coerce.number().int().min(5).max(240),
    timeZone: z.string().trim().min(1).max(80).default('UTC'),
    justification: z.string().trim().min(5, 'Justification must be at least 5 characters.').max(1000),
    ticketId: z
      .string()
      .trim()
      .max(64)
      .regex(/^[A-Za-z0-9_#\-/:.\s]*$/, 'Ticket ID contains invalid characters.')
      .optional()
  }),
  z.object({
    mode: z.literal('RECURRING'),
    name: z.string().trim().min(2).max(120),
    frequency: z.enum(['DAILY', 'WEEKLY', 'MONTHLY']),
    daysOfWeek: z.array(z.coerce.number().int().min(0).max(6)).max(7).optional(),
    dayOfMonth: z.coerce.number().int().min(1).max(28).optional(),
    startTimeUtc: z
      .string()
      .trim()
      .regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'startTimeUtc must be HH:MM UTC.'),
    timeZone: z.string().trim().min(1).max(80).default('UTC'),
    durationMinutes: z.coerce.number().int().min(5).max(240),
    startsOn: z.string().trim().min(10),
    endsOn: z.string().trim().min(10),
    justification: z.string().trim().min(5).max(1000),
    ticketId: z
      .string()
      .trim()
      .max(64)
      .regex(/^[A-Za-z0-9_#\-/:.\s]*$/, 'Ticket ID contains invalid characters.')
      .optional()
  })
]);

const ApplyGovernancePackSchema = z.object({
  pack: GovernancePackSchema,
  dryRun: z.boolean().optional()
});

export function registerPamGovernanceRoutes(app: express.Express, deps: PamRoutesDeps): void {
  const {
    requireAuth,
    requireRole,
    apiLimiter,
    verifyCronSecret,
    sanitizeCsvField,
    resolveSpaceSettings,
    sendInternalError
  } = deps;

  // =========================================================
  // 1. Recurring PAM Grant Schedules
  // =========================================================
  app.get('/api/schedules', requireAuth, async (req, res) => {
    try {
      const schedules = await getPamSchedules();
      const user = (req as any).user as User;

      if (user.role === 'ADMIN' || user.role === 'AUDITOR') {
        return res.json(schedules);
      }

      const userEmail = user.email.toLowerCase();
      if (user.role === 'REQUESTER') {
        return res.json(schedules.filter((s) => s.requesterEmail.toLowerCase() === userEmail));
      }

      const assigned = user.assignedSpaces || [];
      return res.json(
        schedules.filter((s) => {
          const isOwner = s.requesterEmail.toLowerCase() === userEmail;
          const sSpace = s.spaceId || 'global';
          return isOwner || assigned.includes(sSpace);
        })
      );
    } catch (error) {
      return sendInternalError(res, 'SCHEDULES', 'Failed to list PAM schedules', error);
    }
  });

  app.post(
    '/api/schedules',
    apiLimiter,
    requireAuth,
    requireRole(['REQUESTER', 'APPROVER', 'ADMIN']),
    async (req, res) => {
      try {
        const parsed = CreatePamScheduleSchema.safeParse(req.body);
        if (!parsed.success) {
          return res
            .status(400)
            .json({ error: parsed.error.issues[0]?.message || 'Invalid schedule payload.' });
        }

        const data = parsed.data;
        if (!isValidIanaTimeZone(data.timeZone)) {
          return res.status(400).json({ error: `Invalid IANA time zone '${data.timeZone}'.` });
        }
        if (!parseUtcTimeHm(data.startTimeUtc)) {
          return res.status(400).json({ error: 'startTimeUtc must be formatted as HH:MM.' });
        }
        if (data.frequency === 'WEEKLY' && (!data.daysOfWeek || data.daysOfWeek.length === 0)) {
          return res
            .status(400)
            .json({ error: 'At least one weekday (daysOfWeek) is required for WEEKLY schedules.' });
        }

        const startsOnMs = Date.parse(data.startsOn);
        const endsOnMs = Date.parse(data.endsOn);
        if (!Number.isFinite(startsOnMs) || !Number.isFinite(endsOnMs) || endsOnMs <= startsOnMs) {
          return res
            .status(400)
            .json({ error: 'Schedule endsOn timestamp must be strictly after startsOn.' });
        }

        const config = await getConfig();
        const governance = normalizeGovernanceConfig(config.governance);
        const maxSpanMs = governance.maxRecurringSpanDays * 24 * 3600 * 1000;
        if (endsOnMs - startsOnMs > maxSpanMs) {
          return res.status(400).json({
            error: `Recurring schedule span cannot exceed compliance policy maximum of ${governance.maxRecurringSpanDays} days.`
          });
        }
        if (endsOnMs <= Date.now()) {
          return res.status(400).json({ error: 'Schedule endsOn must be in the future.' });
        }

        const user = (req as any).user as User;
        const resolved = await resolveSpaceSettings(data.groupEmail);
        const targetSpace = resolved.spaceId || 'global';

        if (data.spaceId && data.spaceId !== targetSpace) {
          return res.status(400).json({
            error: `Space mismatch: group '${data.groupEmail}' belongs to space '${resolved.spaceName}'.`
          });
        }

        if (user.role !== 'ADMIN' && !(user.assignedSpaces || []).includes(targetSpace)) {
          return res.status(403).json({
            error: `Access Denied. You are not authorized to schedule PAM access in space '${resolved.spaceName}'.`
          });
        }

        const policy = resolved.groupPolicies.find(
          (p) => p.groupEmail.toLowerCase() === data.groupEmail.toLowerCase()
        );
        if (!policy) {
          return res.status(403).json({
            error: `Access Denied. Group '${data.groupEmail}' is not an eligible PAM group in '${resolved.spaceName}'.`
          });
        }

        if (policy.requiredAttributes && policy.requiredAttributes.length > 0) {
          const userAttrs = user.attributes || [];
          const missing = policy.requiredAttributes.filter((a) => !userAttrs.includes(a));
          if (missing.length > 0) {
            return res.status(403).json({
              error: `Access Denied. Group requires ABAC authorization tags: ${missing.join(', ')}`
            });
          }
        }

        const maxAllowedDuration = policy.maxDurationMinutes || 240;
        if (data.durationMinutes > maxAllowedDuration) {
          return res.status(400).json({
            error: `Window duration (${data.durationMinutes}m) exceeds policy maximum of ${maxAllowedDuration}m.`
          });
        }

        const nextRunAt = computeNextOccurrenceUtc(
          {
            frequency: data.frequency,
            daysOfWeek: data.daysOfWeek,
            dayOfMonth: data.dayOfMonth,
            startTimeUtc: data.startTimeUtc,
            startsOn: new Date(startsOnMs).toISOString(),
            endsOn: new Date(endsOnMs).toISOString()
          },
          new Date(),
          true
        );
        if (!nextRunAt) {
          return res.status(400).json({
            error: 'No future scheduled occurrence falls within the configured startsOn..endsOn window.'
          });
        }

        const nowIso = new Date().toISOString();
        const requiredApprovals =
          policy.requiredApprovals && policy.requiredApprovals >= 2 ? 2 : 1;
        const isAutoApproved = resolved.autoApproval || Boolean(policy.autoApproval);
        const cleanTicket = data.ticketId?.trim() || undefined;

        const schedule: PamSchedule = {
          id: generateId('sched'),
          name: data.name,
          requesterEmail: user.email,
          groupEmail: data.groupEmail.toLowerCase(),
          groupName: data.groupName,
          spaceId: resolved.spaceId,
          justification: data.justification,
          ticketId: cleanTicket,
          frequency: data.frequency,
          daysOfWeek: data.frequency === 'WEEKLY' ? Array.from(new Set(data.daysOfWeek || [])).sort() : undefined,
          dayOfMonth: data.frequency === 'MONTHLY' ? data.dayOfMonth || 1 : undefined,
          startTimeUtc: data.startTimeUtc,
          timeZone: data.timeZone,
          durationMinutes: data.durationMinutes,
          startsOn: new Date(startsOnMs).toISOString(),
          endsOn: new Date(endsOnMs).toISOString(),
          status: isAutoApproved ? 'ACTIVE' : 'PENDING_APPROVAL',
          createdAt: nowIso,
          createdBy: user.email,
          approvals: [],
          requiredApprovals,
          ...(isAutoApproved
            ? {
                approverEmail: 'SYSTEM (Auto-Approved)',
                approvedAt: nowIso,
                nextRunAt
              }
            : { nextRunAt }),
          occurrenceCount: 0
        };

        await savePamSchedule(schedule);
        await addLog(
          user.email,
          'CREATE_PAM_SCHEDULE',
          `Created ${data.frequency} recurring PAM schedule '${schedule.name}' (${schedule.id}) for ${schedule.groupEmail} (${schedule.durationMinutes}m @ ${schedule.startTimeUtc} UTC, status: ${schedule.status})`
        );

        await sendNotification(schedule.groupEmail, {
          title: isAutoApproved
            ? '📅 Recurring PAM Schedule ACTIVE'
            : '📅 Recurring PAM Schedule PENDING APPROVAL',
          message: `${user.email} created ${data.frequency} PAM schedule '${schedule.name}' for ${schedule.groupName} (${schedule.durationMinutes}m at ${schedule.startTimeUtc} UTC, next run: ${nextRunAt}).`,
          requestDetails: {
            id: schedule.id,
            requesterEmail: schedule.requesterEmail,
            groupEmail: schedule.groupEmail,
            durationMinutes: schedule.durationMinutes,
            justification: schedule.justification,
            ticketId: schedule.ticketId,
            scheduledStartAt: nextRunAt,
            timeZone: schedule.timeZone,
            status: schedule.status
          }
        });

        broadcastEvent(
          'SCHEDULE_UPDATED',
          { scheduleId: schedule.id },
          { spaceId: schedule.spaceId, requesterEmail: schedule.requesterEmail }
        );
        return res.status(201).json({ success: true, schedule });
      } catch (error) {
        return sendInternalError(res, 'SCHEDULES', 'Failed to create PAM schedule', error);
      }
    }
  );

  app.post(
    '/api/schedules/:id/approve',
    apiLimiter,
    requireAuth,
    requireRole(['APPROVER', 'ADMIN']),
    async (req, res) => {
      try {
        const { id } = req.params;
        const parsed = ReviewNoteSchema.safeParse(req.body || {});
        if (!parsed.success) {
          return res.status(400).json({ error: 'Invalid review note.' });
        }
        const cleanNote = parsed.data.reviewNote?.trim() || undefined;
        const approver = (req as any).user as User;
        const nowIso = new Date().toISOString();

        type TxRes =
          | { outcome: 'ERROR'; statusCode: number; error: string }
          | { outcome: 'PARTIAL'; schedule: PamSchedule; approvedCount: number; requiredCount: number }
          | { outcome: 'ACTIVE'; schedule: PamSchedule };

        const tx = await mutatePamSchedule<TxRes>(id, (cur) => {
          if (!cur) {
            return { result: { outcome: 'ERROR', statusCode: 404, error: 'Schedule not found.' } };
          }
          if (cur.status !== 'PENDING_APPROVAL') {
            return {
              result: {
                outcome: 'ERROR',
                statusCode: 400,
                error: `Cannot approve schedule in ${cur.status} status.`
              }
            };
          }
          if (cur.requesterEmail.toLowerCase() === approver.email.toLowerCase()) {
            return {
              result: {
                outcome: 'ERROR',
                statusCode: 400,
                error: 'Self-approval is not allowed for recurring PAM schedules.'
              }
            };
          }
          const targetSpace = cur.spaceId || 'global';
          if (approver.role !== 'ADMIN' && !(approver.assignedSpaces || []).includes(targetSpace)) {
            return {
              result: {
                outcome: 'ERROR',
                statusCode: 403,
                error: `Forbidden. Not authorized for space '${targetSpace}'.`
              }
            };
          }

          const existingApprovals = cur.approvals || [];
          if (
            existingApprovals.some(
              (a) => a.approverEmail.toLowerCase() === approver.email.toLowerCase()
            )
          ) {
            return {
              result: {
                outcome: 'ERROR',
                statusCode: 400,
                error: 'You have already approved this schedule.'
              }
            };
          }

          const updatedApprovals: JitApprovalEntry[] = [
            ...existingApprovals,
            { approverEmail: approver.email, approvedAt: nowIso, ...(cleanNote ? { note: cleanNote } : {}) }
          ];
          const requiredCount = cur.requiredApprovals && cur.requiredApprovals >= 2 ? 2 : 1;

          if (updatedApprovals.length < requiredCount) {
            const partial: PamSchedule = {
              ...cur,
              approvals: updatedApprovals,
              reviewNote: cleanNote || cur.reviewNote
            };
            return {
              next: partial,
              result: {
                outcome: 'PARTIAL',
                schedule: partial,
                approvedCount: updatedApprovals.length,
                requiredCount
              }
            };
          }

          const nextRunAt = computeNextOccurrenceUtc(cur, new Date(), true);
          if (!nextRunAt) {
            return {
              result: {
                outcome: 'ERROR',
                statusCode: 400,
                error: 'Schedule window has no remaining future occurrences.'
              }
            };
          }

          const activated: PamSchedule = {
            ...cur,
            status: 'ACTIVE',
            approvals: updatedApprovals,
            approverEmail: updatedApprovals.map((a) => a.approverEmail).join(', '),
            approvedAt: nowIso,
            reviewNote: cleanNote || cur.reviewNote,
            nextRunAt
          };
          return { next: activated, result: { outcome: 'ACTIVE', schedule: activated } };
        });

        if (tx.outcome === 'ERROR') {
          return res.status(tx.statusCode).json({ error: tx.error });
        }

        if (tx.outcome === 'PARTIAL') {
          await addLog(
            approver.email,
            'APPROVE_PAM_SCHEDULE',
            `Recorded peer approval (${tx.approvedCount}/${tx.requiredCount}) on recurring schedule ${tx.schedule.id}`
          );
          broadcastEvent(
            'SCHEDULE_UPDATED',
            { scheduleId: tx.schedule.id },
            { spaceId: tx.schedule.spaceId, requesterEmail: tx.schedule.requesterEmail }
          );
          return res.json({ success: true, quorumPending: true, schedule: tx.schedule });
        }

        await addLog(
          approver.email,
          'APPROVE_PAM_SCHEDULE',
          `Approved recurring PAM schedule '${tx.schedule.name}' (${tx.schedule.id}) for ${tx.schedule.requesterEmail}. Next run: ${tx.schedule.nextRunAt}`
        );
        await sendNotification(tx.schedule.groupEmail, {
          title: '📅 Recurring PAM Schedule APPROVED',
          message: `Recurring schedule '${tx.schedule.name}' for ${tx.schedule.requesterEmail} -> ${tx.schedule.groupName} is now ACTIVE (next run: ${tx.schedule.nextRunAt}).`,
          requestDetails: {
            id: tx.schedule.id,
            requesterEmail: tx.schedule.requesterEmail,
            groupEmail: tx.schedule.groupEmail,
            durationMinutes: tx.schedule.durationMinutes,
            justification: tx.schedule.justification,
            ticketId: tx.schedule.ticketId,
            scheduledStartAt: tx.schedule.nextRunAt,
            timeZone: tx.schedule.timeZone,
            reviewNote: cleanNote,
            status: 'ACTIVE'
          }
        });
        broadcastEvent(
          'SCHEDULE_UPDATED',
          { scheduleId: tx.schedule.id },
          { spaceId: tx.schedule.spaceId, requesterEmail: tx.schedule.requesterEmail }
        );
        return res.json({ success: true, schedule: tx.schedule });
      } catch (error) {
        return sendInternalError(res, 'SCHEDULES', 'Failed to approve PAM schedule', error);
      }
    }
  );

  app.post(
    '/api/schedules/:id/deny',
    apiLimiter,
    requireAuth,
    requireRole(['APPROVER', 'ADMIN']),
    async (req, res) => {
      try {
        const { id } = req.params;
        const parsed = ReviewNoteSchema.safeParse(req.body || {});
        const cleanNote = parsed.success ? parsed.data.reviewNote?.trim() || undefined : undefined;
        const approver = (req as any).user as User;

        type TxRes =
          | { outcome: 'ERROR'; statusCode: number; error: string }
          | { outcome: 'DENIED'; schedule: PamSchedule };

        const tx = await mutatePamSchedule<TxRes>(id, (cur) => {
          if (!cur) return { result: { outcome: 'ERROR', statusCode: 404, error: 'Schedule not found.' } };
          if (cur.status !== 'PENDING_APPROVAL') {
            return {
              result: {
                outcome: 'ERROR',
                statusCode: 400,
                error: `Cannot deny schedule in ${cur.status} status.`
              }
            };
          }
          if (cur.requesterEmail.toLowerCase() === approver.email.toLowerCase()) {
            return {
              result: {
                outcome: 'ERROR',
                statusCode: 400,
                error: 'Self-denial via peer review is not allowed.'
              }
            };
          }
          const targetSpace = cur.spaceId || 'global';
          if (approver.role !== 'ADMIN' && !(approver.assignedSpaces || []).includes(targetSpace)) {
            return {
              result: { outcome: 'ERROR', statusCode: 403, error: 'Forbidden for this space.' }
            };
          }

          const denied: PamSchedule = {
            ...cur,
            status: 'REVOKED',
            approverEmail: approver.email,
            approvedAt: new Date().toISOString(),
            reviewNote: cleanNote,
            nextRunAt: undefined
          };
          return { next: denied, result: { outcome: 'DENIED', schedule: denied } };
        });

        if (tx.outcome === 'ERROR') {
          return res.status(tx.statusCode).json({ error: tx.error });
        }

        await addLog(
          approver.email,
          'DENY_PAM_SCHEDULE',
          `Denied recurring PAM schedule '${tx.schedule.name}' (${tx.schedule.id})${cleanNote ? ` — ${cleanNote}` : ''}`
        );
        broadcastEvent(
          'SCHEDULE_UPDATED',
          { scheduleId: tx.schedule.id },
          { spaceId: tx.schedule.spaceId, requesterEmail: tx.schedule.requesterEmail }
        );
        return res.json({ success: true, schedule: tx.schedule });
      } catch (error) {
        return sendInternalError(res, 'SCHEDULES', 'Failed to deny PAM schedule', error);
      }
    }
  );

  const registerScheduleStateAction = (
    actionPath: 'pause' | 'resume' | 'revoke',
    auditAction: string
  ) => {
    app.post(`/api/schedules/:id/${actionPath}`, apiLimiter, requireAuth, async (req, res) => {
      try {
        const { id } = req.params;
        const user = (req as any).user as User;

        type TxRes =
          | { outcome: 'ERROR'; statusCode: number; error: string }
          | { outcome: 'OK'; schedule: PamSchedule };

        const tx = await mutatePamSchedule<TxRes>(id, (cur) => {
          if (!cur) return { result: { outcome: 'ERROR', statusCode: 404, error: 'Schedule not found.' } };
          if (user.role === 'AUDITOR') {
            return { result: { outcome: 'ERROR', statusCode: 403, error: 'Auditors are read-only.' } };
          }
          const isOwner = cur.requesterEmail.toLowerCase() === user.email.toLowerCase();
          const targetSpace = cur.spaceId || 'global';
          const allowed =
            user.role === 'ADMIN' ||
            isOwner ||
            (user.role === 'APPROVER' && (user.assignedSpaces || []).includes(targetSpace));
          if (!allowed) {
            return { result: { outcome: 'ERROR', statusCode: 403, error: 'Forbidden.' } };
          }

          if (actionPath === 'pause') {
            if (cur.status !== 'ACTIVE') {
              return {
                result: { outcome: 'ERROR', statusCode: 400, error: 'Only ACTIVE schedules can be paused.' }
              };
            }
            const next: PamSchedule = { ...cur, status: 'PAUSED' };
            return { next, result: { outcome: 'OK', schedule: next } };
          }

          if (actionPath === 'resume') {
            if (cur.status !== 'PAUSED') {
              return {
                result: { outcome: 'ERROR', statusCode: 400, error: 'Only PAUSED schedules can be resumed.' }
              };
            }
            const nextRunAt = computeNextOccurrenceUtc(cur, new Date(), true);
            if (!nextRunAt) {
              return {
                result: { outcome: 'ERROR', statusCode: 400, error: 'Schedule end date has passed.' }
              };
            }
            const next: PamSchedule = { ...cur, status: 'ACTIVE', nextRunAt };
            return { next, result: { outcome: 'OK', schedule: next } };
          }

          if (cur.status === 'REVOKED' || cur.status === 'EXPIRED') {
            return {
              result: { outcome: 'ERROR', statusCode: 400, error: `Schedule is already ${cur.status}.` }
            };
          }
          const next: PamSchedule = { ...cur, status: 'REVOKED', nextRunAt: undefined };
          return { next, result: { outcome: 'OK', schedule: next } };
        });

        if (tx.outcome === 'ERROR') {
          return res.status(tx.statusCode).json({ error: tx.error });
        }

        await addLog(
          user.email,
          auditAction,
          `${actionPath.toUpperCase()} recurring PAM schedule '${tx.schedule.name}' (${tx.schedule.id})`
        );
        broadcastEvent(
          'SCHEDULE_UPDATED',
          { scheduleId: tx.schedule.id },
          { spaceId: tx.schedule.spaceId, requesterEmail: tx.schedule.requesterEmail }
        );
        return res.json({ success: true, schedule: tx.schedule });
      } catch (error) {
        return sendInternalError(res, 'SCHEDULES', `Failed to ${actionPath} PAM schedule`, error);
      }
    });
  };

  registerScheduleStateAction('pause', 'PAUSE_PAM_SCHEDULE');
  registerScheduleStateAction('resume', 'RESUME_PAM_SCHEDULE');
  registerScheduleStateAction('revoke', 'REVOKE_PAM_SCHEDULE');

  // =========================================================
  // 2. Orphaned Account Attestation Campaigns & Findings
  // =========================================================
  app.get(
    '/api/attestation/overview',
    requireAuth,
    requireRole(['ADMIN', 'AUDITOR']),
    async (_req, res) => {
      try {
        const [config, spaces, findings, campaigns, requests, schedules] = await Promise.all([
          getConfig(),
          getSpaces(),
          getOrphanFindings(),
          getAttestationCampaigns(),
          getRequests(),
          getPamSchedules()
        ]);
        const governance = normalizeGovernanceConfig(config.governance);
        const now = Date.now();

        const openFindings = findings.filter((f) => f.status === 'OPEN');
        const summary = {
          complianceProfile: governance.complianceProfile,
          openFindings: openFindings.length,
          criticalOpen: openFindings.filter((f) => f.severity === 'CRITICAL').length,
          highOpen: openFindings.filter((f) => f.severity === 'HIGH').length,
          overdueSla: openFindings.filter((f) => Date.parse(f.slaDueAt) < now).length,
          activeWaivers: findings.filter(
            (f) => f.status === 'WAIVED' && (!f.waivedUntil || Date.parse(f.waivedUntil) > now)
          ).length,
          remediatedCount: findings.filter(
            (f) => f.status === 'REMEDIATED' || f.status === 'AUTO_REMEDIATED'
          ).length,
          convertedToPamCount: findings.filter((f) => f.status === 'CONVERTED_TO_SCHEDULED_PAM')
            .length,
          scheduledGrantsPendingOrActive: requests.filter(
            (r) =>
              (r.grantType === 'SCHEDULED' || r.grantType === 'RECURRING_INSTANCE') &&
              (r.status === 'SCHEDULED' || r.status === 'ACTIVE')
          ).length,
          activeRecurringSchedules: schedules.filter((s) => s.status === 'ACTIVE').length,
          totalPolicies:
            (config.groupPolicies?.length || 0) +
            spaces.reduce((acc, s) => acc + (s.groupPolicies?.length || 0), 0),
          lastSweepAt: governance.lastSweepAt || campaigns[0]?.completedAt
        };

        return res.json({
          summary,
          governance,
          findings,
          campaigns: campaigns.slice(0, 25)
        });
      } catch (error) {
        return sendInternalError(res, 'ATTESTATION', 'Failed to load attestation overview', error);
      }
    }
  );

  app.get(
    '/api/attestation/findings',
    requireAuth,
    requireRole(['ADMIN', 'AUDITOR']),
    async (req, res) => {
      try {
        const findings = await getOrphanFindings();
        const statusFilter = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : '';
        const severityFilter =
          typeof req.query.severity === 'string' ? req.query.severity.toUpperCase() : '';
        const spaceFilter = typeof req.query.spaceId === 'string' ? req.query.spaceId : '';

        const filtered = findings.filter((f) => {
          if (statusFilter && statusFilter !== 'ALL' && f.status !== statusFilter) return false;
          if (severityFilter && severityFilter !== 'ALL' && f.severity !== severityFilter)
            return false;
          if (spaceFilter && spaceFilter !== 'ALL') {
            if (spaceFilter === 'global' && f.spaceId) return false;
            if (spaceFilter !== 'global' && f.spaceId !== spaceFilter) return false;
          }
          return true;
        });

        return res.json(filtered);
      } catch (error) {
        return sendInternalError(res, 'ATTESTATION', 'Failed to list orphan findings', error);
      }
    }
  );

  app.get(
    '/api/attestation/campaigns',
    requireAuth,
    requireRole(['ADMIN', 'AUDITOR']),
    async (_req, res) => {
      try {
        return res.json(await getAttestationCampaigns());
      } catch (error) {
        return sendInternalError(res, 'ATTESTATION', 'Failed to list attestation campaigns', error);
      }
    }
  );

  app.post(
    '/api/attestation/sweep',
    apiLimiter,
    requireAuth,
    requireRole(['ADMIN']),
    async (req, res) => {
      try {
        const parsed = SweepRequestSchema.safeParse(req.body || {});
        if (!parsed.success) {
          return res
            .status(400)
            .json({ error: parsed.error.issues[0]?.message || 'Invalid sweep parameters.' });
        }
        const actor = ((req as any).user as User).email;
        const result = await runOrphanAttestationSweep({
          triggeredBy: actor,
          triggerType: 'MANUAL',
          spaceId: parsed.data.spaceId,
          groupEmail: parsed.data.groupEmail
        });
        return res.json({
          success: true,
          campaign: result.campaign,
          findingsCount: result.findings.length
        });
      } catch (error) {
        const msg = (error as Error).message;
        if (msg.includes('already in progress')) {
          return res.status(409).json({ error: msg });
        }
        return sendInternalError(res, 'ATTESTATION', 'Manual orphan attestation sweep failed', error);
      }
    }
  );

  app.post(
    '/api/attestation/findings/:id/remediate',
    apiLimiter,
    requireAuth,
    requireRole(['ADMIN']),
    async (req, res) => {
      try {
        const { id } = req.params;
        const parsed = RemediateFindingSchema.safeParse(req.body || {});
        if (!parsed.success) {
          return res
            .status(400)
            .json({ error: parsed.error.issues[0]?.message || 'Invalid remediation input.' });
        }

        const actor = ((req as any).user as User).email;
        const finding = await getOrphanFindingById(id);
        if (!finding) {
          return res.status(404).json({ error: 'Orphan finding not found.' });
        }
        if (finding.status !== 'OPEN' && finding.status !== 'WAIVED') {
          return res.status(400).json({
            error: `Finding is already resolved (${finding.status}).`
          });
        }

        await removeGroupMember(finding.groupEmail, finding.memberEmail);

        const nowIso = new Date().toISOString();
        const updated = await mutateOrphanFinding<OrphanFinding | undefined>(id, (cur) => {
          if (!cur) return { result: undefined };
          const next: OrphanFinding = {
            ...cur,
            status: 'REMEDIATED',
            resolvedAt: nowIso,
            resolvedBy: actor,
            resolutionNote:
              parsed.data.note?.trim() || 'Removed orphaned account from Workspace group.',
            ticketId: parsed.data.ticketId?.trim() || cur.ticketId,
            waivedUntil: undefined
          };
          return { next, result: next };
        });

        await addLog(
          actor,
          'REMEDIATE_ORPHANED_ACCESS',
          `Remediated orphan finding ${id}: removed ${finding.memberEmail} from ${finding.groupEmail}`
        );
        await sendNotification(finding.groupEmail, {
          title: '🛡️ Orphaned Account Remediated',
          message: `Administrator ${actor} remediated orphan finding ${id} by removing ${finding.memberEmail} from ${finding.groupEmail}.`
        });
        broadcastEvent('ORPHAN_REMEDIATED', { findingId: id }, { adminOnly: true });

        return res.json({ success: true, finding: updated });
      } catch (error) {
        return sendInternalError(res, 'ATTESTATION', 'Failed to remediate orphan finding', error);
      }
    }
  );

  app.post(
    '/api/attestation/findings/:id/waive',
    apiLimiter,
    requireAuth,
    requireRole(['ADMIN']),
    async (req, res) => {
      try {
        const { id } = req.params;
        const parsed = WaiveFindingSchema.safeParse(req.body);
        if (!parsed.success) {
          return res
            .status(400)
            .json({ error: parsed.error.issues[0]?.message || 'Invalid waiver payload.' });
        }

        const actor = ((req as any).user as User).email;
        const finding = await getOrphanFindingById(id);
        if (!finding) {
          return res.status(404).json({ error: 'Orphan finding not found.' });
        }
        if (finding.status !== 'OPEN') {
          return res.status(400).json({
            error: `Only OPEN findings can be attested with a waiver (current: ${finding.status}).`
          });
        }
        if (finding.reasons.includes('SUSPENDED_ACCOUNT')) {
          return res.status(400).json({
            error:
              'Suspended or archived accounts cannot be waived. Remediate and remove the account from the privileged group.'
          });
        }

        const config = await getConfig();
        const governance = normalizeGovernanceConfig(config.governance);
        const waivedUntilMs = Date.parse(parsed.data.waivedUntil);
        const nowMs = Date.now();
        const maxWaiverMs = governance.maxWaiverDays * 24 * 3600 * 1000;

        if (!Number.isFinite(waivedUntilMs) || waivedUntilMs <= nowMs + 60_000) {
          return res
            .status(400)
            .json({ error: 'Waiver expiration must be a valid future timestamp.' });
        }
        if (waivedUntilMs - nowMs > maxWaiverMs) {
          return res.status(400).json({
            error: `Waiver duration exceeds compliance policy limit of ${governance.maxWaiverDays} days.`
          });
        }

        const nowIso = new Date(nowMs).toISOString();
        const waivedIso = new Date(waivedUntilMs).toISOString();
        const updated = await mutateOrphanFinding<OrphanFinding | undefined>(id, (cur) => {
          if (!cur) return { result: undefined };
          const next: OrphanFinding = {
            ...cur,
            status: 'WAIVED',
            waivedUntil: waivedIso,
            resolvedAt: nowIso,
            resolvedBy: actor,
            resolutionNote: parsed.data.justification,
            ticketId: parsed.data.ticketId?.trim() || cur.ticketId
          };
          return { next, result: next };
        });

        await addLog(
          actor,
          'ATTEST_ORPHAN_WAIVER',
          `Granted time-bound waiver until ${waivedIso} for ${finding.memberEmail} in ${finding.groupEmail} (${id}). Reason: ${parsed.data.justification}`
        );
        await sendNotification(finding.groupEmail, {
          title: '📋 Orphaned Account Attested (Time-Bound Waiver)',
          message: `Administrator ${actor} attested ${finding.memberEmail} in ${finding.groupEmail} with waiver expiring ${waivedIso}. Justification: ${parsed.data.justification}`
        });
        broadcastEvent('ATTESTATION_COMPLETED', { findingId: id }, { adminOnly: true });

        return res.json({ success: true, finding: updated });
      } catch (error) {
        return sendInternalError(res, 'ATTESTATION', 'Failed to waive orphan finding', error);
      }
    }
  );

  // Flagship Bridge: Convert an Orphaned Standing Account directly into a Scheduled PAM Grant or Recurring Schedule
  app.post(
    '/api/attestation/findings/:id/convert-to-pam',
    apiLimiter,
    requireAuth,
    requireRole(['ADMIN']),
    async (req, res) => {
      try {
        const { id } = req.params;
        const parsed = ConvertOrphanToPamSchema.safeParse(req.body);
        if (!parsed.success) {
          return res
            .status(400)
            .json({ error: parsed.error.issues[0]?.message || 'Invalid conversion payload.' });
        }

        const actor = ((req as any).user as User).email;
        const finding = await getOrphanFindingById(id);
        if (!finding) {
          return res.status(404).json({ error: 'Orphan finding not found.' });
        }
        if (finding.status !== 'OPEN' && finding.status !== 'WAIVED') {
          return res.status(400).json({
            error: `Finding is already closed (${finding.status}).`
          });
        }
        if (finding.reasons.includes('SUSPENDED_ACCOUNT')) {
          return res.status(400).json({
            error:
              'Suspended or archived accounts cannot be converted to Scheduled PAM grants. Remediate the account instead.'
          });
        }

        const data = parsed.data;
        if (!isValidIanaTimeZone(data.timeZone)) {
          return res.status(400).json({ error: `Invalid IANA time zone '${data.timeZone}'.` });
        }

        const config = await getConfig();
        const governance = normalizeGovernanceConfig(config.governance);
        const resolved = await resolveSpaceSettings(finding.groupEmail);
        const policy = resolved.groupPolicies.find(
          (p) => p.groupEmail.toLowerCase() === finding.groupEmail.toLowerCase()
        );
        const maxDuration = policy?.maxDurationMinutes || 240;
        if (data.durationMinutes > maxDuration) {
          return res.status(400).json({
            error: `Requested window duration (${data.durationMinutes}m) exceeds policy maximum of ${maxDuration}m.`
          });
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const cleanTicket = data.ticketId?.trim() || finding.ticketId;

        if (data.mode === 'ONE_TIME') {
          const startMs = Date.parse(data.scheduledStartAt);
          const maxLeadMs = governance.maxScheduledLeadDays * 24 * 3600 * 1000;
          if (!Number.isFinite(startMs) || startMs < nowMs + 30_000) {
            return res
              .status(400)
              .json({ error: 'Scheduled PAM start time must be at least 30 seconds in the future.' });
          }
          if (startMs - nowMs > maxLeadMs) {
            return res.status(400).json({
              error: `Scheduled start exceeds maximum lead time of ${governance.maxScheduledLeadDays} days.`
            });
          }

          // Step 1: Strip standing direct access immediately!
          await removeGroupMember(finding.groupEmail, finding.memberEmail);

          // Step 2: Create governed Scheduled PAM grant
          const endIso = new Date(startMs + data.durationMinutes * 60000).toISOString();
          const grant: JitRequest = {
            id: generateId('req'),
            requesterEmail: finding.memberEmail,
            groupEmail: finding.groupEmail,
            groupName: finding.groupName,
            justification: `[Converted from Orphan ${finding.id}] ${data.justification}`,
            ticketId: cleanTicket,
            grantType: 'SCHEDULED',
            scheduledStartAt: new Date(startMs).toISOString(),
            scheduledEndAt: endIso,
            timeZone: data.timeZone,
            sourceOrphanFindingId: finding.id,
            durationMinutes: data.durationMinutes,
            requestedAt: nowIso,
            status: 'SCHEDULED',
            approverEmail: actor,
            approvedAt: nowIso,
            approvals: [{ approverEmail: actor, approvedAt: nowIso, note: 'Converted from orphan attestation' }],
            requiredApprovals: 1,
            spaceId: finding.spaceId
          };
          await saveRequest(grant);

          // Step 3: Mark finding converted
          const updatedFinding = await mutateOrphanFinding<OrphanFinding | undefined>(id, (cur) => {
            if (!cur) return { result: undefined };
            const next: OrphanFinding = {
              ...cur,
              status: 'CONVERTED_TO_SCHEDULED_PAM',
              resolvedAt: nowIso,
              resolvedBy: actor,
              resolutionNote: `Standing membership revoked and replaced with scheduled PAM grant ${grant.id} (${grant.scheduledStartAt}).`,
              ticketId: cleanTicket,
              convertedGrantId: grant.id,
              waivedUntil: undefined
            };
            return { next, result: next };
          });

          await addLog(
            actor,
            'CONVERT_ORPHAN_TO_SCHEDULED_PAM',
            `Converted orphaned standing account ${finding.memberEmail} in ${finding.groupEmail} (${finding.id}) into scheduled PAM grant ${grant.id} (${grant.scheduledStartAt} for ${grant.durationMinutes}m)`
          );
          await sendNotification(finding.groupEmail, {
            title: '🔄 Orphaned Account Converted to Scheduled PAM Grant',
            message: `${actor} revoked permanent standing membership for ${finding.memberEmail} in ${finding.groupEmail} and scheduled a governed ${grant.durationMinutes}m PAM grant starting ${grant.scheduledStartAt}.`,
            requestDetails: {
              id: grant.id,
              requesterEmail: grant.requesterEmail,
              groupEmail: grant.groupEmail,
              durationMinutes: grant.durationMinutes,
              justification: grant.justification,
              ticketId: grant.ticketId,
              scheduledStartAt: grant.scheduledStartAt,
              timeZone: grant.timeZone,
              status: 'SCHEDULED'
            }
          });
          broadcastEvent('ATTESTATION_COMPLETED', { findingId: id, grantId: grant.id }, { adminOnly: true });
          broadcastEvent(
            'REQUEST_CREATED',
            { requestId: grant.id },
            { spaceId: grant.spaceId, requesterEmail: grant.requesterEmail }
          );

          return res.status(201).json({
            success: true,
            finding: updatedFinding,
            grant
          });
        }

        // mode === 'RECURRING'
        if (data.frequency === 'WEEKLY' && (!data.daysOfWeek || data.daysOfWeek.length === 0)) {
          return res
            .status(400)
            .json({ error: 'At least one weekday is required for WEEKLY schedules.' });
        }
        const startsOnMs = Date.parse(data.startsOn);
        const endsOnMs = Date.parse(data.endsOn);
        if (!Number.isFinite(startsOnMs) || !Number.isFinite(endsOnMs) || endsOnMs <= startsOnMs) {
          return res.status(400).json({ error: 'endsOn must be strictly after startsOn.' });
        }
        const maxSpanMs = governance.maxRecurringSpanDays * 24 * 3600 * 1000;
        if (endsOnMs - startsOnMs > maxSpanMs) {
          return res.status(400).json({
            error: `Recurring schedule span exceeds maximum of ${governance.maxRecurringSpanDays} days.`
          });
        }

        const nextRunAt = computeNextOccurrenceUtc(
          {
            frequency: data.frequency,
            daysOfWeek: data.daysOfWeek,
            dayOfMonth: data.dayOfMonth,
            startTimeUtc: data.startTimeUtc,
            startsOn: new Date(startsOnMs).toISOString(),
            endsOn: new Date(endsOnMs).toISOString()
          },
          new Date(),
          true
        );
        if (!nextRunAt) {
          return res
            .status(400)
            .json({ error: 'No future occurrence exists within the configured startsOn..endsOn bounds.' });
        }

        // Step 1: Strip standing direct access immediately!
        await removeGroupMember(finding.groupEmail, finding.memberEmail);

        // Step 2: Create approved recurring PAM schedule
        const schedule: PamSchedule = {
          id: generateId('sched'),
          name: data.name,
          requesterEmail: finding.memberEmail,
          groupEmail: finding.groupEmail,
          groupName: finding.groupName,
          spaceId: finding.spaceId,
          justification: `[Converted from Orphan ${finding.id}] ${data.justification}`,
          ticketId: cleanTicket,
          frequency: data.frequency,
          daysOfWeek:
            data.frequency === 'WEEKLY'
              ? Array.from(new Set(data.daysOfWeek || [])).sort()
              : undefined,
          dayOfMonth: data.frequency === 'MONTHLY' ? data.dayOfMonth || 1 : undefined,
          startTimeUtc: data.startTimeUtc,
          timeZone: data.timeZone,
          durationMinutes: data.durationMinutes,
          startsOn: new Date(startsOnMs).toISOString(),
          endsOn: new Date(endsOnMs).toISOString(),
          status: 'ACTIVE',
          createdAt: nowIso,
          createdBy: actor,
          approvals: [
            { approverEmail: actor, approvedAt: nowIso, note: 'Converted from orphan attestation' }
          ],
          requiredApprovals: 1,
          approverEmail: actor,
          approvedAt: nowIso,
          nextRunAt,
          occurrenceCount: 0,
          sourceOrphanFindingId: finding.id
        };
        await savePamSchedule(schedule);

        // Step 3: Mark finding converted
        const updatedFinding = await mutateOrphanFinding<OrphanFinding | undefined>(id, (cur) => {
          if (!cur) return { result: undefined };
          const next: OrphanFinding = {
            ...cur,
            status: 'CONVERTED_TO_SCHEDULED_PAM',
            resolvedAt: nowIso,
            resolvedBy: actor,
            resolutionNote: `Standing membership revoked and replaced with ${schedule.frequency} recurring PAM schedule '${schedule.name}' (${schedule.id}).`,
            ticketId: cleanTicket,
            convertedScheduleId: schedule.id,
            waivedUntil: undefined
          };
          return { next, result: next };
        });

        await addLog(
          actor,
          'CONVERT_ORPHAN_TO_SCHEDULED_PAM',
          `Converted orphaned standing account ${finding.memberEmail} in ${finding.groupEmail} (${finding.id}) into recurring PAM schedule '${schedule.name}' (${schedule.id})`
        );
        await sendNotification(finding.groupEmail, {
          title: '🔄 Orphaned Account Converted to Recurring PAM Schedule',
          message: `${actor} revoked permanent standing membership for ${finding.memberEmail} in ${finding.groupEmail} and activated ${schedule.frequency} PAM schedule '${schedule.name}' (next run: ${nextRunAt}).`
        });
        broadcastEvent('ATTESTATION_COMPLETED', { findingId: id, scheduleId: schedule.id }, { adminOnly: true });
        broadcastEvent(
          'SCHEDULE_UPDATED',
          { scheduleId: schedule.id },
          { spaceId: schedule.spaceId, requesterEmail: schedule.requesterEmail }
        );

        return res.status(201).json({
          success: true,
          finding: updatedFinding,
          schedule
        });
      } catch (error) {
        return sendInternalError(
          res,
          'ATTESTATION',
          'Failed to convert orphan finding to scheduled PAM',
          error
        );
      }
    }
  );

  // =========================================================
  // 3. Standardized Governance Pack & Compliance Evidence
  // =========================================================
  app.get(
    '/api/governance/presets',
    requireAuth,
    requireRole(['ADMIN', 'AUDITOR']),
    (_req, res) => {
      return res.json(Object.values(COMPLIANCE_PRESETS));
    }
  );

  app.get(
    '/api/governance/pack',
    requireAuth,
    requireRole(['ADMIN', 'AUDITOR']),
    async (_req, res) => {
      try {
        const [config, spaces] = await Promise.all([getConfig(), getSpaces()]);
        const pack = buildGovernancePack(config, spaces);
        return res.json(pack);
      } catch (error) {
        return sendInternalError(res, 'GOVERNANCE', 'Failed to export governance pack', error);
      }
    }
  );

  app.post(
    '/api/governance/pack/apply',
    apiLimiter,
    requireAuth,
    requireRole(['ADMIN']),
    async (req, res) => {
      try {
        const parsed = ApplyGovernancePackSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: parsed.error.issues[0]?.message || 'Invalid PamGovernancePack schema.',
            issues: parsed.error.issues
          });
        }

        const { pack, dryRun } = parsed.data;
        const actor = ((req as any).user as User).email;
        const [currentConfig, currentSpaces] = await Promise.all([getConfig(), getSpaces()]);
        const diff = diffGovernancePack(currentConfig, currentSpaces, pack);

        if (dryRun) {
          return res.json({ success: true, dryRun: true, diff });
        }

        const now = new Date();
        const intervalDays = pack.spec.attestationIntervalDays;
        const existingPolicyMap = new Map(
          (currentConfig.groupPolicies || []).map((p) => [p.groupEmail.toLowerCase(), p])
        );

        const mergedGlobalPolicies: GroupJitPolicy[] = pack.spec.globalGroupPolicies.map((p) => {
          const prev = existingPolicyMap.get(p.groupEmail.toLowerCase());
          return {
            ...p,
            lastCertifiedAt: prev?.lastCertifiedAt || now.toISOString(),
            lastCertifiedBy: prev?.lastCertifiedBy || actor,
            attestationDueAt:
              prev?.attestationDueAt ||
              new Date(now.getTime() + intervalDays * 24 * 3600000).toISOString()
          };
        });

        const nextConfig = {
          ...currentConfig,
          attestationIntervalDays: intervalDays,
          eligibleAttributes: pack.spec.eligibleAttributes,
          groupPolicies: mergedGlobalPolicies,
          governance: normalizeGovernanceConfig({
            ...pack.spec.governance,
            lastSweepAt: currentConfig.governance?.lastSweepAt
          })
        };
        await saveConfig(nextConfig);

        // Apply matching space policy specs without touching space credentials or webhooks
        if (pack.spec.spaces && pack.spec.spaces.length > 0) {
          for (const spaceSpec of pack.spec.spaces) {
            const existingSpace = currentSpaces.find(
              (s) => s.domain.toLowerCase() === spaceSpec.domain.toLowerCase()
            );
            if (!existingSpace) continue;

            const prevSpacePolicies = new Map(
              (existingSpace.groupPolicies || []).map((p) => [p.groupEmail.toLowerCase(), p])
            );
            const mergedSpacePolicies: GroupJitPolicy[] = spaceSpec.groupPolicies.map((p) => {
              const prev = prevSpacePolicies.get(p.groupEmail.toLowerCase());
              return {
                ...p,
                lastCertifiedAt: prev?.lastCertifiedAt || now.toISOString(),
                lastCertifiedBy: prev?.lastCertifiedBy || actor,
                attestationDueAt:
                  prev?.attestationDueAt ||
                  new Date(now.getTime() + intervalDays * 24 * 3600000).toISOString()
              };
            });

            await saveSpace({
              ...existingSpace,
              autoApproval: spaceSpec.autoApproval,
              groupPolicies: mergedSpacePolicies
            });
          }
        }

        await addLog(
          actor,
          'APPLY_GOVERNANCE_PACK',
          `Applied PamGovernancePack '${pack.metadata.name}' v${pack.metadata.version} (profile: ${pack.spec.governance.complianceProfile})`
        );
        broadcastEvent('CONFIG_UPDATED');

        return res.json({
          success: true,
          dryRun: false,
          diff,
          complianceProfile: nextConfig.governance.complianceProfile
        });
      } catch (error) {
        return sendInternalError(res, 'GOVERNANCE', 'Failed to apply governance pack', error);
      }
    }
  );

  app.get(
    '/api/governance/evidence',
    requireAuth,
    requireRole(['ADMIN', 'AUDITOR']),
    async (req, res) => {
      try {
        const format = String(req.query.format || 'json').toLowerCase();
        const actor = ((req as any).user as User).email;

        const [config, spaces, campaigns, findings, requests, schedules, logs] = await Promise.all([
          getConfig(),
          getSpaces(),
          getAttestationCampaigns(),
          getOrphanFindings(),
          getRequests(),
          getPamSchedules(),
          getAllLogs()
        ]);

        if (format === 'csv') {
          const rows = [
            [
              'Finding ID',
              'Space',
              'Group Email',
              'Member Email',
              'Severity',
              'Reasons',
              'Status',
              'Detected At',
              'SLA Due At',
              'Resolved At',
              'Resolved By',
              'Waived Until',
              'Converted Grant/Schedule',
              'Ticket ID',
              'Resolution Note'
            ]
          ];
          for (const f of findings) {
            rows.push([
              f.id,
              f.spaceName,
              f.groupEmail,
              f.memberEmail,
              f.severity,
              f.reasons.join('; '),
              f.status,
              f.detectedAt,
              f.slaDueAt,
              f.resolvedAt || '',
              f.resolvedBy || '',
              f.waivedUntil || '',
              f.convertedGrantId || f.convertedScheduleId || '',
              f.ticketId || '',
              f.resolutionNote || ''
            ]);
          }
          const csv = rows.map((row) => row.map(sanitizeCsvField).join(',')).join('\n');
          res.setHeader('Content-Type', 'text/csv; charset=utf-8');
          res.setHeader(
            'Content-Disposition',
            `attachment; filename=gws-jit-orphan-attestation-${Date.now()}.csv`
          );
          return res.status(200).send(csv);
        }

        const bundle = buildComplianceEvidenceBundle({
          generatedBy: actor,
          config,
          spaces,
          campaigns,
          findings,
          requests,
          schedules,
          logs
        });

        await addLog(
          actor,
          'EXPORT_COMPLIANCE_EVIDENCE',
          `Exported SHA-256 compliance evidence bundle (${bundle.integrity.digest.slice(0, 16)}...) for profile ${bundle.complianceProfile}`
        );

        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename=gws-jit-compliance-evidence-${Date.now()}.json`
        );
        return res.status(200).json(bundle);
      } catch (error) {
        return sendInternalError(res, 'GOVERNANCE', 'Failed to export compliance evidence', error);
      }
    }
  );

  // =========================================================
  // 4. Cloud Scheduler Cron Triggers (Cloud Run scale-to-zero safe)
  // =========================================================
  app.post('/api/internal/cron/pam-tick', apiLimiter, async (req, res) => {
    const execute = async () => {
      try {
        const result = await runPamTick(false);
        return res.json({ success: true, ...result, timestamp: new Date().toISOString() });
      } catch (err) {
        return sendInternalError(res, 'CRON', 'PAM scheduler tick failed', err);
      }
    };

    if (verifyCronSecret(req)) {
      return execute();
    }

    return requireAuth(req, res, () => requireRole(['ADMIN'])(req, res, execute));
  });

  app.post('/api/internal/cron/attest', apiLimiter, async (req, res) => {
    const execute = async (triggeredBy: string, triggerType: 'SCHEDULED' | 'MANUAL') => {
      try {
        const result = await runOrphanAttestationSweep({ triggeredBy, triggerType });
        return res.json({
          success: true,
          campaign: result.campaign,
          timestamp: new Date().toISOString()
        });
      } catch (err) {
        const msg = (err as Error).message;
        if (msg.includes('already in progress')) {
          return res.status(409).json({ error: msg });
        }
        return sendInternalError(res, 'CRON', 'Scheduled orphan attestation sweep failed', err);
      }
    };

    if (verifyCronSecret(req)) {
      return execute('SYSTEM (Cloud Scheduler)', 'SCHEDULED');
    }

    return requireAuth(req, res, () =>
      requireRole(['ADMIN'])(req, res, () => {
        const actor = ((req as any).user as User).email;
        return execute(actor, 'MANUAL');
      })
    );
  });
}
