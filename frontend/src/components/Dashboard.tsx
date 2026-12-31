import { useState, useEffect, useRef } from 'react';
import { Check, X, Plus } from 'lucide-react';
import { JitRequest, User, SpaceConfig, GroupJitPolicy } from '../types.ts';
import { getAuthHeaders } from '../api.ts';
import { formatRelativeDuration, formatTimestampInZone } from '../time.ts';
import { Modal, ConfirmDialog } from './Modal.tsx';

interface DashboardProps {
  currentUser: User;
  requests: JitRequest[];
  fetchRequests: () => Promise<void>;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
  activeSpaceId?: string;
  spaces: SpaceConfig[];
  globalPolicies?: GroupJitPolicy[];
}

function LeaseTimer({
  expiresAt,
  durationMinutes,
  onExpired
}: {
  expiresAt: string;
  durationMinutes: number;
  onExpired: () => void;
}) {
  const computeRemaining = () => {
    const diff = +new Date(expiresAt) - Date.now();
    return diff > 0 ? diff : 0;
  };

  const [remainingMs, setRemainingMs] = useState(computeRemaining);
  const expiredFiredRef = useRef(false);
  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;

  useEffect(() => {
    expiredFiredRef.current = false;
    const initial = computeRemaining();
    setRemainingMs(initial);

    if (initial <= 0) {
      expiredFiredRef.current = true;
      onExpiredRef.current();
      return;
    }

    const timer = setInterval(() => {
      const next = computeRemaining();
      setRemainingMs(next);
      if (next <= 0) {
        clearInterval(timer);
        if (!expiredFiredRef.current) {
          expiredFiredRef.current = true;
          onExpiredRef.current();
        }
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [expiresAt, durationMinutes]);

  const totalMs = Math.max(durationMinutes * 60 * 1000, 1);
  const pct = Math.min(100, Math.max(0, (remainingMs / totalMs) * 100));
  const remainingMins = remainingMs / 60000;
  const urgency = remainingMins <= 5 ? 'urgent' : remainingMins <= 15 ? 'warn' : '';

  const hours = Math.floor(remainingMs / 3600000);
  const minutes = Math.floor((remainingMs / 60000) % 60);
  const seconds = Math.floor((remainingMs / 1000) % 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  const label = `${hours > 0 ? `${pad(hours)}:` : ''}${pad(minutes)}:${pad(seconds)}`;

  return (
    <div className="ttl-bar-row">
      <div className="ttl-track" aria-hidden="true">
        <div
          className={`ttl-fill ${urgency ? `ttl-fill--${urgency}` : ''}`}
          style={{ width: `${pct}%` }}
        />
      </div>
      <span className={`ttl-readout ${urgency ? `ttl-readout--${urgency}` : ''}`}>
        {label} left
      </span>
    </div>
  );
}

export default function Dashboard({
  currentUser,
  requests,
  fetchRequests,
  showToast,
  activeSpaceId,
  spaces,
  globalPolicies = []
}: DashboardProps) {
  const [revokeTarget, setRevokeTarget] = useState<JitRequest | null>(null);
  const [cancelTarget, setCancelTarget] = useState<JitRequest | null>(null);
  const [extendingId, setExtendingId] = useState<string | null>(null);

  const [reviewModal, setReviewModal] = useState<{
    request: JitRequest;
    action: 'approve' | 'deny';
  } | null>(null);
  const [reviewNote, setReviewNote] = useState('');
  const [reviewSubmitting, setReviewSubmitting] = useState(false);

  const matchesSpaceScope = (r: JitRequest) => {
    if (currentUser.role === 'REQUESTER') {
      return r.requesterEmail.toLowerCase() === currentUser.email.toLowerCase();
    }
    if (!activeSpaceId || activeSpaceId === 'global') {
      return !r.spaceId;
    }
    return r.spaceId === activeSpaceId;
  };

  const activeRequests = requests.filter((r) => r.status === 'ACTIVE' && matchesSpaceScope(r));

  const scheduledRequests = requests
    .filter((r) => r.status === 'SCHEDULED' && matchesSpaceScope(r))
    .sort(
      (a, b) =>
        (Date.parse(a.scheduledStartAt || '') || 0) - (Date.parse(b.scheduledStartAt || '') || 0)
    );

  const pendingRequests = requests.filter((r) => {
    if (r.status !== 'PENDING') return false;
    if (currentUser.role === 'ADMIN' || currentUser.role === 'APPROVER') {
      return true;
    }
    return matchesSpaceScope(r);
  });

  const resolvePolicyMaxDuration = (req: JitRequest): number => {
    const policies = req.spaceId
      ? spaces.find((s) => s.id === req.spaceId)?.groupPolicies || []
      : globalPolicies;
    const matched = policies.find(
      (p) => p.groupEmail.toLowerCase() === req.groupEmail.toLowerCase()
    );
    return matched?.maxDurationMinutes || 240;
  };

  const handleRevoke = async (id: string) => {
    try {
      const res = await fetch(`/api/requests/${id}/revoke`, {
        method: 'POST',
        headers: getAuthHeaders(true)
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast('Membership revoked.', 'success');
        await fetchRequests();
      } else {
        showToast(data.error || 'Revocation failed.', 'error');
      }
    } catch {
      showToast('Error communicating with server.', 'error');
    } finally {
      setRevokeTarget(null);
    }
  };

  const handleCancel = async (id: string) => {
    try {
      const res = await fetch(`/api/requests/${id}/cancel`, {
        method: 'POST',
        headers: getAuthHeaders(true)
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast('Scheduled grant cancelled.', 'info');
        await fetchRequests();
      } else {
        showToast(data.error || 'Cancellation failed.', 'error');
      }
    } catch {
      showToast('Error communicating with server.', 'error');
    } finally {
      setCancelTarget(null);
    }
  };

  const handleExtend = async (id: string) => {
    setExtendingId(id);
    try {
      const res = await fetch(`/api/requests/${id}/extend`, {
        method: 'POST',
        headers: getAuthHeaders(true)
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast('Extended by 30 minutes.', 'success');
        await fetchRequests();
      } else {
        showToast(data.error || 'Failed to extend lease.', 'error');
      }
    } catch {
      showToast('Error extending lease.', 'error');
    } finally {
      setExtendingId(null);
    }
  };

  const submitReviewDecision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reviewModal) return;
    setReviewSubmitting(true);

    const { request, action } = reviewModal;
    try {
      const res = await fetch(`/api/requests/${request.id}/${action}`, {
        method: 'POST',
        headers: getAuthHeaders(true),
        body: JSON.stringify({
          reviewNote: reviewNote.trim() || undefined
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (action === 'approve') {
          showToast(
            data.quorumPending
              ? 'Recorded 1 of 2 approvals. Waiting for a second reviewer.'
              : data.request?.status === 'SCHEDULED'
                ? 'Approved and queued for scheduled activation.'
                : 'Approved and provisioned.',
            'success'
          );
        } else {
          showToast('Request denied.', 'info');
        }
        setReviewModal(null);
        setReviewNote('');
        await fetchRequests();
      } else {
        showToast(data.error || `Failed to ${action} request.`, 'error');
      }
    } catch {
      showToast('Server error during review.', 'error');
    } finally {
      setReviewSubmitting(false);
    }
  };

  const isAuthorizedToApprove =
    currentUser.role === 'ADMIN' || currentUser.role === 'APPROVER';

  const resolveSpaceLabel = (spaceId?: string) =>
    spaces.find((s) => s.id === spaceId)?.name || 'Global';

  return (
    <>
      {/* Active Access */}
      <section className="section-block">
        <div className="section-bar">
          <h2 className="section-title">Active access</h2>
          <span className="section-meta tabular">
            {activeRequests.length === 0
              ? 'No active elevations'
              : `${activeRequests.length} active`}
          </span>
        </div>

        <div className="surface-card">
          {activeRequests.length === 0 ? (
            <div className="empty-state">
              <div className="empty-state-title">No active access</div>
              <span>No temporary elevations are active right now.</span>
            </div>
          ) : (
            <div className="row-list">
              {activeRequests.map((req) => {
                const isOwner =
                  req.requesterEmail.toLowerCase() === currentUser.email.toLowerCase();
                const canRevoke =
                  isOwner ||
                  currentUser.role === 'ADMIN' ||
                  currentUser.role === 'APPROVER';
                const maxAllowed = resolvePolicyMaxDuration(req);
                const canExtend =
                  !req.isBreakGlass &&
                  (isOwner || currentUser.role === 'ADMIN') &&
                  (req.extendedCount || 0) < 2 &&
                  req.durationMinutes + 30 <= maxAllowed;

                return (
                  <div key={req.id} className="lease-row">
                    <div className="lease-top">
                      <div style={{ minWidth: 0 }}>
                        <div className="lease-heading">
                          <span className="lease-group">{req.groupName}</span>
                          <span className="status-inline status-inline--ok">
                            <span className="dot dot--green" />
                            Active
                          </span>
                          {req.isBreakGlass && (
                            <span className="pill pill-denied">Break-glass</span>
                          )}
                        </div>
                        <div className="lease-meta">
                          <span>{req.requesterEmail}</span>
                          {req.spaceId && <span>Space: {resolveSpaceLabel(req.spaceId)}</span>}
                          {req.ticketId && <span>Ticket {req.ticketId}</span>}
                          {req.grantType === 'RECURRING_INSTANCE' && (
                            <span>Recurring schedule</span>
                          )}
                          {req.sourceOrphanFindingId && <span>Converted from orphan</span>}
                          {req.approverEmail && <span>Approved by {req.approverEmail}</span>}
                        </div>
                      </div>

                      <div className="lease-actions">
                        {canExtend && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm tabular"
                            disabled={extendingId === req.id}
                            onClick={() => handleExtend(req.id)}
                          >
                            <Plus size={13} />
                            30m
                          </button>
                        )}
                        {canRevoke && (
                          <button
                            type="button"
                            className="action-link action-link--danger"
                            onClick={() => setRevokeTarget(req)}
                          >
                            Revoke
                          </button>
                        )}
                      </div>
                    </div>

                    <p className="lease-note">{req.justification}</p>

                    {req.expiresAt && (
                      <LeaseTimer
                        expiresAt={req.expiresAt}
                        durationMinutes={req.durationMinutes}
                        onExpired={fetchRequests}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Scheduled PAM Windows */}
      <section className="section-block">
        <div className="section-bar">
          <h2 className="section-title">Scheduled PAM windows</h2>
          <span className="section-meta tabular">
            {scheduledRequests.length === 0
              ? 'None queued'
              : `${scheduledRequests.length} scheduled`}
          </span>
        </div>

        <div className="surface-card">
          {scheduledRequests.length === 0 ? (
            <div className="empty-state">
              <div className="empty-state-title">No scheduled windows</div>
              <span>Approved future maintenance windows will queue here until start time.</span>
            </div>
          ) : (
            <div className="row-list">
              {scheduledRequests.map((req) => {
                const isOwner =
                  req.requesterEmail.toLowerCase() === currentUser.email.toLowerCase();
                const canCancel =
                  isOwner ||
                  currentUser.role === 'ADMIN' ||
                  currentUser.role === 'APPROVER';
                const startsInMs = req.scheduledStartAt
                  ? Date.parse(req.scheduledStartAt) - Date.now()
                  : 0;

                return (
                  <div key={req.id} className="lease-row">
                    <div className="lease-top">
                      <div style={{ minWidth: 0 }}>
                        <div className="lease-heading">
                          <span className="lease-group">{req.groupName}</span>
                          {req.scheduledStartAt && (
                            <span className="status-inline status-inline--info tabular">
                              {formatTimestampInZone(req.scheduledStartAt, req.timeZone)} (
                              {req.durationMinutes}m)
                            </span>
                          )}
                        </div>
                        <div className="lease-meta tabular">
                          <span>{req.requesterEmail}</span>
                          <span>
                            {startsInMs > 0
                              ? `Starts in ${formatRelativeDuration(startsInMs)}`
                              : 'Starting soon'}
                          </span>
                          {req.spaceId && <span>Space: {resolveSpaceLabel(req.spaceId)}</span>}
                          {req.ticketId && <span>Ticket {req.ticketId}</span>}
                          {req.sourceOrphanFindingId && <span>Converted from orphan</span>}
                        </div>
                      </div>

                      <div className="lease-actions">
                        {canCancel && (
                          <button
                            type="button"
                            className="action-link action-link--muted"
                            onClick={() => setCancelTarget(req)}
                          >
                            Cancel
                          </button>
                        )}
                      </div>
                    </div>
                    <p className="lease-note">{req.justification}</p>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Pending Approvals */}
      <section className="section-block">
        <div className="section-bar">
          <h2 className="section-title">Pending approvals</h2>
          <span className="section-meta tabular">
            {pendingRequests.length === 0
              ? 'All caught up'
              : `${pendingRequests.length} waiting`}
          </span>
        </div>

        <div className="surface-card">
          {pendingRequests.length === 0 ? (
            <div className="empty-state">
              <div className="empty-state-title">Nothing waiting</div>
              <span>All access requests have been reviewed.</span>
            </div>
          ) : (
            <div className="row-list">
              {pendingRequests.map((req) => {
                const isSelfRequest =
                  req.requesterEmail.toLowerCase() === currentUser.email.toLowerCase();
                const approvals = req.approvals || [];
                const requiredCount =
                  req.requiredApprovals && req.requiredApprovals >= 2
                    ? req.requiredApprovals
                    : 1;
                const alreadyApprovedByMe = approvals.some(
                  (a) => a.approverEmail.toLowerCase() === currentUser.email.toLowerCase()
                );

                return (
                  <div key={req.id} className="lease-row">
                    <div className="lease-top">
                      <div style={{ minWidth: 0 }}>
                        <div className="lease-heading">
                          <span className="lease-group">{req.groupName}</span>
                          {requiredCount >= 2 ? (
                            <span className="status-inline status-inline--warn tabular">
                              <span className="dot dot--amber" />
                              {approvals.length}/{requiredCount} approved
                            </span>
                          ) : req.scheduledStartAt ? (
                            <span className="status-inline status-inline--info">Scheduled</span>
                          ) : null}
                        </div>
                        <div className="lease-meta tabular">
                          <span>{req.requesterEmail}</span>
                          <span>{req.durationMinutes}m</span>
                          {req.scheduledStartAt && (
                            <span>
                              Starts {formatTimestampInZone(req.scheduledStartAt, req.timeZone)}
                            </span>
                          )}
                          {req.spaceId && <span>Space: {resolveSpaceLabel(req.spaceId)}</span>}
                          {req.ticketId && <span>Ticket {req.ticketId}</span>}
                          {approvals.length > 0 && (
                            <span>
                              First reviewer: {approvals.map((a) => a.approverEmail).join(', ')}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="lease-actions">
                        {isSelfRequest ? (
                          <>
                            <span className="text-muted" style={{ fontSize: '0.8125rem' }}>
                              Waiting for peer
                            </span>
                            <button
                              type="button"
                              className="action-link action-link--muted"
                              onClick={() => setCancelTarget(req)}
                            >
                              Cancel
                            </button>
                          </>
                        ) : alreadyApprovedByMe ? (
                          <span className="status-inline status-inline--ok">
                            <Check size={14} />
                            Approved ({approvals.length}/{requiredCount})
                          </span>
                        ) : isAuthorizedToApprove ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => {
                                setReviewNote('');
                                setReviewModal({ request: req, action: 'approve' });
                              }}
                            >
                              <Check size={14} />
                              Approve
                            </button>
                            <button
                              type="button"
                              className="action-link action-link--muted"
                              onClick={() => {
                                setReviewNote('');
                                setReviewModal({ request: req, action: 'deny' });
                              }}
                            >
                              <X size={13} />
                              Deny
                            </button>
                          </>
                        ) : (
                          <span className="text-muted" style={{ fontSize: '0.8125rem' }}>
                            Waiting for approver
                          </span>
                        )}
                      </div>
                    </div>

                    <p className="lease-note">{req.justification}</p>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      <Modal
        open={Boolean(reviewModal)}
        onClose={() => setReviewModal(null)}
        title={reviewModal?.action === 'approve' ? 'Approve request' : 'Deny request'}
        description={
          reviewModal
            ? `${reviewModal.request.requesterEmail} → ${reviewModal.request.groupEmail} (${reviewModal.request.durationMinutes}m)`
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
              form="peer-review-form"
              className={`btn ${
                reviewModal?.action === 'deny' ? 'btn-danger-solid' : 'btn-primary'
              }`}
              disabled={reviewSubmitting}
            >
              {reviewSubmitting
                ? 'Saving...'
                : reviewModal?.action === 'approve'
                  ? reviewModal.request.scheduledStartAt
                    ? 'Approve & schedule'
                    : 'Approve'
                  : 'Deny'}
            </button>
          </>
        }
      >
        {reviewModal && (
          <form id="peer-review-form" onSubmit={submitReviewDecision} className="stack-md">
            <div className="callout">
              <div>
                <div
                  className="text-muted"
                  style={{ fontSize: '0.72rem', marginBottom: '0.2rem' }}
                >
                  Justification
                  {reviewModal.request.ticketId ? ` · ${reviewModal.request.ticketId}` : ''}
                </div>
                <div style={{ color: 'var(--text-primary)' }}>
                  {reviewModal.request.justification}
                </div>
                {reviewModal.request.scheduledStartAt && (
                  <div
                    className="text-mono text-muted"
                    style={{ fontSize: '0.72rem', marginTop: '0.35rem' }}
                  >
                    Scheduled start:{' '}
                    {formatTimestampInZone(
                      reviewModal.request.scheduledStartAt,
                      reviewModal.request.timeZone
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="field">
              <label htmlFor="review-note" className="field-label">
                Review note {reviewModal.action === 'deny' ? '(recommended)' : '(optional)'}
              </label>
              <textarea
                id="review-note"
                className="textarea"
                rows={2}
                maxLength={500}
                placeholder={
                  reviewModal.action === 'approve'
                    ? 'Optional context for the audit log...'
                    : 'Reason for denying this request...'
                }
                value={reviewNote}
                onChange={(e) => setReviewNote(e.target.value)}
              />
            </div>
          </form>
        )}
      </Modal>

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        title="Revoke active lease?"
        message={
          revokeTarget
            ? `Remove ${revokeTarget.requesterEmail} from ${revokeTarget.groupEmail} immediately?`
            : ''
        }
        confirmLabel="Revoke"
        tone="danger"
        onConfirm={() => revokeTarget && handleRevoke(revokeTarget.id)}
        onCancel={() => setRevokeTarget(null)}
      />

      <ConfirmDialog
        open={Boolean(cancelTarget)}
        title="Cancel scheduled grant?"
        message={
          cancelTarget
            ? `Cancel ${cancelTarget.status.toLowerCase()} grant for ${cancelTarget.requesterEmail} → ${cancelTarget.groupEmail}?`
            : ''
        }
        confirmLabel="Cancel grant"
        tone="danger"
        onConfirm={() => cancelTarget && handleCancel(cancelTarget.id)}
        onCancel={() => setCancelTarget(null)}
      />
    </>
  );
}
