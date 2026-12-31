import { useState, useEffect, useMemo } from 'react';
import {
  ShieldAlert,
  Play,
  Download,
  FileJson,
  CalendarClock,
  Trash2,
  ClipboardCheck,
  Loader2,
  Search,
  AlertTriangle,
  Package
} from 'lucide-react';
import {
  AttestationCampaign,
  OrphanAttestationConfig,
  OrphanFinding,
  RecurrenceFrequency,
  User
} from '../types.ts';
import { getAuthHeaders } from '../api.ts';
import {
  formatRelativeDuration,
  formatTimestampInZone,
  getBrowserTimeZone,
  getDefaultFutureDateTimeInputs,
  getTimeZoneOptions,
  resolveZonedWallClockToUtc
} from '../time.ts';
import { ConfirmDialog, Modal } from './Modal.tsx';

interface AttestationProps {
  currentUser: User;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
  onStateChanged: () => void;
  refreshTrigger?: number;
}

interface AttestationOverviewResponse {
  summary: {
    complianceProfile: string;
    openFindings: number;
    criticalOpen: number;
    highOpen: number;
    overdueSla: number;
    activeWaivers: number;
    remediatedCount: number;
    convertedToPamCount: number;
    scheduledGrantsPendingOrActive: number;
    activeRecurringSchedules: number;
    totalPolicies: number;
    lastSweepAt?: string;
  };
  governance: OrphanAttestationConfig;
  findings: OrphanFinding[];
  campaigns: AttestationCampaign[];
}

const REASON_LABELS: Record<string, string> = {
  STANDING_BYPASS: 'Standing bypass',
  SUSPENDED_ACCOUNT: 'Suspended / archived',
  STALE_ACCOUNT: 'Stale account',
  UNMAPPED_IDENTITY: 'Unmapped identity',
  WAIVER_EXPIRED: 'Waiver expired'
};

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function formatDateOffset(days: number): string {
  const d = new Date(Date.now() + days * 86400 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export default function Attestation({
  currentUser,
  showToast,
  onStateChanged,
  refreshTrigger = 0
}: AttestationProps) {
  const [overview, setOverview] = useState<AttestationOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [sweeping, setSweeping] = useState(false);

  const [statusFilter, setStatusFilter] = useState<'ALL' | 'OPEN' | 'WAIVED' | 'CONVERTED_TO_SCHEDULED_PAM' | 'REMEDIATED'>('ALL');
  const [severityFilter, setSeverityFilter] = useState<'ALL' | 'CRITICAL' | 'HIGH' | 'MEDIUM'>('ALL');
  const [query, setQuery] = useState('');

  // Action modals
  const [remediateTarget, setRemediateTarget] = useState<OrphanFinding | null>(null);
  const [waiveTarget, setWaiveTarget] = useState<OrphanFinding | null>(null);
  const [waiveDays, setWaiveDays] = useState(14);
  const [waiveTicket, setWaiveTicket] = useState('');
  const [waiveJustification, setWaiveJustification] = useState('');

  const [convertTarget, setConvertTarget] = useState<OrphanFinding | null>(null);
  const [convertMode, setConvertMode] = useState<'ONE_TIME' | 'RECURRING'>('ONE_TIME');
  const defaultFuture = useMemo(() => getDefaultFutureDateTimeInputs(2), []);
  const [convertDate, setConvertDate] = useState(defaultFuture.date);
  const [convertTime, setConvertTime] = useState(defaultFuture.time);
  const [convertTz, setConvertTz] = useState(getBrowserTimeZone);
  const [convertDuration, setConvertDuration] = useState(60);
  const [convertSchedName, setConvertSchedName] = useState('');
  const [convertFreq, setConvertFreq] = useState<RecurrenceFrequency>('WEEKLY');
  const [convertWeekdays, setConvertWeekdays] = useState<number[]>([0]);
  const [convertDom, setConvertDom] = useState(1);
  const [convertStartTimeUtc, setConvertStartTimeUtc] = useState('02:00');
  const [convertStartsOn, setConvertStartsOn] = useState(() => formatDateOffset(0));
  const [convertEndsOn, setConvertEndsOn] = useState(() => formatDateOffset(30));
  const [convertTicket, setConvertTicket] = useState('');
  const [convertJust, setConvertJust] = useState('');
  const [actionBusy, setActionBusy] = useState(false);

  // Governance Pack modal
  const [packModalOpen, setPackModalOpen] = useState(false);
  const [packJsonText, setPackJsonText] = useState('');
  const [packDiffPreview, setPackDiffPreview] = useState<Record<string, unknown> | null>(null);
  const [packBusy, setPackBusy] = useState(false);

  const timeZoneOptions = useMemo(() => getTimeZoneOptions(), []);
  const isAdmin = currentUser.role === 'ADMIN';

  const loadOverview = async () => {
    try {
      const res = await fetch('/api/attestation/overview', { headers: getAuthHeaders() });
      if (res.ok) {
        setOverview(await res.json());
      } else {
        showToast('Failed to load attestation overview.', 'error');
      }
    } catch {
      showToast('Failed to reach server.', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadOverview();
  }, [refreshTrigger]);

  const handleRunSweep = async () => {
    setSweeping(true);
    try {
      const res = await fetch('/api/attestation/sweep', {
        method: 'POST',
        headers: getAuthHeaders(true),
        body: JSON.stringify({})
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(
          `Sweep complete: ${data.campaign.groupsScanned} groups scanned, ${data.campaign.findingsOpened} new finding(s), ${data.campaign.autoRemediatedCount} auto-remediated.`,
          'success'
        );
        await loadOverview();
        onStateChanged();
      } else {
        showToast(data.error || 'Attestation sweep failed.', 'error');
      }
    } catch {
      showToast('Server error running sweep.', 'error');
    } finally {
      setSweeping(false);
    }
  };

  const handleDownloadEvidence = async (format: 'json' | 'csv') => {
    try {
      showToast(`Generating compliance evidence (${format.toUpperCase()})...`, 'info');
      const res = await fetch(`/api/governance/evidence?format=${format}`, {
        headers: getAuthHeaders()
      });
      if (!res.ok) {
        showToast('Failed to export compliance evidence.', 'error');
        return;
      }
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download =
        format === 'json'
          ? `gws-jit-compliance-evidence-${new Date().toISOString().slice(0, 10)}.json`
          : `gws-jit-orphan-attestation-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
      showToast(`Exported ${format.toUpperCase()} evidence.`, 'success');
    } catch {
      showToast('Error downloading compliance evidence.', 'error');
    }
  };

  const handleRemediate = async () => {
    if (!remediateTarget) return;
    setActionBusy(true);
    try {
      const res = await fetch(`/api/attestation/findings/${remediateTarget.id}/remediate`, {
        method: 'POST',
        headers: getAuthHeaders(true),
        body: JSON.stringify({ note: 'Remediated via Orphan Attestation Hub' })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(`Removed ${remediateTarget.memberEmail} from ${remediateTarget.groupEmail}.`, 'success');
        setRemediateTarget(null);
        await loadOverview();
        onStateChanged();
      } else {
        showToast(data.error || 'Remediation failed.', 'error');
      }
    } catch {
      showToast('Server error during remediation.', 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const handleSubmitWaiver = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!waiveTarget) return;
    setActionBusy(true);
    try {
      const waivedUntil = new Date(Date.now() + waiveDays * 86400 * 1000).toISOString();
      const res = await fetch(`/api/attestation/findings/${waiveTarget.id}/waive`, {
        method: 'POST',
        headers: getAuthHeaders(true),
        body: JSON.stringify({
          waivedUntil,
          justification: waiveJustification.trim(),
          ticketId: waiveTicket.trim() || undefined
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(`Waiver certified for ${waiveDays} days.`, 'success');
        setWaiveTarget(null);
        setWaiveJustification('');
        setWaiveTicket('');
        await loadOverview();
        onStateChanged();
      } else {
        showToast(data.error || 'Failed to record waiver.', 'error');
      }
    } catch {
      showToast('Server error certifying waiver.', 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const openConvertModal = (f: OrphanFinding) => {
    setConvertTarget(f);
    setConvertMode('ONE_TIME');
    setConvertSchedName(`Scheduled PAM (${f.memberEmail.split('@')[0]})`);
    setConvertTicket(f.ticketId || '');
    setConvertJust(
      `Replacing direct standing membership in ${f.groupEmail} with governed scheduled PAM window.`
    );
  };

  const handleSubmitConvert = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!convertTarget) return;
    setActionBusy(true);
    try {
      let body: Record<string, unknown>;
      if (convertMode === 'ONE_TIME') {
        const resolved = resolveZonedWallClockToUtc(convertDate, convertTime, convertTz);
        if (!resolved) {
          showToast('Invalid scheduled date/time.', 'error');
          setActionBusy(false);
          return;
        }
        body = {
          mode: 'ONE_TIME',
          scheduledStartAt: resolved.utcIso,
          durationMinutes: convertDuration,
          timeZone: convertTz,
          justification: convertJust.trim(),
          ticketId: convertTicket.trim() || undefined
        };
      } else {
        if (convertFreq === 'WEEKLY' && convertWeekdays.length === 0) {
          showToast('Select at least one weekday.', 'error');
          setActionBusy(false);
          return;
        }
        body = {
          mode: 'RECURRING',
          name: convertSchedName.trim(),
          frequency: convertFreq,
          daysOfWeek: convertFreq === 'WEEKLY' ? convertWeekdays : undefined,
          dayOfMonth: convertFreq === 'MONTHLY' ? convertDom : undefined,
          startTimeUtc: convertStartTimeUtc,
          timeZone: convertTz,
          durationMinutes: convertDuration,
          startsOn: new Date(`${convertStartsOn}T00:00:00.000Z`).toISOString(),
          endsOn: new Date(`${convertEndsOn}T23:59:59.000Z`).toISOString(),
          justification: convertJust.trim(),
          ticketId: convertTicket.trim() || undefined
        };
      }

      const res = await fetch(`/api/attestation/findings/${convertTarget.id}/convert-to-pam`, {
        method: 'POST',
        headers: getAuthHeaders(true),
        body: JSON.stringify(body)
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(
          convertMode === 'ONE_TIME'
            ? 'Standing access revoked and replaced with a Scheduled PAM Grant.'
            : 'Standing access revoked and replaced with a Recurring PAM Schedule.',
          'success'
        );
        setConvertTarget(null);
        await loadOverview();
        onStateChanged();
      } else {
        showToast(data.error || 'Conversion to scheduled PAM failed.', 'error');
      }
    } catch {
      showToast('Server error during conversion.', 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const openGovernancePackModal = async () => {
    setPackModalOpen(true);
    setPackDiffPreview(null);
    setPackBusy(true);
    try {
      const res = await fetch('/api/governance/pack', { headers: getAuthHeaders() });
      if (res.ok) {
        const pack = await res.json();
        setPackJsonText(JSON.stringify(pack, null, 2));
      }
    } catch {
      showToast('Failed to load active Governance Pack.', 'error');
    } finally {
      setPackBusy(false);
    }
  };

  const applyOrPreviewPack = async (dryRun: boolean) => {
    setPackBusy(true);
    try {
      const parsedPack = JSON.parse(packJsonText);
      const res = await fetch('/api/governance/pack/apply', {
        method: 'POST',
        headers: getAuthHeaders(true),
        body: JSON.stringify({ pack: parsedPack, dryRun })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (dryRun) {
          setPackDiffPreview(data.diff);
          showToast('Dry-run validation succeeded.', 'info');
        } else {
          showToast(`Governance Pack applied (${data.complianceProfile}).`, 'success');
          setPackModalOpen(false);
          await loadOverview();
          onStateChanged();
        }
      } else {
        showToast(data.error || 'Governance Pack validation failed.', 'error');
      }
    } catch {
      showToast('Invalid JSON syntax in Governance Pack.', 'error');
    } finally {
      setPackBusy(false);
    }
  };

  if (loading) {
    return (
      <section className="surface-card">
        <div className="empty-state">
          <Loader2 size={18} className="spin" />
          <span>Loading orphan attestation telemetry...</span>
        </div>
      </section>
    );
  }

  const summary = overview?.summary;
  const findings = overview?.findings || [];
  const campaigns = overview?.campaigns || [];
  const maxWaiverDays = overview?.governance?.maxWaiverDays || 90;

  const filteredFindings = findings.filter((f) => {
    if (statusFilter !== 'ALL') {
      if (statusFilter === 'REMEDIATED') {
        if (f.status !== 'REMEDIATED' && f.status !== 'AUTO_REMEDIATED') return false;
      } else if (f.status !== statusFilter) {
        return false;
      }
    }
    if (severityFilter !== 'ALL' && f.severity !== severityFilter) return false;
    if (query.trim()) {
      const q = query.toLowerCase();
      return (
        f.memberEmail.toLowerCase().includes(q) ||
        f.groupEmail.toLowerCase().includes(q) ||
        f.spaceName.toLowerCase().includes(q) ||
        f.reasons.some((r) => r.toLowerCase().includes(q))
      );
    }
    return true;
  });

  const severityPill = (sev: OrphanFinding['severity']) => {
    if (sev === 'CRITICAL') return 'pill-critical';
    if (sev === 'HIGH') return 'pill-denied';
    return 'pill-pending';
  };

  const findingStatusPill = (st: OrphanFinding['status']) => {
    switch (st) {
      case 'OPEN':
        return 'pill-denied';
      case 'WAIVED':
        return 'pill-pending';
      case 'CONVERTED_TO_SCHEDULED_PAM':
        return 'pill-scheduled';
      default:
        return 'pill-active';
    }
  };

  return (
    <div className="stack-lg">
      {/* Clean Single-Line Attestation Summary */}
      <div className="summary-bar" aria-label="Attestation summary">
        <span className="summary-item">
          <span className={`dot ${(summary?.openFindings || 0) > 0 ? 'dot--red' : 'dot--green'}`} />
          <strong>{summary?.openFindings || 0}</strong> open findings
          {(summary?.criticalOpen || 0) > 0 && ` (${summary?.criticalOpen} critical)`}
        </span>
        <span className="summary-item">
          <span className={`dot ${(summary?.overdueSla || 0) > 0 ? 'dot--amber' : 'dot--neutral'}`} />
          <strong>{summary?.overdueSla || 0}</strong> overdue SLA
        </span>
        <span className="summary-item">
          <strong>{summary?.convertedToPamCount || 0}</strong> converted to PAM
        </span>
        <span className="summary-item">
          Profile: <strong>{summary?.complianceProfile || 'STANDARD'}</strong>
        </span>
        {summary?.lastSweepAt && (
          <span className="summary-item text-muted">
            Last scan: {formatTimestampInZone(summary.lastSweepAt)}
          </span>
        )}
      </div>

      {/* Main Orphan Findings Panel */}
      <section className="surface-card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <ShieldAlert size={16} />
              Orphaned accounts
            </h2>
            <p className="card-subtitle">
              Direct group members without an active PAM grant, suspended accounts, and expired waivers
            </p>
          </div>

          <div className="page-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => handleDownloadEvidence('json')}
              title="Download SHA-256 verifiable Compliance Evidence Bundle"
            >
              <FileJson size={14} />
              Evidence JSON
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => handleDownloadEvidence('csv')}
            >
              <Download size={14} />
              Export CSV
            </button>
            {isAdmin && (
              <>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={openGovernancePackModal}
                >
                  <Package size={14} />
                  Governance pack
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={sweeping}
                  onClick={handleRunSweep}
                >
                  {sweeping ? <Loader2 size={14} className="spin" /> : <Play size={14} />}
                  Run scan
                </button>
              </>
            )}
          </div>
        </div>

        {/* Filter Bar */}
        <div
          className="card-header"
          style={{ background: 'var(--bg-canvas)', padding: '0.8rem 1.35rem' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
            <div className="input-wrap" style={{ width: '260px' }}>
              <Search size={15} className="input-icon" />
              <input
                type="text"
                className="input input--with-icon"
                placeholder="Search account, group, or reason..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>

            <div className="segmented" role="group" aria-label="Filter by status">
              {(
                [
                  ['ALL', 'All'],
                  ['OPEN', 'Open'],
                  ['WAIVED', 'Waived'],
                  ['CONVERTED_TO_SCHEDULED_PAM', 'Converted'],
                  ['REMEDIATED', 'Remediated']
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  className={`segmented-btn ${statusFilter === val ? 'active' : ''}`}
                  onClick={() => setStatusFilter(val)}
                >
                  {label}
                </button>
              ))}
            </div>

            <select
              aria-label="Filter by severity"
              className="select-inline"
              value={severityFilter}
              onChange={(e) =>
                setSeverityFilter(e.target.value as 'ALL' | 'CRITICAL' | 'HIGH' | 'MEDIUM')
              }
            >
              <option value="ALL">All severities</option>
              <option value="CRITICAL">Critical</option>
              <option value="HIGH">High</option>
              <option value="MEDIUM">Medium</option>
            </select>
          </div>
          <span className="field-hint tabular">{filteredFindings.length} shown</span>
        </div>

        {filteredFindings.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-title">
              {findings.length === 0
                ? 'No findings recorded yet'
                : 'No findings match your filters'}
            </div>
            <span>
              {findings.length === 0
                ? 'Run a scan to check Google Workspace groups against active PAM grants.'
                : 'Adjust the status, severity, or search filter.'}
            </span>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Account</th>
                  <th scope="col">Group</th>
                  <th scope="col">Issue</th>
                  <th scope="col">Status &amp; SLA</th>
                  {isAdmin && (
                    <th scope="col" style={{ textAlign: 'right' }}>
                      Actions
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {filteredFindings.map((f) => {
                  const isSuspended = f.reasons.includes('SUSPENDED_ACCOUNT');
                  const slaDiffMs = Date.parse(f.slaDueAt) - Date.now();
                  const slaOverdue = f.status === 'OPEN' && slaDiffMs <= 0;

                  const dirNotes: string[] = [];
                  if (f.directorySnapshot) {
                    if (!f.directorySnapshot.existsInDirectory) dirNotes.push('Missing in directory');
                    if (f.directorySnapshot.suspended) dirNotes.push('Suspended');
                    if (f.directorySnapshot.archived) dirNotes.push('Archived');
                    if (
                      typeof f.directorySnapshot.inactiveDays === 'number' &&
                      f.directorySnapshot.inactiveDays >= 30
                    ) {
                      dirNotes.push(`Inactive ${f.directorySnapshot.inactiveDays}d`);
                    }
                    if (f.directorySnapshot.orgUnitPath) dirNotes.push(f.directorySnapshot.orgUnitPath);
                  } else {
                    dirNotes.push('Group-only check');
                  }

                  return (
                    <tr key={f.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{f.memberEmail}</div>
                        <div className="finding-sub">{dirNotes.join(' · ')}</div>
                      </td>

                      <td>
                        <div>{f.groupEmail}</div>
                        <div className="finding-sub">{f.spaceName}</div>
                      </td>

                      <td>
                        <span className={`pill ${severityPill(f.severity)}`}>
                          {f.severity.charAt(0) + f.severity.slice(1).toLowerCase()}
                        </span>
                        <div className="finding-sub">
                          {f.reasons.map((r) => REASON_LABELS[r] || r).join(', ')}
                        </div>
                      </td>

                      <td className="tabular">
                        <span className={`pill ${findingStatusPill(f.status)}`}>
                          {f.status
                            .replace(/_/g, ' ')
                            .toLowerCase()
                            .replace(/^\w/, (c) => c.toUpperCase())}
                        </span>
                        {f.status === 'OPEN' && (
                          <div
                            className="finding-sub"
                            style={{ color: slaOverdue ? 'var(--red-fg)' : undefined }}
                          >
                            {slaOverdue
                              ? `Overdue by ${formatRelativeDuration(-slaDiffMs)}`
                              : `Due in ${formatRelativeDuration(slaDiffMs)}`}
                          </div>
                        )}
                        {f.status === 'WAIVED' && f.waivedUntil && (
                          <div className="finding-sub">Expires {f.waivedUntil.slice(0, 10)}</div>
                        )}
                        {f.resolutionNote && f.status !== 'OPEN' && (
                          <div className="finding-sub" style={{ maxWidth: '240px' }}>
                            {f.resolutionNote}
                          </div>
                        )}
                      </td>

                      {isAdmin && (
                        <td style={{ textAlign: 'right' }}>
                          {f.status === 'OPEN' || f.status === 'WAIVED' ? (
                            <div
                              style={{
                                display: 'inline-flex',
                                gap: '0.35rem',
                                flexWrap: 'wrap',
                                justifyContent: 'flex-end'
                              }}
                            >
                              {!isSuspended && (
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  onClick={() => openConvertModal(f)}
                                  title="Revoke standing access and replace with a scheduled PAM grant"
                                >
                                  <CalendarClock size={13} />
                                  Convert to PAM
                                </button>
                              )}
                              {f.status === 'OPEN' && !isSuspended && (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => {
                                    setWaiveTarget(f);
                                    setWaiveDays(Math.min(14, maxWaiverDays));
                                    setWaiveTicket('');
                                    setWaiveJustification('');
                                  }}
                                >
                                  <ClipboardCheck size={13} />
                                  Waive
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                onClick={() => setRemediateTarget(f)}
                              >
                                <Trash2 size={13} />
                                Remove
                              </button>
                            </div>
                          ) : (
                            <span className="text-muted" style={{ fontSize: '0.82rem' }}>
                              {f.convertedGrantId || f.convertedScheduleId || f.resolvedBy || 'Closed'}
                            </span>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Attestation Campaigns History */}
      <section className="surface-card">
        <div className="card-header">
          <div>
            <h3 className="card-title">Recent attestation scans</h3>
            <p className="card-subtitle">
              History of scheduled and manual orphan checks
            </p>
          </div>
          <span className="pill pill-neutral tabular">{campaigns.length} recent</span>
        </div>

        {campaigns.length === 0 ? (
          <div className="empty-state">
            <span>No attestation scans have run yet.</span>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Completed</th>
                  <th scope="col">Triggered by</th>
                  <th scope="col">Coverage</th>
                  <th scope="col">Results</th>
                  <th scope="col">Directory lookup</th>
                </tr>
              </thead>
              <tbody>
                {campaigns.map((c) => (
                  <tr key={c.id}>
                    <td className="text-muted tabular">
                      {formatTimestampInZone(c.completedAt)}
                    </td>
                    <td>
                      <div>{c.triggeredBy}</div>
                      <div className="finding-sub">{c.triggerType.replace(/_/g, ' ').toLowerCase()}</div>
                    </td>
                    <td className="tabular">
                      {c.groupsScanned} groups · {c.membersInspected} members
                    </td>
                    <td className="tabular">
                      {c.findingsOpened} new · {c.findingsUpdated} updated ·{' '}
                      {c.autoRemediatedCount} auto-removed
                      {c.waiversExpiredCount > 0 ? ` · ${c.waiversExpiredCount} expired waivers` : ''}
                    </td>
                    <td>
                      <span
                        className={`pill ${c.directoryUserLookupActive ? 'pill-active' : 'pill-pending'}`}
                      >
                        {c.directoryUserLookupActive ? 'User & group' : 'Group only'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Convert Orphan Finding -> Scheduled PAM Modal */}
      <Modal
        open={Boolean(convertTarget)}
        onClose={() => setConvertTarget(null)}
        title="Convert orphan to Scheduled PAM"
        description={
          convertTarget
            ? `Immediately revokes standing membership for ${convertTarget.memberEmail} in ${convertTarget.groupEmail} and replaces it with a scheduled grant.`
            : undefined
        }
        maxWidth="540px"
        footer={
          <>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setConvertTarget(null)}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="convert-orphan-form"
              className="btn btn-primary"
              disabled={actionBusy || !convertJust.trim()}
            >
              {actionBusy ? (
                <>
                  <Loader2 size={13} className="spin" />
                  Converting...
                </>
              ) : (
                <>
                  <CalendarClock size={13} />
                  Revoke standing & schedule PAM
                </>
              )}
            </button>
          </>
        }
      >
        {convertTarget && (
          <form id="convert-orphan-form" onSubmit={handleSubmitConvert} className="stack-md">
            <div className="callout callout--warn">
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>
                Submitting immediately removes <strong className="text-mono">{convertTarget.memberEmail}</strong> from{' '}
                <strong className="text-mono">{convertTarget.groupEmail}</strong> and provisions access only during the approved window below.
              </span>
            </div>

            <div className="segmented segmented--full" role="group" aria-label="Replacement PAM type">
              <button
                type="button"
                className={`segmented-btn ${convertMode === 'ONE_TIME' ? 'active' : ''}`}
                onClick={() => setConvertMode('ONE_TIME')}
              >
                One-time scheduled grant
              </button>
              <button
                type="button"
                className={`segmented-btn ${convertMode === 'RECURRING' ? 'active' : ''}`}
                onClick={() => setConvertMode('RECURRING')}
              >
                Recurring PAM schedule
              </button>
            </div>

            {convertMode === 'ONE_TIME' ? (
              <>
                <div className="gov-grid">
                  <div className="field">
                    <label htmlFor="conv-date" className="field-label">
                      Start date
                    </label>
                    <input
                      id="conv-date"
                      type="date"
                      className="input tabular"
                      value={convertDate}
                      onChange={(e) => setConvertDate(e.target.value)}
                      required
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="conv-time" className="field-label">
                      Start time
                    </label>
                    <input
                      id="conv-time"
                      type="time"
                      className="input tabular"
                      value={convertTime}
                      onChange={(e) => setConvertTime(e.target.value)}
                      required
                    />
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="field">
                  <label htmlFor="conv-name" className="field-label">
                    Schedule name
                  </label>
                  <input
                    id="conv-name"
                    type="text"
                    className="input"
                    value={convertSchedName}
                    onChange={(e) => setConvertSchedName(e.target.value)}
                    required
                  />
                </div>
                <div className="segmented segmented--full">
                  {(['DAILY', 'WEEKLY', 'MONTHLY'] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      className={`segmented-btn ${convertFreq === f ? 'active' : ''}`}
                      onClick={() => setConvertFreq(f)}
                    >
                      {f.charAt(0) + f.slice(1).toLowerCase()}
                    </button>
                  ))}
                </div>
                {convertFreq === 'WEEKLY' && (
                  <div className="weekday-grid">
                    {WEEKDAY_LABELS.map((label, idx) => {
                      const active = convertWeekdays.includes(idx);
                      return (
                        <label
                          key={label}
                          className={`weekday-chip ${active ? 'weekday-chip--active' : ''}`}
                        >
                          <input
                            type="checkbox"
                            checked={active}
                            onChange={() =>
                              setConvertWeekdays((prev) =>
                                prev.includes(idx)
                                  ? prev.filter((d) => d !== idx)
                                  : [...prev, idx].sort()
                              )
                            }
                          />
                          {label}
                        </label>
                      );
                    })}
                  </div>
                )}
                {convertFreq === 'MONTHLY' && (
                  <div className="field" style={{ maxWidth: '160px' }}>
                    <label htmlFor="conv-dom" className="field-label">
                      Day of month (1–28)
                    </label>
                    <input
                      id="conv-dom"
                      type="number"
                      min={1}
                      max={28}
                      className="input tabular"
                      value={convertDom}
                      onChange={(e) => setConvertDom(Number(e.target.value))}
                    />
                  </div>
                )}
                <div className="gov-grid">
                  <div className="field">
                    <label htmlFor="conv-utc" className="field-label">
                      Start time (UTC)
                    </label>
                    <input
                      id="conv-utc"
                      type="time"
                      className="input tabular"
                      value={convertStartTimeUtc}
                      onChange={(e) => setConvertStartTimeUtc(e.target.value)}
                      required
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="conv-starts" className="field-label">
                      Starts on
                    </label>
                    <input
                      id="conv-starts"
                      type="date"
                      className="input tabular"
                      value={convertStartsOn}
                      onChange={(e) => setConvertStartsOn(e.target.value)}
                      required
                    />
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="conv-ends" className="field-label">
                    Valid until
                  </label>
                  <input
                    id="conv-ends"
                    type="date"
                    className="input tabular"
                    value={convertEndsOn}
                    onChange={(e) => setConvertEndsOn(e.target.value)}
                    required
                  />
                </div>
              </>
            )}

            <div className="gov-grid">
              <div className="field">
                <label htmlFor="conv-dur" className="field-label">
                  Window duration
                </label>
                <select
                  id="conv-dur"
                  className="select tabular"
                  value={convertDuration}
                  onChange={(e) => setConvertDuration(Number(e.target.value))}
                >
                  <option value={30}>30 minutes</option>
                  <option value={60}>1 hour</option>
                  <option value={120}>2 hours</option>
                  <option value={240}>4 hours</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="conv-tz" className="field-label">
                  Time zone
                </label>
                <select
                  id="conv-tz"
                  className="select"
                  value={convertTz}
                  onChange={(e) => setConvertTz(e.target.value)}
                >
                  {timeZoneOptions.map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="field">
              <label htmlFor="conv-ticket" className="field-label">
                Change / Ticket ID
              </label>
              <input
                id="conv-ticket"
                type="text"
                className="input text-mono"
                placeholder="CHG-4410"
                value={convertTicket}
                onChange={(e) => setConvertTicket(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="conv-just" className="field-label">
                Audit justification
              </label>
              <textarea
                id="conv-just"
                className="textarea"
                rows={2}
                value={convertJust}
                onChange={(e) => setConvertJust(e.target.value)}
                required
              />
            </div>
          </form>
        )}
      </Modal>

      {/* Time-Bound Waiver Modal */}
      <Modal
        open={Boolean(waiveTarget)}
        onClose={() => setWaiveTarget(null)}
        title="Certify time-bound waiver"
        description={
          waiveTarget
            ? `Attest exception for ${waiveTarget.memberEmail} in ${waiveTarget.groupEmail} (max ${maxWaiverDays} days)`
            : undefined
        }
        maxWidth="460px"
        footer={
          <>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setWaiveTarget(null)}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="waive-orphan-form"
              className="btn btn-primary"
              disabled={actionBusy || waiveJustification.trim().length < 5}
            >
              Certify waiver
            </button>
          </>
        }
      >
        {waiveTarget && (
          <form id="waive-orphan-form" onSubmit={handleSubmitWaiver} className="stack-md">
            <div className="gov-grid">
              <div className="field">
                <label htmlFor="waive-days" className="field-label">
                  Waiver duration (days)
                </label>
                <input
                  id="waive-days"
                  type="number"
                  min={1}
                  max={maxWaiverDays}
                  className="input tabular"
                  value={waiveDays}
                  onChange={(e) => setWaiveDays(Number(e.target.value))}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="waive-ticket" className="field-label">
                  Exception ticket ID
                </label>
                <input
                  id="waive-ticket"
                  type="text"
                  className="input text-mono"
                  placeholder="SEC-819"
                  value={waiveTicket}
                  onChange={(e) => setWaiveTicket(e.target.value)}
                />
              </div>
            </div>

            <div className="field">
              <label htmlFor="waive-just" className="field-label">
                Attestation justification
              </label>
              <textarea
                id="waive-just"
                className="textarea"
                rows={3}
                placeholder="Document why temporary standing membership is accepted until expiry..."
                value={waiveJustification}
                onChange={(e) => setWaiveJustification(e.target.value)}
                required
              />
            </div>
          </form>
        )}
      </Modal>

      {/* Governance Pack Policy-as-Code Modal */}
      <Modal
        open={packModalOpen}
        onClose={() => setPackModalOpen(false)}
        title="Standardized PAM Governance Pack"
        description="Declarative Policy-as-Code (gws-jit.pam/v1) combining orphan attestation SLAs and group policies"
        maxWidth="640px"
        footer={
          <>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setPackModalOpen(false)}
            >
              Close
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={packBusy}
              onClick={() => applyOrPreviewPack(true)}
            >
              Dry-run diff
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={packBusy}
              onClick={() => applyOrPreviewPack(false)}
            >
              Apply pack
            </button>
          </>
        }
      >
        <div className="stack-md">
          <div className="field">
            <label htmlFor="gov-pack-json" className="field-label">
              PamGovernancePack JSON
            </label>
            <textarea
              id="gov-pack-json"
              className="textarea text-mono"
              rows={13}
              value={packJsonText}
              onChange={(e) => setPackJsonText(e.target.value)}
            />
          </div>
          {packDiffPreview && (
            <div className="callout">
              <pre className="text-mono" style={{ fontSize: '0.72rem', whiteSpace: 'pre-wrap' }}>
                {JSON.stringify(packDiffPreview, null, 2)}
              </pre>
            </div>
          )}
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(remediateTarget)}
        title="Remove orphaned account?"
        message={
          remediateTarget
            ? `Immediately revoke direct Google Workspace membership for ${remediateTarget.memberEmail} in ${remediateTarget.groupEmail}?`
            : ''
        }
        confirmLabel="Remove member"
        tone="danger"
        onConfirm={handleRemediate}
        onCancel={() => setRemediateTarget(null)}
      />
    </div>
  );
}
