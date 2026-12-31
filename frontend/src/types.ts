export type UserRole = 'REQUESTER' | 'APPROVER' | 'ADMIN' | 'AUDITOR';

export interface User {
  email: string;
  name: string;
  role: UserRole;
  password?: string;
  attributes: string[]; // Dynamic ABAC attribute tags
  assignedSpaces?: string[]; // Spaces the user is assigned to
}

export interface JitApprovalEntry {
  approverEmail: string;
  approvedAt: string;
  note?: string;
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
  daysOfWeek?: number[];
  dayOfMonth?: number;
  startTimeUtc: string;
  timeZone: string;
  durationMinutes: number;
  startsOn: string;
  endsOn: string;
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
  protectedPrincipals?: string[];
  lastSweepAt?: string;
}

export interface CompliancePreset {
  id: Exclude<ComplianceProfileId, 'CUSTOM'>;
  name: string;
  description: string;
  attestationIntervalDays: number;
  governance: Omit<OrphanAttestationConfig, 'lastSweepAt'>;
}

export interface WorkspaceGroup {
  email: string;
  name: string;
  description?: string;
}

export interface SpaceConfig {
  id: string;
  name: string;
  domain: string;
  adminEmail: string;
  serviceAccountEmail?: string;
  serviceAccountJson?: string;
  hasServiceAccount?: boolean;
  autoApproval: boolean;
  groupPolicies?: GroupJitPolicy[];
  webhookUrl?: string;
}

export interface AppConfig {
  mode: 'MOCK' | 'LIVE';
  domain: string;
  serviceAccountEmail?: string;
  serviceAccountJson?: string;
  adminEmail?: string;
  autoApproval: boolean;
  hasServiceAccount?: boolean;
  groupPolicies?: GroupJitPolicy[];
  eligibleGroupEmails?: string[];
  spaces?: SpaceConfig[];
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
