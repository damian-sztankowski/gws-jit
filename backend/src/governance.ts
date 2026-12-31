import crypto from 'crypto';
import { z } from 'zod';
import {
  AppConfig,
  AttestationCampaign,
  AuditLog,
  ComplianceEvidenceBundle,
  ComplianceProfileId,
  DirectoryAccountSnapshot,
  GovernancePack,
  GroupJitPolicy,
  JitRequest,
  OrphanAttestationConfig,
  OrphanFinding,
  OrphanReason,
  OrphanSeverity,
  PamSchedule,
  SpaceConfig
} from './types.js';

export interface CompliancePreset {
  id: Exclude<ComplianceProfileId, 'CUSTOM'>;
  name: string;
  description: string;
  attestationIntervalDays: number;
  governance: Omit<OrphanAttestationConfig, 'lastSweepAt'>;
}

export const COMPLIANCE_PRESETS: Record<
  Exclude<ComplianceProfileId, 'CUSTOM'>,
  CompliancePreset
> = {
  STANDARD: {
    id: 'STANDARD',
    name: 'Standard Enterprise PAM',
    description:
      'Balanced baseline with daily orphan sweeps, 72h remediation SLA, and 30-day scheduled grant planning.',
    attestationIntervalDays: 90,
    governance: {
      complianceProfile: 'STANDARD',
      sweepIntervalHours: 24,
      staleAccountDays: 60,
      remediationGraceHours: 72,
      autoRemediateSuspended: false,
      autoRemediateOverdueOrphans: false,
      maxWaiverDays: 90,
      maxScheduledLeadDays: 30,
      maxRecurringSpanDays: 90,
      protectedPrincipals: ['superadmin@company.com']
    }
  },
  SOC2_TYPE2: {
    id: 'SOC2_TYPE2',
    name: 'SOC 2 Type II',
    description:
      'Quarterly policy recertification, 12h orphan detection, auto-removal of suspended accounts, and 48h SLA.',
    attestationIntervalDays: 90,
    governance: {
      complianceProfile: 'SOC2_TYPE2',
      sweepIntervalHours: 12,
      staleAccountDays: 45,
      remediationGraceHours: 48,
      autoRemediateSuspended: true,
      autoRemediateOverdueOrphans: false,
      maxWaiverDays: 30,
      maxScheduledLeadDays: 30,
      maxRecurringSpanDays: 90,
      protectedPrincipals: ['superadmin@company.com']
    }
  },
  ISO27001: {
    id: 'ISO27001',
    name: 'ISO/IEC 27001:2022',
    description:
      'A.5.15 / A.5.18 access control lifecycle with 60-day recertification, 45d dormancy limit, and strict waivers.',
    attestationIntervalDays: 60,
    governance: {
      complianceProfile: 'ISO27001',
      sweepIntervalHours: 12,
      staleAccountDays: 45,
      remediationGraceHours: 48,
      autoRemediateSuspended: true,
      autoRemediateOverdueOrphans: false,
      maxWaiverDays: 30,
      maxScheduledLeadDays: 21,
      maxRecurringSpanDays: 60,
      protectedPrincipals: ['superadmin@company.com']
    }
  },
  DORA_NIS2: {
    id: 'DORA_NIS2',
    name: 'EU DORA / NIS2 Strict',
    description:
      'High-assurance financial & critical-infra profile: 6h sweeps, 30d dormancy, 24h SLA, and full auto-remediation.',
    attestationIntervalDays: 30,
    governance: {
      complianceProfile: 'DORA_NIS2',
      sweepIntervalHours: 6,
      staleAccountDays: 30,
      remediationGraceHours: 24,
      autoRemediateSuspended: true,
      autoRemediateOverdueOrphans: true,
      maxWaiverDays: 14,
      maxScheduledLeadDays: 14,
      maxRecurringSpanDays: 30,
      protectedPrincipals: ['superadmin@company.com']
    }
  }
};

export function createDefaultGovernanceConfig(
  profile: Exclude<ComplianceProfileId, 'CUSTOM'> = 'STANDARD'
): OrphanAttestationConfig {
  const preset = COMPLIANCE_PRESETS[profile];
  return {
    ...preset.governance,
    protectedPrincipals: [...preset.governance.protectedPrincipals]
  };
}

export function normalizeGovernanceConfig(
  partial?: Partial<OrphanAttestationConfig>
): OrphanAttestationConfig {
  const defaults = createDefaultGovernanceConfig('STANDARD');
  if (!partial) return defaults;

  const protectedSet = new Set<string>();
  for (const email of partial.protectedPrincipals ?? defaults.protectedPrincipals) {
    const clean = String(email || '')
      .trim()
      .toLowerCase();
    if (clean) protectedSet.add(clean);
  }

  return {
    complianceProfile: partial.complianceProfile || defaults.complianceProfile,
    sweepIntervalHours: clampInt(partial.sweepIntervalHours, 1, 720, defaults.sweepIntervalHours),
    staleAccountDays: clampInt(partial.staleAccountDays, 7, 365, defaults.staleAccountDays),
    remediationGraceHours: clampInt(
      partial.remediationGraceHours,
      1,
      720,
      defaults.remediationGraceHours
    ),
    autoRemediateSuspended:
      typeof partial.autoRemediateSuspended === 'boolean'
        ? partial.autoRemediateSuspended
        : defaults.autoRemediateSuspended,
    autoRemediateOverdueOrphans:
      typeof partial.autoRemediateOverdueOrphans === 'boolean'
        ? partial.autoRemediateOverdueOrphans
        : defaults.autoRemediateOverdueOrphans,
    maxWaiverDays: clampInt(partial.maxWaiverDays, 1, 180, defaults.maxWaiverDays),
    maxScheduledLeadDays: clampInt(
      partial.maxScheduledLeadDays,
      1,
      180,
      defaults.maxScheduledLeadDays
    ),
    maxRecurringSpanDays: clampInt(
      partial.maxRecurringSpanDays,
      7,
      365,
      defaults.maxRecurringSpanDays
    ),
    protectedPrincipals: Array.from(protectedSet),
    ...(partial.lastSweepAt ? { lastSweepAt: partial.lastSweepAt } : {})
  };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export const OrphanAttestationConfigSchema = z.object({
  complianceProfile: z
    .enum(['STANDARD', 'SOC2_TYPE2', 'ISO27001', 'DORA_NIS2', 'CUSTOM'])
    .default('STANDARD'),
  sweepIntervalHours: z.coerce.number().int().min(1).max(720).default(24),
  staleAccountDays: z.coerce.number().int().min(7).max(365).default(60),
  remediationGraceHours: z.coerce.number().int().min(1).max(720).default(72),
  autoRemediateSuspended: z.boolean().default(false),
  autoRemediateOverdueOrphans: z.boolean().default(false),
  maxWaiverDays: z.coerce.number().int().min(1).max(180).default(90),
  maxScheduledLeadDays: z.coerce.number().int().min(1).max(180).default(30),
  maxRecurringSpanDays: z.coerce.number().int().min(7).max(365).default(90),
  protectedPrincipals: z.array(z.string().trim().email()).max(100).default([]),
  lastSweepAt: z.string().optional()
});

const PackGroupPolicySchema: z.ZodType<GroupJitPolicy> = z.object({
  groupEmail: z.string().trim().email(),
  requiredAttributes: z.array(z.string().trim().min(1).max(64)).default([]),
  autoApproval: z.boolean().optional(),
  maxDurationMinutes: z.coerce.number().int().min(5).max(240).optional(),
  requiredApprovals: z.coerce.number().int().min(1).max(2).optional(),
  allowBreakGlass: z.boolean().optional(),
  lastCertifiedAt: z.string().optional(),
  lastCertifiedBy: z.string().optional(),
  attestationDueAt: z.string().optional()
});

export const GovernancePackSchema: z.ZodType<GovernancePack> = z.object({
  apiVersion: z.literal('gws-jit.pam/v1'),
  kind: z.literal('PamGovernancePack'),
  metadata: z.object({
    name: z.string().trim().min(1).max(120),
    version: z.string().trim().min(1).max(32),
    complianceProfile: z.enum(['STANDARD', 'SOC2_TYPE2', 'ISO27001', 'DORA_NIS2', 'CUSTOM']),
    description: z.string().trim().max(500).optional(),
    exportedAt: z.string().optional()
  }),
  spec: z.object({
    attestationIntervalDays: z.coerce.number().int().min(1).max(3650),
    eligibleAttributes: z.array(z.string().trim().min(1).max(64)).max(100),
    governance: OrphanAttestationConfigSchema,
    globalGroupPolicies: z.array(PackGroupPolicySchema).max(500),
    spaces: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(120),
          domain: z.string().trim().min(1).max(253),
          autoApproval: z.boolean(),
          groupPolicies: z.array(PackGroupPolicySchema).max(500)
        })
      )
      .optional()
  })
});

export function isValidIanaTimeZone(tz: string): boolean {
  if (!tz || tz.length > 80) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function parseUtcTimeHm(timeUtc: string): { hour: number; minute: number } | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(timeUtc.trim());
  if (!match) return null;
  return {
    hour: Number(match[1]),
    minute: Number(match[2])
  };
}

/**
 * Computes the next scheduled UTC occurrence on or strictly after `afterDate`
 * (when `inclusive` is true, returns an exact match at `afterDate`, otherwise strictly after).
 */
export function computeNextOccurrenceUtc(
  schedule: Pick<
    PamSchedule,
    'frequency' | 'daysOfWeek' | 'dayOfMonth' | 'startTimeUtc' | 'startsOn' | 'endsOn'
  >,
  afterDate: Date,
  inclusive = true
): string | null {
  const hm = parseUtcTimeHm(schedule.startTimeUtc);
  if (!hm) return null;

  const startsOnMs = Date.parse(schedule.startsOn);
  const endsOnMs = Date.parse(schedule.endsOn);
  if (!Number.isFinite(startsOnMs) || !Number.isFinite(endsOnMs) || endsOnMs <= startsOnMs) {
    return null;
  }

  const baseMs = Math.max(afterDate.getTime(), startsOnMs);
  if (baseMs > endsOnMs) return null;

  const cursor = new Date(baseMs);
  // Start checking from the UTC calendar date of cursor
  const startUtcDay = Date.UTC(
    cursor.getUTCFullYear(),
    cursor.getUTCMonth(),
    cursor.getUTCDate(),
    hm.hour,
    hm.minute,
    0,
    0
  );

  const allowedDays =
    schedule.frequency === 'WEEKLY'
      ? new Set(
          (schedule.daysOfWeek && schedule.daysOfWeek.length > 0 ? schedule.daysOfWeek : [1]).map(
            (d) => ((d % 7) + 7) % 7
          )
        )
      : null;

  const targetDom =
    schedule.frequency === 'MONTHLY'
      ? Math.max(1, Math.min(28, Math.floor(schedule.dayOfMonth || 1)))
      : null;

  // Scan up to 400 days ahead (covers any valid recurring span <= 365 days)
  const maxDaysToScan = 400;
  for (let offset = 0; offset <= maxDaysToScan; offset++) {
    const candidateMs = startUtcDay + offset * 24 * 60 * 60 * 1000;
    if (candidateMs > endsOnMs) {
      return null;
    }

    const passesLowerBound = inclusive ? candidateMs >= baseMs : candidateMs > baseMs;
    if (!passesLowerBound) {
      continue;
    }

    const candidate = new Date(candidateMs);
    if (schedule.frequency === 'DAILY') {
      return candidate.toISOString();
    }
    if (schedule.frequency === 'WEEKLY' && allowedDays?.has(candidate.getUTCDay())) {
      return candidate.toISOString();
    }
    if (schedule.frequency === 'MONTHLY' && candidate.getUTCDate() === targetDom) {
      return candidate.toISOString();
    }
  }

  return null;
}

export function classifyOrphanReasons(params: {
  hasActiveGrant: boolean;
  isPortalRegistered: boolean;
  directorySnapshot?: DirectoryAccountSnapshot | null;
  staleAccountDays: number;
  expiredWaiver?: boolean;
}): OrphanReason[] {
  const reasons: OrphanReason[] = [];

  if (!params.hasActiveGrant) {
    reasons.push('STANDING_BYPASS');
  }

  const snap = params.directorySnapshot;
  if (snap) {
    if (!snap.existsInDirectory || snap.suspended || snap.archived) {
      reasons.push('SUSPENDED_ACCOUNT');
    } else if (
      typeof snap.inactiveDays === 'number' &&
      snap.inactiveDays >= params.staleAccountDays
    ) {
      reasons.push('STALE_ACCOUNT');
    }
  }

  if (!params.isPortalRegistered) {
    reasons.push('UNMAPPED_IDENTITY');
  }

  if (params.expiredWaiver) {
    reasons.push('WAIVER_EXPIRED');
  }

  return reasons;
}

export function computeOrphanSeverity(
  reasons: OrphanReason[],
  policy?: GroupJitPolicy
): OrphanSeverity {
  if (reasons.includes('SUSPENDED_ACCOUNT')) {
    return 'CRITICAL';
  }
  const isTier0 = Boolean((policy?.requiredApprovals || 1) >= 2 || policy?.allowBreakGlass);
  if (reasons.includes('STANDING_BYPASS') && isTier0) {
    return 'CRITICAL';
  }
  if (reasons.includes('STANDING_BYPASS') || reasons.includes('WAIVER_EXPIRED')) {
    return 'HIGH';
  }
  return 'MEDIUM';
}

export function buildGovernancePack(
  config: AppConfig,
  spaces: SpaceConfig[],
  name = `${config.domain}-pam-pack`
): GovernancePack {
  const governance = normalizeGovernanceConfig(config.governance);
  return {
    apiVersion: 'gws-jit.pam/v1',
    kind: 'PamGovernancePack',
    metadata: {
      name,
      version: '1.0.0',
      complianceProfile: governance.complianceProfile,
      description: `Standardized Orphan Attestation & Scheduled PAM Governance Pack for ${config.domain}`,
      exportedAt: new Date().toISOString()
    },
    spec: {
      attestationIntervalDays: config.attestationIntervalDays ?? 90,
      eligibleAttributes: [...(config.eligibleAttributes || [])],
      governance: {
        ...governance,
        lastSweepAt: undefined
      },
      globalGroupPolicies: (config.groupPolicies || []).map((p) => ({
        groupEmail: p.groupEmail,
        requiredAttributes: [...(p.requiredAttributes || [])],
        ...(p.autoApproval !== undefined ? { autoApproval: p.autoApproval } : {}),
        ...(p.maxDurationMinutes !== undefined ? { maxDurationMinutes: p.maxDurationMinutes } : {}),
        ...(p.requiredApprovals !== undefined ? { requiredApprovals: p.requiredApprovals } : {}),
        ...(p.allowBreakGlass !== undefined ? { allowBreakGlass: p.allowBreakGlass } : {})
      })),
      spaces: spaces.map((s) => ({
        name: s.name,
        domain: s.domain,
        autoApproval: s.autoApproval,
        groupPolicies: (s.groupPolicies || []).map((p) => ({
          groupEmail: p.groupEmail,
          requiredAttributes: [...(p.requiredAttributes || [])],
          ...(p.autoApproval !== undefined ? { autoApproval: p.autoApproval } : {}),
          ...(p.maxDurationMinutes !== undefined
            ? { maxDurationMinutes: p.maxDurationMinutes }
            : {}),
          ...(p.requiredApprovals !== undefined ? { requiredApprovals: p.requiredApprovals } : {}),
          ...(p.allowBreakGlass !== undefined ? { allowBreakGlass: p.allowBreakGlass } : {})
        }))
      }))
    }
  };
}

export interface GovernancePackDiff {
  complianceProfileChanged: { from: ComplianceProfileId; to: ComplianceProfileId } | null;
  attestationIntervalChanged: { from: number; to: number } | null;
  addedAttributes: string[];
  removedAttributes: string[];
  addedGlobalPolicies: string[];
  updatedGlobalPolicies: string[];
  removedGlobalPolicies: string[];
  matchedSpaces: string[];
  unmatchedPackSpaces: string[];
}

export function diffGovernancePack(
  currentConfig: AppConfig,
  currentSpaces: SpaceConfig[],
  pack: GovernancePack
): GovernancePackDiff {
  const currentGov = normalizeGovernanceConfig(currentConfig.governance);
  const currentAttrs = new Set(currentConfig.eligibleAttributes || []);
  const nextAttrs = new Set(pack.spec.eligibleAttributes || []);

  const currentPolicies = new Map(
    (currentConfig.groupPolicies || []).map((p) => [p.groupEmail.toLowerCase(), p])
  );
  const nextPolicies = new Map(
    (pack.spec.globalGroupPolicies || []).map((p) => [p.groupEmail.toLowerCase(), p])
  );

  const addedGlobalPolicies: string[] = [];
  const updatedGlobalPolicies: string[] = [];
  const removedGlobalPolicies: string[] = [];

  for (const [email, nextP] of nextPolicies) {
    const existing = currentPolicies.get(email);
    if (!existing) {
      addedGlobalPolicies.push(nextP.groupEmail);
    } else if (
      JSON.stringify(existing.requiredAttributes || []) !==
        JSON.stringify(nextP.requiredAttributes || []) ||
      Boolean(existing.autoApproval) !== Boolean(nextP.autoApproval) ||
      (existing.maxDurationMinutes || 240) !== (nextP.maxDurationMinutes || 240) ||
      (existing.requiredApprovals || 1) !== (nextP.requiredApprovals || 1) ||
      Boolean(existing.allowBreakGlass) !== Boolean(nextP.allowBreakGlass)
    ) {
      updatedGlobalPolicies.push(nextP.groupEmail);
    }
  }
  for (const [email, existing] of currentPolicies) {
    if (!nextPolicies.has(email)) {
      removedGlobalPolicies.push(existing.groupEmail);
    }
  }

  const spaceDomains = new Set(currentSpaces.map((s) => s.domain.toLowerCase()));
  const matchedSpaces: string[] = [];
  const unmatchedPackSpaces: string[] = [];
  for (const ps of pack.spec.spaces || []) {
    if (spaceDomains.has(ps.domain.toLowerCase())) {
      matchedSpaces.push(ps.domain.toLowerCase());
    } else {
      unmatchedPackSpaces.push(ps.domain.toLowerCase());
    }
  }

  return {
    complianceProfileChanged:
      currentGov.complianceProfile !== pack.spec.governance.complianceProfile
        ? { from: currentGov.complianceProfile, to: pack.spec.governance.complianceProfile }
        : null,
    attestationIntervalChanged:
      (currentConfig.attestationIntervalDays ?? 90) !== pack.spec.attestationIntervalDays
        ? {
            from: currentConfig.attestationIntervalDays ?? 90,
            to: pack.spec.attestationIntervalDays
          }
        : null,
    addedAttributes: [...nextAttrs].filter((a) => !currentAttrs.has(a)),
    removedAttributes: [...currentAttrs].filter((a) => !nextAttrs.has(a)),
    addedGlobalPolicies,
    updatedGlobalPolicies,
    removedGlobalPolicies,
    matchedSpaces,
    unmatchedPackSpaces
  };
}

export function buildComplianceEvidenceBundle(params: {
  generatedBy: string;
  config: AppConfig;
  spaces: SpaceConfig[];
  campaigns: AttestationCampaign[];
  findings: OrphanFinding[];
  requests: JitRequest[];
  schedules: PamSchedule[];
  logs: AuditLog[];
}): ComplianceEvidenceBundle {
  const now = Date.now();
  const governance = normalizeGovernanceConfig(params.config.governance);

  const allPolicies: GroupJitPolicy[] = [
    ...(params.config.groupPolicies || []),
    ...params.spaces.flatMap((s) => s.groupPolicies || [])
  ];
  const overduePolicies = allPolicies.filter(
    (p) => p.attestationDueAt && Date.parse(p.attestationDueAt) < now
  ).length;

  const openFindings = params.findings.filter((f) => f.status === 'OPEN');
  const criticalOpenFindings = openFindings.filter((f) => f.severity === 'CRITICAL').length;
  const overdueSlaFindings = openFindings.filter((f) => Date.parse(f.slaDueAt) < now).length;
  const activeWaivers = params.findings.filter(
    (f) => f.status === 'WAIVED' && (!f.waivedUntil || Date.parse(f.waivedUntil) > now)
  ).length;
  const remediatedFindings = params.findings.filter(
    (f) => f.status === 'REMEDIATED' || f.status === 'AUTO_REMEDIATED'
  ).length;
  const convertedToScheduledPamCount = params.findings.filter(
    (f) => f.status === 'CONVERTED_TO_SCHEDULED_PAM'
  ).length;

  const scheduledGrants = params.requests.filter(
    (r) => r.grantType === 'SCHEDULED' || r.grantType === 'RECURRING_INSTANCE' || Boolean(r.scheduledStartAt)
  );
  const activeScheduledGrants = scheduledGrants.filter(
    (r) => r.status === 'SCHEDULED' || r.status === 'ACTIVE'
  ).length;
  const activeRecurringSchedules = params.schedules.filter((s) => s.status === 'ACTIVE').length;

  const payloadWithoutIntegrity: Omit<ComplianceEvidenceBundle, 'integrity'> = {
    schemaVersion: 'gws-jit.evidence/v1',
    generatedAt: new Date(now).toISOString(),
    generatedBy: params.generatedBy,
    domain: params.config.domain,
    complianceProfile: governance.complianceProfile,
    summary: {
      totalPolicies: allPolicies.length,
      overduePolicies,
      openOrphanFindings: openFindings.length,
      criticalOpenFindings,
      overdueSlaFindings,
      activeWaivers,
      remediatedFindings,
      convertedToScheduledPamCount,
      activeScheduledGrants,
      activeRecurringSchedules,
      totalCampaigns: params.campaigns.length,
      lastSweepAt: governance.lastSweepAt
    },
    governance,
    campaigns: params.campaigns.slice(0, 50),
    findings: params.findings,
    scheduledGrants: scheduledGrants.slice(0, 200),
    recurringSchedules: params.schedules,
    recentAuditLogs: params.logs.slice(0, 250)
  };

  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify(payloadWithoutIntegrity))
    .digest('hex');

  return {
    ...payloadWithoutIntegrity,
    integrity: {
      algorithm: 'SHA-256',
      digest
    }
  };
}
