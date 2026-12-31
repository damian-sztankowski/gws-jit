import { useState, useEffect, useMemo } from 'react';
import { Loader2, AlertTriangle, Zap, CalendarClock } from 'lucide-react';
import { WorkspaceGroup, User, GroupJitPolicy } from '../types.ts';
import { getAuthHeaders } from '../api.ts';
import {
  getBrowserTimeZone,
  getDefaultFutureDateTimeInputs,
  getTimeZoneOptions,
  resolveZonedWallClockToUtc
} from '../time.ts';

interface RequestProps {
  currentUser: User;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
  onSuccess: () => void;
  activeSpaceId: string;
  activeSpacePolicies: GroupJitPolicy[];
  spaceAutoApproval?: boolean;
  maxScheduledLeadDays?: number;
  refreshTrigger?: number;
  onEligibleCountChange?: (count: number) => void;
  embeddedInDrawer?: boolean;
}

export default function Request({
  currentUser,
  showToast,
  onSuccess,
  activeSpaceId,
  activeSpacePolicies,
  spaceAutoApproval = false,
  maxScheduledLeadDays = 30,
  refreshTrigger = 0,
  onEligibleCountChange,
  embeddedInDrawer = false
}: RequestProps) {
  const [groups, setGroups] = useState<WorkspaceGroup[]>([]);
  const [selectedGroup, setSelectedGroup] = useState<string>('');
  const [justification, setJustification] = useState<string>('');
  const [ticketId, setTicketId] = useState<string>('');
  const [grantMode, setGrantMode] = useState<'IMMEDIATE' | 'SCHEDULED'>('IMMEDIATE');
  const [isBreakGlass, setIsBreakGlass] = useState<boolean>(false);
  const [duration, setDuration] = useState<number>(60);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const defaultFuture = useMemo(() => getDefaultFutureDateTimeInputs(2), []);
  const [schedDate, setSchedDate] = useState<string>(defaultFuture.date);
  const [schedTime, setSchedTime] = useState<string>(defaultFuture.time);
  const [timeZone, setTimeZone] = useState<string>(getBrowserTimeZone);
  const timeZoneOptions = useMemo(() => getTimeZoneOptions(), []);

  const resolvedSchedule = useMemo(() => {
    if (grantMode !== 'SCHEDULED') return null;
    return resolveZonedWallClockToUtc(schedDate, schedTime, timeZone);
  }, [grantMode, schedDate, schedTime, timeZone]);

  const userMatchesPolicy = (user: User, policy: GroupJitPolicy) => {
    if (!policy.requiredAttributes || policy.requiredAttributes.length === 0) return true;
    const userAttrs = user.attributes || [];
    return policy.requiredAttributes.every((attr) => userAttrs.includes(attr));
  };

  const loadInitialData = async () => {
    setLoading(true);
    try {
      const groupsRes = await fetch('/api/groups', {
        headers: getAuthHeaders()
      });
      const groupsData = await groupsRes.json();
      setGroups(groupsRes.ok ? groupsData : []);
    } catch {
      showToast('Failed to load groups.', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadInitialData();
  }, [refreshTrigger]);

  const userEligibleGroupEmails = activeSpacePolicies
    .filter((policy: GroupJitPolicy) => userMatchesPolicy(currentUser, policy))
    .map((policy: GroupJitPolicy) => policy.groupEmail.toLowerCase());

  const eligibleGroups = groups.filter((g: WorkspaceGroup) =>
    userEligibleGroupEmails.includes(g.email.toLowerCase())
  );

  useEffect(() => {
    onEligibleCountChange?.(eligibleGroups.length);
    if (eligibleGroups.length > 0) {
      const stillValid = eligibleGroups.some(
        (g) => g.email.toLowerCase() === selectedGroup.toLowerCase()
      );
      if (!stillValid) {
        setSelectedGroup(eligibleGroups[0].email);
      }
    } else {
      setSelectedGroup('');
    }
  }, [groups, activeSpacePolicies, currentUser]);

  const selectedPolicy = activeSpacePolicies.find(
    (p) => p.groupEmail.toLowerCase() === selectedGroup.toLowerCase()
  );
  const maxDuration = selectedPolicy?.maxDurationMinutes || 240;
  const userCanBreakGlass =
    grantMode === 'IMMEDIATE' &&
    Boolean(selectedPolicy?.allowBreakGlass) &&
    (currentUser.role === 'ADMIN' || (currentUser.attributes || []).includes('oncall'));

  useEffect(() => {
    if (!userCanBreakGlass && isBreakGlass) {
      setIsBreakGlass(false);
    }
    if (duration > maxDuration) {
      setDuration(maxDuration);
    }
  }, [selectedGroup, maxDuration, userCanBreakGlass, grantMode]);

  const handleToggleBreakGlass = (checked: boolean) => {
    setIsBreakGlass(checked);
    if (checked) {
      setDuration(30);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedGroup || !justification.trim() || !duration) {
      showToast('Complete all required fields.', 'error');
      return;
    }
    if (isBreakGlass && ticketId.trim().length < 3) {
      showToast('Incident ticket is required for break-glass.', 'error');
      return;
    }
    if (grantMode === 'SCHEDULED' && !resolvedSchedule) {
      showToast('Select a valid future date, time, and timezone.', 'error');
      return;
    }

    setSubmitting(true);
    const groupObj = groups.find((g) => g.email === selectedGroup);

    try {
      const res = await fetch('/api/requests', {
        method: 'POST',
        headers: getAuthHeaders(true),
        body: JSON.stringify({
          groupEmail: selectedGroup,
          groupName: groupObj?.name || selectedGroup,
          justification,
          ticketId: ticketId.trim() || undefined,
          isBreakGlass: grantMode === 'IMMEDIATE' ? isBreakGlass : false,
          durationMinutes: isBreakGlass ? 30 : duration,
          ...(grantMode === 'SCHEDULED' && resolvedSchedule
            ? {
                scheduledStartAt: resolvedSchedule.utcIso,
                timeZone
              }
            : {}),
          spaceId: activeSpaceId === 'global' ? undefined : activeSpaceId
        })
      });
      const data = await res.json();

      if (res.ok && data.success) {
        if (data.request.status === 'SCHEDULED') {
          showToast(
            `Scheduled PAM grant queued for ${groupObj?.name || selectedGroup}.`,
            'success'
          );
        } else if (data.request.status === 'ACTIVE') {
          showToast(
            isBreakGlass
              ? `Break-glass active on ${groupObj?.name || selectedGroup} (30m).`
              : `Granted access to ${groupObj?.name || selectedGroup}.`,
            'success'
          );
        } else {
          showToast(
            grantMode === 'SCHEDULED'
              ? 'Scheduled PAM grant submitted for peer approval.'
              : 'Request submitted for approval.',
            'success'
          );
        }
        setJustification('');
        setTicketId('');
        setIsBreakGlass(false);
        onSuccess();
      } else {
        showToast(data.error || 'Failed to submit request.', 'error');
      }
    } catch {
      showToast('Unable to reach server.', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <section className="surface-card">
        <div className="empty-state">
          <Loader2 size={16} className="spin" />
          <span>Loading groups...</span>
        </div>
      </section>
    );
  }

  const isOverdue = Boolean(
    selectedPolicy?.attestationDueAt && new Date(selectedPolicy.attestationDueAt) < new Date()
  );
  const isSelectedAutoApproved = Boolean(spaceAutoApproval || selectedPolicy?.autoApproval);
  const requiresTwoPeers =
    (selectedPolicy?.requiredApprovals || 1) >= 2 && !isSelectedAutoApproved;

  const formContent = (
    <form className={embeddedInDrawer ? '' : 'card-body'} onSubmit={handleSubmit}>
        <div className="field">
          <div className="segmented segmented--full" role="group" aria-label="Grant timing">
            <button
              type="button"
              className={`segmented-btn ${grantMode === 'IMMEDIATE' ? 'active' : ''}`}
              onClick={() => setGrantMode('IMMEDIATE')}
            >
              Immediate JIT
            </button>
            <button
              type="button"
              className={`segmented-btn ${grantMode === 'SCHEDULED' ? 'active' : ''}`}
              onClick={() => {
                setGrantMode('SCHEDULED');
                setIsBreakGlass(false);
              }}
            >
              Scheduled PAM
            </button>
          </div>
        </div>

        <div className="field">
          <div className="field-label-row">
            <label className="field-label">Group</label>
            <span className="field-hint tabular">{eligibleGroups.length} available</span>
          </div>

          {eligibleGroups.length === 0 ? (
            <div className="callout callout--warn">
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>No groups match your ABAC tags in this scope.</span>
            </div>
          ) : (
            <div className="group-list" role="radiogroup" aria-label="Eligible Workspace groups">
              {eligibleGroups.map((g) => {
                const active = g.email === selectedGroup;
                const pol = activeSpacePolicies.find(
                  (p) => p.groupEmail.toLowerCase() === g.email.toLowerCase()
                );
                const isCardAuto = Boolean(spaceAutoApproval || pol?.autoApproval);
                const twoPeers = (pol?.requiredApprovals || 1) >= 2 && !isCardAuto;
                return (
                  <button
                    key={g.email}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`group-item ${active ? 'group-item--active' : ''}`}
                    onClick={() => setSelectedGroup(g.email)}
                  >
                    <span className="group-radio" />
                    <div className="group-item-body">
                      <div className="group-item-head">
                        <span className="group-item-name">{g.name}</span>
                        {isCardAuto ? (
                          <span className="pill pill-active">Auto</span>
                        ) : twoPeers ? (
                          <span className="pill pill-pending">2-peer</span>
                        ) : null}
                      </div>
                      <div className="group-item-email">{g.email}</div>
                      {g.description && <div className="group-item-desc">{g.description}</div>}
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {isOverdue && (
            <div className="callout callout--warn" style={{ marginTop: '0.35rem' }}>
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>Policy attestation is overdue. Recertify in Settings or Attestation.</span>
            </div>
          )}
        </div>

        {grantMode === 'SCHEDULED' && (
          <div className="field">
            <div className="field-label-row">
              <label htmlFor="sched-date" className="field-label">
                Scheduled start
              </label>
              <span className="field-hint tabular">Up to {maxScheduledLeadDays}d ahead</span>
            </div>

            <div className="field-row">
              <input
                id="sched-date"
                type="date"
                className="input tabular"
                value={schedDate}
                onChange={(e) => setSchedDate(e.target.value)}
                disabled={eligibleGroups.length === 0}
                required
              />
              <input
                id="sched-time"
                aria-label="Scheduled start time"
                type="time"
                className="input tabular"
                style={{ maxWidth: '130px' }}
                value={schedTime}
                onChange={(e) => setSchedTime(e.target.value)}
                disabled={eligibleGroups.length === 0}
                required
              />
            </div>

            <select
              aria-label="IANA time zone"
              className="select"
              style={{ marginTop: '0.35rem' }}
              value={timeZone}
              onChange={(e) => setTimeZone(e.target.value)}
              disabled={eligibleGroups.length === 0}
            >
              {timeZoneOptions.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>

            {resolvedSchedule && (
              <div className="field-hint">
                UTC start time: {resolvedSchedule.utcDisplay}
              </div>
            )}
            {resolvedSchedule?.hasDstConflict && (
              <div className="callout callout--warn" style={{ marginTop: '0.25rem' }}>
                <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>
                  Selected local time falls inside a Daylight Saving Time transition. Resolved using compatible offset.
                </span>
              </div>
            )}
          </div>
        )}

        <div className="field">
          <div className="field-label-row">
            <label className="field-label">Duration</label>
            <span className="field-hint tabular">
              {isBreakGlass ? 'Fixed 30m' : `Up to ${maxDuration}m`}
            </span>
          </div>
          <div className="segmented segmented--full" role="group" aria-label="Duration">
            {[30, 60, 120, 240].map((mins) => {
              const disabled =
                eligibleGroups.length === 0 ||
                (isBreakGlass && mins !== 30) ||
                mins > maxDuration;
              const active = (isBreakGlass ? 30 : duration) === mins;
              return (
                <button
                  key={mins}
                  type="button"
                  className={`segmented-btn tabular ${active ? 'active' : ''}`}
                  disabled={disabled}
                  onClick={() => setDuration(mins)}
                >
                  {mins < 60 ? `${mins}m` : `${mins / 60}h`}
                </button>
              );
            })}
          </div>
        </div>

        <div className="field">
          <label htmlFor="ticketId" className="field-label">
            Ticket / Change ID {isBreakGlass ? '(required)' : '(optional)'}
          </label>
          <input
            id="ticketId"
            type="text"
            className="input text-mono"
            placeholder={grantMode === 'SCHEDULED' ? 'CHG-2041' : 'INC-4821'}
            maxLength={64}
            value={ticketId}
            onChange={(e) => setTicketId(e.target.value)}
            disabled={eligibleGroups.length === 0}
            required={isBreakGlass}
          />
        </div>

        <div className="field">
          <div className="field-label-row">
            <label htmlFor="justification" className="field-label">
              Reason
            </label>
            <span className="field-hint tabular">{justification.length}/500</span>
          </div>
          <textarea
            id="justification"
            className="textarea"
            rows={3}
            placeholder={
              grantMode === 'SCHEDULED'
                ? 'Describe the planned maintenance window or change...'
                : 'What task requires this access?'
            }
            value={justification}
            onChange={(e) => setJustification(e.target.value)}
            maxLength={500}
            disabled={eligibleGroups.length === 0}
            required
          />
        </div>

        {userCanBreakGlass && eligibleGroups.length > 0 && (
          <div className="field">
            <div
              className="toggle-row"
              style={
                isBreakGlass
                  ? { background: 'var(--red-bg)', borderColor: 'var(--red-border)' }
                  : undefined
              }
            >
              <div>
                <div className="toggle-row-title">Break-glass (30m)</div>
                <div className="toggle-row-desc">
                  Immediate access for incidents; alerts webhook
                </div>
              </div>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={isBreakGlass}
                  onChange={(e) => handleToggleBreakGlass(e.target.checked)}
                />
                <span className="switch-track" />
              </label>
            </div>
          </div>
        )}

        <div className="stack-sm" style={{ marginTop: '1.15rem' }}>
          <button
            type="submit"
            className={`btn ${isBreakGlass ? 'btn-danger-solid' : 'btn-primary'} btn-block`}
            disabled={
              submitting ||
              !justification.trim() ||
              eligibleGroups.length === 0 ||
              (isBreakGlass && ticketId.trim().length < 3) ||
              (grantMode === 'SCHEDULED' && !resolvedSchedule)
            }
          >
            {submitting ? (
              <>
                <Loader2 size={14} className="spin" />
                Submitting...
              </>
            ) : isBreakGlass ? (
              <>
                <Zap size={14} />
                Activate 30m break-glass
              </>
            ) : grantMode === 'SCHEDULED' ? (
              <>
                <CalendarClock size={14} />
                Schedule PAM grant
              </>
            ) : (
              'Submit request'
            )}
          </button>

          <p className="field-hint" style={{ textAlign: 'center' }}>
            {isBreakGlass
              ? 'Logged as BREAK_GLASS_JIT and sent to security webhooks.'
              : grantMode === 'SCHEDULED'
                ? isSelectedAutoApproved
                  ? 'Auto-approved — queued to activate automatically at window start.'
                  : requiresTwoPeers
                    ? 'Requires 2 independent peer approvals before scheduled activation.'
                    : 'Requires 1 independent peer approval before scheduled activation.'
                : isSelectedAutoApproved
                  ? 'Auto-approved by policy — activates immediately.'
                  : requiresTwoPeers
                    ? 'Requires 2 independent peer approvals.'
                    : 'Requires 1 independent peer approval.'}
          </p>
        </div>
      </form>
  );

  if (embeddedInDrawer) {
    return formContent;
  }

  return (
    <section
      className={`surface-card ${isBreakGlass ? 'surface-card--danger' : ''}`}
      aria-label="Request access"
    >
      <div className="card-header">
        <div>
          <h2 className="card-title">Request access</h2>
          <p className="card-subtitle">Immediate JIT or scheduled PAM grant window</p>
        </div>
      </div>
      {formContent}
    </section>
  );
}
