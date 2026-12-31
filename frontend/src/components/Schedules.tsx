import { useState, useEffect, useMemo } from 'react';
import {
  CalendarClock,
  Check,
  X,
  Pause,
  Play,
  Trash2,
  Plus,
  Loader2,
  AlertTriangle
} from 'lucide-react';
import {
  GroupJitPolicy,
  PamSchedule,
  RecurrenceFrequency,
  SpaceConfig,
  User,
  WorkspaceGroup
} from '../types.ts';
import { getAuthHeaders } from '../api.ts';
import { formatTimestampInZone, getBrowserTimeZone, getTimeZoneOptions } from '../time.ts';
import { ConfirmDialog, Modal } from './Modal.tsx';

interface SchedulesProps {
  currentUser: User;
  schedules: PamSchedule[];
  fetchSchedules: () => Promise<void>;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
  activeSpaceId: string;
  spaces: SpaceConfig[];
  activeSpacePolicies: GroupJitPolicy[];
  maxRecurringSpanDays?: number;
  refreshTrigger?: number;
}

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function formatDateInput(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 86400 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export default function Schedules({
  currentUser,
  schedules,
  fetchSchedules,
  showToast,
  activeSpaceId,
  spaces,
  activeSpacePolicies,
  maxRecurringSpanDays = 90,
  refreshTrigger = 0
}: SchedulesProps) {
  const [groups, setGroups] = useState<WorkspaceGroup[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<PamSchedule | null>(null);
  const [reviewModal, setReviewModal] = useState<{
    schedule: PamSchedule;
    action: 'approve' | 'deny';
  } | null>(null);
  const [reviewNote, setReviewNote] = useState('');

  // Form states
  const [name, setName] = useState('');
  const [selectedGroup, setSelectedGroup] = useState('');
  const [frequency, setFrequency] = useState<RecurrenceFrequency>('WEEKLY');
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>([0]); // Sunday default
  const [dayOfMonth, setDayOfMonth] = useState<number>(1);
  const [startTimeUtc, setStartTimeUtc] = useState<string>('02:00');
  const [timeZone, setTimeZone] = useState<string>(getBrowserTimeZone);
  const [durationMinutes, setDurationMinutes] = useState<number>(60);
  const [startsOnDate, setStartsOnDate] = useState<string>(() => formatDateInput(0));
  const [endsOnDate, setEndsOnDate] = useState<string>(() =>
    formatDateInput(Math.min(30, maxRecurringSpanDays))
  );
  const [ticketId, setTicketId] = useState('');
  const [justification, setJustification] = useState('');

  const timeZoneOptions = useMemo(() => getTimeZoneOptions(), []);

  useEffect(() => {
    const loadGroups = async () => {
      try {
        const res = await fetch('/api/groups', { headers: getAuthHeaders() });
        if (res.ok) {
          setGroups(await res.json());
        }
      } catch {
        // Non-fatal
      }
    };
    void loadGroups();
  }, [refreshTrigger]);

  const userMatchesPolicy = (policy: GroupJitPolicy) => {
    if (!policy.requiredAttributes || policy.requiredAttributes.length === 0) return true;
    const attrs = currentUser.attributes || [];
    return policy.requiredAttributes.every((a) => attrs.includes(a));
  };

  const eligibleGroupEmails = activeSpacePolicies
    .filter(userMatchesPolicy)
    .map((p) => p.groupEmail.toLowerCase());
  const eligibleGroups = groups.filter((g) => eligibleGroupEmails.includes(g.email.toLowerCase()));

  useEffect(() => {
    if (eligibleGroups.length > 0) {
      if (!eligibleGroups.some((g) => g.email.toLowerCase() === selectedGroup.toLowerCase())) {
        setSelectedGroup(eligibleGroups[0].email);
      }
    } else {
      setSelectedGroup('');
    }
  }, [groups, activeSpacePolicies]);

  const selectedPolicy = activeSpacePolicies.find(
    (p) => p.groupEmail.toLowerCase() === selectedGroup.toLowerCase()
  );
  const maxDuration = selectedPolicy?.maxDurationMinutes || 240;

  useEffect(() => {
    if (durationMinutes > maxDuration) {
      setDurationMinutes(maxDuration);
    }
  }, [maxDuration]);

  const scopedSchedules = schedules.filter((s) => {
    if (activeSpaceId === 'global') return !s.spaceId;
    return s.spaceId === activeSpaceId;
  });

  const activeCount = scopedSchedules.filter((s) => s.status === 'ACTIVE').length;
  const pendingCount = scopedSchedules.filter((s) => s.status === 'PENDING_APPROVAL').length;
  const totalOccurrences = scopedSchedules.reduce((sum, s) => sum + (s.occurrenceCount || 0), 0);
  const nextUpcoming = scopedSchedules
    .filter((s) => s.status === 'ACTIVE' && s.nextRunAt)
    .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))[0];

  const toggleWeekday = (day: number) => {
    setDaysOfWeek((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day].sort()
    );
  };

  const handleCreateSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedGroup) return;
    if (frequency === 'WEEKLY' && daysOfWeek.length === 0) {
      showToast('Select at least one day of the week.', 'error');
      return;
    }

    setSubmitting(true);
    const groupObj = groups.find((g) => g.email === selectedGroup);

    try {
      const res = await fetch('/api/schedules', {
        method: 'POST',
        headers: getAuthHeaders(true),
        body: JSON.stringify({
          name: name.trim(),
          groupEmail: selectedGroup,
          groupName: groupObj?.name || selectedGroup,
          justification: justification.trim(),
          ticketId: ticketId.trim() || undefined,
          frequency,
          daysOfWeek: frequency === 'WEEKLY' ? daysOfWeek : undefined,
          dayOfMonth: frequency === 'MONTHLY' ? dayOfMonth : undefined,
          startTimeUtc,
          timeZone,
          durationMinutes,
          startsOn: new Date(`${startsOnDate}T00:00:00.000Z`).toISOString(),
          endsOn: new Date(`${endsOnDate}T23:59:59.000Z`).toISOString(),
          spaceId: activeSpaceId === 'global' ? undefined : activeSpaceId
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(
          data.schedule.status === 'ACTIVE'
            ? 'Recurring PAM schedule activated.'
            : 'Recurring PAM schedule submitted for peer approval.',
          'success'
        );
        setCreateOpen(false);
        setName('');
        setTicketId('');
        setJustification('');
        await fetchSchedules();
      } else {
        showToast(data.error || 'Failed to create schedule.', 'error');
      }
    } catch {
      showToast('Unable to reach server.', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const runScheduleAction = async (
    id: string,
    action: 'pause' | 'resume' | 'revoke',
    successMsg: string
  ) => {
    setBusyId(id);
    try {
      const res = await fetch(`/api/schedules/${id}/${action}`, {
        method: 'POST',
        headers: getAuthHeaders(true)
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(successMsg, 'success');
        await fetchSchedules();
      } else {
        showToast(data.error || `Failed to ${action} schedule.`, 'error');
      }
    } catch {
      showToast('Server communication error.', 'error');
    } finally {
      setBusyId(null);
      setRevokeTarget(null);
    }
  };

  const submitReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reviewModal) return;
    setBusyId(reviewModal.schedule.id);
    try {
      const res = await fetch(
        `/api/schedules/${reviewModal.schedule.id}/${reviewModal.action}`,
        {
          method: 'POST',
          headers: getAuthHeaders(true),
          body: JSON.stringify({ reviewNote: reviewNote.trim() || undefined })
        }
      );
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(
          reviewModal.action === 'approve'
            ? data.quorumPending
              ? 'Recorded 1 of 2 schedule approvals.'
              : 'Recurring schedule approved and activated.'
            : 'Recurring schedule denied.',
          reviewModal.action === 'approve' ? 'success' : 'info'
        );
        setReviewModal(null);
        setReviewNote('');
        await fetchSchedules();
      } else {
        showToast(data.error || 'Review action failed.', 'error');
      }
    } catch {
      showToast('Server error.', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const formatCadence = (s: PamSchedule): string => {
    if (s.frequency === 'DAILY') return `Daily · ${s.startTimeUtc} UTC`;
    if (s.frequency === 'WEEKLY') {
      const days = (s.daysOfWeek || []).map((d) => WEEKDAY_LABELS[d] || d).join(', ');
      return `Weekly (${days}) · ${s.startTimeUtc} UTC`;
    }
    return `Monthly (Day ${s.dayOfMonth || 1}) · ${s.startTimeUtc} UTC`;
  };

  const statusPill = (status: PamSchedule['status']) => {
    switch (status) {
      case 'ACTIVE':
        return 'pill-active';
      case 'PENDING_APPROVAL':
        return 'pill-pending';
      case 'PAUSED':
        return 'pill-scheduled';
      case 'REVOKED':
        return 'pill-denied';
      default:
        return 'pill-neutral';
    }
  };

  const isApprover = currentUser.role === 'ADMIN' || currentUser.role === 'APPROVER';
  const resolveSpaceLabel = (spaceId?: string) =>
    spaces.find((s) => s.id === spaceId)?.name || 'Global';

  return (
    <div className="stack-lg">
      <div className="summary-bar" aria-label="Schedule summary">
        <span className="summary-item">
          <span className={`dot ${activeCount > 0 ? 'dot--green' : 'dot--neutral'}`} />
          <strong>{activeCount}</strong> active
        </span>
        <span className="summary-item">
          <span className={`dot ${pendingCount > 0 ? 'dot--amber' : 'dot--neutral'}`} />
          <strong>{pendingCount}</strong> pending approval
        </span>
        <span className="summary-item">
          <strong>{totalOccurrences}</strong> runs completed
        </span>
        {nextUpcoming?.nextRunAt && (
          <span className="summary-item">
            Next run: <strong>{formatTimestampInZone(nextUpcoming.nextRunAt, nextUpcoming.timeZone)}</strong>
          </span>
        )}
      </div>

      <section className="surface-card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Recurring schedules</h2>
            <p className="card-subtitle">
              Approved recurring windows that grant and revoke group membership automatically
            </p>
          </div>
          {currentUser.role !== 'AUDITOR' && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setCreateOpen(true)}
              disabled={eligibleGroups.length === 0}
            >
              <Plus size={14} />
              New schedule
            </button>
          )}
        </div>

        {scopedSchedules.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-title">No recurring schedules</div>
            <span>
              Create a recurring maintenance schedule here or convert a standing account under Attestation.
            </span>
          </div>
        ) : (
          <div className="row-list">
            {scopedSchedules.map((sched) => {
              const isSelf =
                sched.requesterEmail.toLowerCase() === currentUser.email.toLowerCase();
              const alreadyApproved = (sched.approvals || []).some(
                (a) => a.approverEmail.toLowerCase() === currentUser.email.toLowerCase()
              );
              const canManage =
                currentUser.role === 'ADMIN' ||
                isSelf ||
                currentUser.role === 'APPROVER';

              return (
                <div key={sched.id} className="lease-row">
                  <div className="lease-top">
                    <div style={{ minWidth: 0 }}>
                      <div className="lease-heading">
                        <span className="lease-group">{sched.name}</span>
                        <span className={`pill ${statusPill(sched.status)}`}>
                          {sched.status.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase())}
                        </span>
                      </div>

                      <div className="lease-meta tabular">
                        <span>{sched.requesterEmail}</span>
                        <span>{sched.groupEmail}</span>
                        <span>
                          {formatCadence(sched)} · {sched.durationMinutes}m
                        </span>
                        {sched.nextRunAt && sched.status === 'ACTIVE' && (
                          <span>
                            Next: {formatTimestampInZone(sched.nextRunAt, sched.timeZone)}
                          </span>
                        )}
                        <span>Until {sched.endsOn.slice(0, 10)}</span>
                        {sched.spaceId && <span>Space: {resolveSpaceLabel(sched.spaceId)}</span>}
                        {sched.ticketId && <span>Ticket: {sched.ticketId}</span>}
                        {sched.sourceOrphanFindingId && <span>Converted from orphan</span>}
                      </div>
                    </div>

                    <div className="lease-actions">
                      {sched.status === 'PENDING_APPROVAL' && isApprover && !isSelf && !alreadyApproved && (
                        <>
                          <button
                            type="button"
                            className="btn btn-success btn-sm"
                            disabled={busyId === sched.id}
                            onClick={() => {
                              setReviewNote('');
                              setReviewModal({ schedule: sched, action: 'approve' });
                            }}
                          >
                            <Check size={12} />
                            Approve
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={busyId === sched.id}
                            onClick={() => {
                              setReviewNote('');
                              setReviewModal({ schedule: sched, action: 'deny' });
                            }}
                          >
                            <X size={12} />
                            Deny
                          </button>
                        </>
                      )}

                      {sched.status === 'ACTIVE' && canManage && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busyId === sched.id}
                          onClick={() =>
                            runScheduleAction(sched.id, 'pause', 'Schedule paused.')
                          }
                        >
                          <Pause size={12} />
                          Pause
                        </button>
                      )}

                      {sched.status === 'PAUSED' && canManage && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busyId === sched.id}
                          onClick={() =>
                            runScheduleAction(sched.id, 'resume', 'Schedule resumed.')
                          }
                        >
                          <Play size={12} />
                          Resume
                        </button>
                      )}

                      {(sched.status === 'ACTIVE' ||
                        sched.status === 'PAUSED' ||
                        sched.status === 'PENDING_APPROVAL') &&
                        canManage && (
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            disabled={busyId === sched.id}
                            onClick={() => setRevokeTarget(sched)}
                          >
                            <Trash2 size={12} />
                            Revoke
                          </button>
                        )}
                    </div>
                  </div>
                  <p className="lease-note">{sched.justification}</p>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="New recurring PAM schedule"
        description={`Governed recurring access windows (max span ${maxRecurringSpanDays} days)`}
        maxWidth="540px"
        footer={
          <>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setCreateOpen(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="create-pam-schedule-form"
              className="btn btn-primary"
              disabled={submitting || !selectedGroup || !name.trim() || !justification.trim()}
            >
              {submitting ? (
                <>
                  <Loader2 size={13} className="spin" />
                  Creating...
                </>
              ) : (
                <>
                  <CalendarClock size={13} />
                  Create schedule
                </>
              )}
            </button>
          </>
        }
      >
        <form id="create-pam-schedule-form" onSubmit={handleCreateSchedule} className="stack-md">
          {eligibleGroups.length === 0 ? (
            <div className="callout callout--warn">
              <AlertTriangle size={14} />
              <span>No eligible groups match your ABAC tags in this space.</span>
            </div>
          ) : (
            <>
              <div className="field">
                <label htmlFor="sched-name" className="field-label">
                  Schedule name
                </label>
                <input
                  id="sched-name"
                  type="text"
                  className="input"
                  placeholder="Sunday Patching Maintenance"
                  maxLength={120}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
              </div>

              <div className="field">
                <label htmlFor="sched-group" className="field-label">
                  Target Workspace group
                </label>
                <select
                  id="sched-group"
                  className="select"
                  value={selectedGroup}
                  onChange={(e) => setSelectedGroup(e.target.value)}
                >
                  {eligibleGroups.map((g) => (
                    <option key={g.email} value={g.email}>
                      {g.name} ({g.email})
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label className="field-label">Cadence</label>
                <div className="segmented segmented--full" role="group" aria-label="Recurrence frequency">
                  {(['DAILY', 'WEEKLY', 'MONTHLY'] as const).map((freq) => (
                    <button
                      key={freq}
                      type="button"
                      className={`segmented-btn ${frequency === freq ? 'active' : ''}`}
                      onClick={() => setFrequency(freq)}
                    >
                      {freq.charAt(0) + freq.slice(1).toLowerCase()}
                    </button>
                  ))}
                </div>
              </div>

              {frequency === 'WEEKLY' && (
                <div className="field">
                  <span className="field-label">Days of week (UTC)</span>
                  <div className="weekday-grid">
                    {WEEKDAY_LABELS.map((label, idx) => {
                      const checked = daysOfWeek.includes(idx);
                      return (
                        <label
                          key={label}
                          className={`weekday-chip ${checked ? 'weekday-chip--active' : ''}`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleWeekday(idx)}
                          />
                          {label}
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {frequency === 'MONTHLY' && (
                <div className="field" style={{ maxWidth: '180px' }}>
                  <label htmlFor="sched-dom" className="field-label">
                    Day of month (1–28)
                  </label>
                  <input
                    id="sched-dom"
                    type="number"
                    min={1}
                    max={28}
                    className="input tabular"
                    value={dayOfMonth}
                    onChange={(e) => setDayOfMonth(Number(e.target.value))}
                    required
                  />
                </div>
              )}

              <div className="gov-grid">
                <div className="field">
                  <label htmlFor="sched-utc-time" className="field-label">
                    Start time (UTC)
                  </label>
                  <input
                    id="sched-utc-time"
                    type="time"
                    className="input tabular"
                    value={startTimeUtc}
                    onChange={(e) => setStartTimeUtc(e.target.value)}
                    required
                  />
                </div>

                <div className="field">
                  <label htmlFor="sched-duration" className="field-label">
                    Window duration (max {maxDuration}m)
                  </label>
                  <select
                    id="sched-duration"
                    className="select tabular"
                    value={durationMinutes}
                    onChange={(e) => setDurationMinutes(Number(e.target.value))}
                  >
                    {[30, 60, 120, 240]
                      .filter((m) => m <= maxDuration)
                      .map((m) => (
                        <option key={m} value={m}>
                          {m < 60 ? `${m} minutes` : `${m / 60} hours`}
                        </option>
                      ))}
                  </select>
                </div>
              </div>

              <div className="gov-grid">
                <div className="field">
                  <label htmlFor="sched-starts-on" className="field-label">
                    Starts on
                  </label>
                  <input
                    id="sched-starts-on"
                    type="date"
                    className="input tabular"
                    value={startsOnDate}
                    onChange={(e) => setStartsOnDate(e.target.value)}
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="sched-ends-on" className="field-label">
                    Ends on
                  </label>
                  <input
                    id="sched-ends-on"
                    type="date"
                    className="input tabular"
                    value={endsOnDate}
                    onChange={(e) => setEndsOnDate(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="gov-grid">
                <div className="field">
                  <label htmlFor="sched-tz" className="field-label">
                    Display time zone
                  </label>
                  <select
                    id="sched-tz"
                    className="select"
                    value={timeZone}
                    onChange={(e) => setTimeZone(e.target.value)}
                  >
                    {timeZoneOptions.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field">
                  <label htmlFor="sched-ticket" className="field-label">
                    Change / Ticket ID
                  </label>
                  <input
                    id="sched-ticket"
                    type="text"
                    className="input text-mono"
                    placeholder="CHG-9012"
                    value={ticketId}
                    onChange={(e) => setTicketId(e.target.value)}
                  />
                </div>
              </div>

              <div className="field">
                <label htmlFor="sched-just" className="field-label">
                  Justification
                </label>
                <textarea
                  id="sched-just"
                  className="textarea"
                  rows={2}
                  placeholder="Business rationale for recurring elevated windows..."
                  value={justification}
                  onChange={(e) => setJustification(e.target.value)}
                  required
                />
              </div>
            </>
          )}
        </form>
      </Modal>

      <Modal
        open={Boolean(reviewModal)}
        onClose={() => setReviewModal(null)}
        title={reviewModal?.action === 'approve' ? 'Approve recurring schedule' : 'Deny schedule'}
        description={
          reviewModal
            ? `${reviewModal.schedule.name} · ${reviewModal.schedule.requesterEmail} → ${reviewModal.schedule.groupEmail}`
            : undefined
        }
        maxWidth="440px"
        footer={
          <>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setReviewModal(null)}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="review-schedule-form"
              className={`btn ${
                reviewModal?.action === 'deny' ? 'btn-danger-solid' : 'btn-primary'
              }`}
              disabled={busyId !== null}
            >
              {reviewModal?.action === 'approve' ? 'Approve schedule' : 'Deny schedule'}
            </button>
          </>
        }
      >
        {reviewModal && (
          <form id="review-schedule-form" onSubmit={submitReview} className="stack-md">
            <div className="callout">
              <div>
                <div className="text-mono" style={{ fontSize: '0.73rem' }}>
                  {formatCadence(reviewModal.schedule)} · {reviewModal.schedule.durationMinutes}m
                </div>
                <div style={{ marginTop: '0.25rem' }}>{reviewModal.schedule.justification}</div>
              </div>
            </div>
            <div className="field">
              <label htmlFor="sched-review-note" className="field-label">
                Review note
              </label>
              <textarea
                id="sched-review-note"
                className="textarea"
                rows={2}
                value={reviewNote}
                onChange={(e) => setReviewNote(e.target.value)}
                placeholder="Optional audit note..."
              />
            </div>
          </form>
        )}
      </Modal>

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        title="Revoke recurring PAM schedule?"
        message={
          revokeTarget
            ? `Permanently stop schedule "${revokeTarget.name}" for ${revokeTarget.requesterEmail}? No future grants will be materialized.`
            : ''
        }
        confirmLabel="Revoke schedule"
        tone="danger"
        onConfirm={() =>
          revokeTarget && runScheduleAction(revokeTarget.id, 'revoke', 'Schedule revoked.')
        }
        onCancel={() => setRevokeTarget(null)}
      />
    </div>
  );
}
