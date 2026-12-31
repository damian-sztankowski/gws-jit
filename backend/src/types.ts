export interface JitApprovalEntry {
  approverEmail: string;
  approvedAt: string;
  note?: string;
}

export type JitRequestStatus =
  | 'PENDING'
  | 'APPROVED'
  | 'SCHEDULED'
  | 'DENIED'
  | 'ACTIVE'
  | 'EXPIRED'
  | 'REVOKED'
  | 'CANCELLED'
  | 'FAILED';

export type PamGrantType = 'IMMEDIATE' | 'SCHEDULED' | 'RECURRING_INSTANCE';

export interface JitRequest {
  id: string;
  requesterEmail: string;
  groupEmail: string;
  groupName: string;
  justification: string;
  ticketId?: string;
  isBreakGlass?: boolean;
  grantType?: PamGrantType;
  scheduledStartAt?: string;
  scheduledEndAt?: string;
  timeZone?: string;
  scheduleId?: string;
  sourceOrphanFindingId?: string;
  failureReason?: string;
  cancelledAt?: string;
  cancelledBy?: string;
  durationMinutes: number;
  requestedAt: string;
  status: JitRequestStatus;
  approverEmail?: string;
  approvedAt?: string;
  reviewNote?: string;
  approvals?: JitApprovalEntry[];
  requiredApprovals?: number;
  extendedCount?: number;
  activatedAt?: string;
  expiresAt?: string;
  revokedAt?: string;
  spaceId?: string; // Space ID this request belongs to
}

export type RecurrenceFrequency = 'DAILY' | 'WEEKLY' | 'MONTHLY';

export type PamScheduleStatus =
  | 'PENDING_APPROVAL'
  | 'ACTIVE'
  | 'PAUSED'
  | 'REVOKED'
  | 'EXPIRED';

export interface PamSchedule {
  id: string;
  name: string;
  requesterEmail: string;
  groupEmail: string;
  groupName: string;
  spaceId?: string;
  justification: string;
  ticketId?: string;
  frequency: RecurrenceFrequency;
  daysOfWeek?: number[]; // 0 (Sun) - 6 (Sat) for WEEKLY
  dayOfMonth?: number; // 1 - 28 for MONTHLY
  startTimeUtc: string; // HH:MM UTC
  timeZone: string; // IANA timezone for operator context
  durationMinutes: number;
  startsOn: string; // ISO-8601 UTC
  endsOn: string; // ISO-8601 UTC
  status: PamScheduleStatus;
  createdAt: string;
  createdBy: string;
  approvals?: JitApprovalEntry[];
  requiredApprovals?: number;
  approverEmail?: string;
  approvedAt?: string;
  reviewNote?: string;
  nextRunAt?: string;
  lastTriggeredAt?: string;
  lastGrantId?: string;
  occurrenceCount?: number;
  sourceOrphanFindingId?: string;
}

export type OrphanReason =
  | 'STANDING_BYPASS'
  | 'SUSPENDED_ACCOUNT'
  | 'STALE_ACCOUNT'
  | 'UNMAPPED_IDENTITY'
  | 'WAIVER_EXPIRED';

export type OrphanSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM';

export type OrphanFindingStatus =
  | 'OPEN'
  | 'WAIVED'
  | 'REMEDIATED'
  | 'AUTO_REMEDIATED'
  | 'CONVERTED_TO_SCHEDULED_PAM';

export interface DirectoryAccountSnapshot {
  email: string;
  existsInDirectory: boolean;
  suspended?: boolean;
  archived?: boolean;
  isAdmin?: boolean;
  lastLoginTime?: string;
  orgUnitPath?: string;
  inactiveDays?: number;
}

export interface OrphanFinding {
  id: string;
  campaignId: string;
  spaceId?: string;
  spaceName: string;
  groupEmail: string;
  groupName: string;
  memberEmail: string;
  reasons: OrphanReason[];
  severity: OrphanSeverity;
  status: OrphanFindingStatus;
  directorySnapshot?: DirectoryAccountSnapshot;
  detectedAt: string;
  lastSeenAt: string;
  slaDueAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  resolutionNote?: string;
  ticketId?: string;
  waivedUntil?: string;
  convertedGrantId?: string;
  convertedScheduleId?: string;
}

export interface AttestationCampaign {
  id: string;
  triggeredBy: string;
  triggerType: 'SCHEDULED' | 'MANUAL' | 'POLICY_CERTIFY';
  spaceId?: string;
  startedAt: string;
  completedAt: string;
  groupsScanned: number;
  membersInspected: number;
  directoryUserLookupActive: boolean;
  findingsOpened: number;
  findingsUpdated: number;
  autoRemediatedCount: number;
  waiversExpiredCount: number;
  status: 'COMPLETED' | 'PARTIAL_ERROR';
  errors?: string[];
}

export type ComplianceProfileId =
  | 'STANDARD'
  | 'SOC2_TYPE2'
  | 'ISO27001'
  | 'DORA_NIS2'
  | 'CUSTOM';

export interface OrphanAttestationConfig {
  complianceProfile: ComplianceProfileId;
  sweepIntervalHours: number;
  staleAccountDays: number;
  remediationGraceHours: number;
  autoRemediateSuspended: boolean;
  autoRemediateOverdueOrphans: boolean;
  maxWaiverDays: number;
  maxScheduledLeadDays: number;
  maxRecurringSpanDays: number;
  protectedPrincipals: string[];
  lastSweepAt?: string;
}

export interface WorkspaceGroup {
  email: string;
  name: string;
  description?: string;
}

export type UserRole = 'REQUESTER' | 'APPROVER' | 'ADMIN' | 'AUDITOR';

export interface User {
  email: string;
  name: string;
  role: UserRole;
  password?: string;
  attributes: string[]; // Dynamic ABAC attribute tags
  assignedSpaces?: string[]; // Spaces the user is assigned to
}

export interface GroupJitPolicy {
  groupEmail: string;
  requiredAttributes: string[]; // Dynamic ABAC attribute tags required
  autoApproval?: boolean;
  maxDurationMinutes?: number; // Optional per-group max TTL (default 240)
  requiredApprovals?: number; // Peer approval quorum (1 or 2, default 1)
  allowBreakGlass?: boolean; // Allow emergency break-glass 30m elevation
  lastCertifiedAt?: string; // ISO timestamp
  lastCertifiedBy?: string; // Admin email who certified it
  attestationDueAt?: string; // Calculated due date
}

export interface SpaceConfig {
  id: string;
  name: string;
  domain: string;
  adminEmail: string;
  serviceAccountEmail?: string; // Optional keyless SA email
  serviceAccountJson?: string; // Optional (falls back to global)
  hasServiceAccount?: boolean; // Redacted boolean indicator for API responses
  autoApproval: boolean;
  groupPolicies?: GroupJitPolicy[];
  webhookUrl?: string;
}

export interface AppConfig {
  mode: 'MOCK' | 'LIVE';
  domain: string;
  serviceAccountEmail?: string; // Optional keyless SA email
  serviceAccountJson?: string;
  adminEmail?: string;
  autoApproval: boolean;
  groupPolicies?: GroupJitPolicy[];
  eligibleGroupEmails?: string[]; // Kept for backward compatibility migrations
  spaces?: SpaceConfig[]; // Multi-tenant spaces
  webhookUrl?: string;
  eligibleAttributes?: string[]; // Configurable global system attribute tags
  attestationIntervalDays?: number; // Policy attestation interval in days
  governance?: OrphanAttestationConfig;
}

export interface AuditLog {
  id: string;
  timestamp: string;
  actor: string;
  action: string;
  details: string;
}

export interface GovernancePackSpaceSpec {
  name: string;
  domain: string;
  autoApproval: boolean;
  groupPolicies: GroupJitPolicy[];
}

export interface GovernancePack {
  apiVersion: 'gws-jit.pam/v1';
  kind: 'PamGovernancePack';
  metadata: {
    name: string;
    version: string;
    complianceProfile: ComplianceProfileId;
    description?: string;
    exportedAt?: string;
  };
  spec: {
    attestationIntervalDays: number;
    eligibleAttributes: string[];
    governance: OrphanAttestationConfig;
    globalGroupPolicies: GroupJitPolicy[];
    spaces?: GovernancePackSpaceSpec[];
  };
}

export interface ComplianceEvidenceBundle {
  schemaVersion: 'gws-jit.evidence/v1';
  generatedAt: string;
  generatedBy: string;
  domain: string;
  complianceProfile: ComplianceProfileId;
  summary: {
    totalPolicies: number;
    overduePolicies: number;
    openOrphanFindings: number;
    criticalOpenFindings: number;
    overdueSlaFindings: number;
    activeWaivers: number;
    remediatedFindings: number;
    convertedToScheduledPamCount: number;
    activeScheduledGrants: number;
    activeRecurringSchedules: number;
    totalCampaigns: number;
    lastSweepAt?: string;
  };
  governance: OrphanAttestationConfig;
  campaigns: AttestationCampaign[];
  findings: OrphanFinding[];
  scheduledGrants: JitRequest[];
  recurringSchedules: PamSchedule[];
  recentAuditLogs: AuditLog[];
  integrity: {
    algorithm: 'SHA-256';
    digest: string;
  };
}
