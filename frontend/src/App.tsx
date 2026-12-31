import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  RefreshCw,
  Globe,
  Download,
  Search,
  Shield,
  FileText,
  Users,
  Settings,
  BookOpen,
  Sun,
  Moon,
  CalendarClock,
  ShieldAlert,
  Plus
} from 'lucide-react';
import Dashboard from './components/Dashboard.tsx';
import Request from './components/Request.tsx';
import Schedules from './components/Schedules.tsx';
import Attestation from './components/Attestation.tsx';
import SettingsView from './components/Settings.tsx';
import UserManagement from './components/UserManagement.tsx';
import AnimatedLogo from './components/AnimatedLogo.tsx';
import Login from './components/Login.tsx';
import Documentation from './components/Documentation.tsx';
import CommandPalette, { CommandAction } from './components/CommandPalette.tsx';
import { Drawer } from './components/Modal.tsx';
import { AppConfig, JitRequest, PamSchedule, User, SpaceConfig, AuditLog } from './types.ts';
import {
  getAuthHeaders,
  getStoredToken,
  isAuthenticatedSession,
  setIapSessionActive
} from './api.ts';
import { useColorScheme } from './theme.ts';

type ViewId = 'dashboard' | 'schedules' | 'attestation' | 'audit' | 'users' | 'settings' | 'docs';

function App() {
  const { scheme, toggleScheme } = useColorScheme();
  const [token, setToken] = useState<string | null>(getStoredToken());
  const [user, setUser] = useState<User | null>(null);
  const [authMode, setAuthMode] = useState<string>('LOCAL');
  const [showBootstrapHint, setShowBootstrapHint] = useState<boolean>(false);
  const [iapError, setIapError] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<ViewId>('dashboard');
  const [requests, setRequests] = useState<JitRequest[]>([]);
  const [schedules, setSchedules] = useState<PamSchedule[]>([]);
  const [openOrphanCount, setOpenOrphanCount] = useState<number>(0);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [spaces, setSpaces] = useState<SpaceConfig[]>([]);
  const [requestDrawerOpen, setRequestDrawerOpen] = useState<boolean>(false);
  const [sseConnected, setSseConnected] = useState<boolean>(false);
  const [cmdOpen, setCmdOpen] = useState<boolean>(false);
  const [toast, setToast] = useState<{
    message: string;
    type: 'success' | 'error' | 'info';
  } | null>(null);
  const [refreshTrigger, setRefreshTrigger] = useState<number>(0);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [activeSpaceId, setActiveSpaceId] = useState<string>('global');
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback(
    (message: string, type: 'success' | 'error' | 'info' = 'success') => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      setToast({ message, type });
      toastTimerRef.current = window.setTimeout(() => {
        setToast(null);
        toastTimerRef.current = null;
      }, 3600);
    },
    []
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Global Cmd+K / Ctrl+K shortcut for Command Palette
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (user) {
          setCmdOpen((prev) => !prev);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [user]);

  const fetchConfig = async () => {
    if (!isAuthenticatedSession()) return;
    try {
      const res = await fetch('/api/config', { headers: getAuthHeaders() });
      if (res.ok) {
        setConfig(await res.json());
      }
    } catch {
      showToast('Failed to load configuration.', 'error');
    }
  };

  const fetchRequests = async () => {
    if (!isAuthenticatedSession()) return;
    try {
      const res = await fetch('/api/requests', { headers: getAuthHeaders() });
      if (res.ok) {
        setRequests(await res.json());
      }
    } catch {
      showToast('Failed to load requests.', 'error');
    }
  };

  const fetchSpaces = async () => {
    if (!isAuthenticatedSession()) return;
    try {
      const res = await fetch('/api/spaces', { headers: getAuthHeaders() });
      if (res.ok) {
        setSpaces(await res.json());
      }
    } catch (err) {
      console.error('Failed to fetch spaces', err);
    }
  };

  const fetchSchedules = async () => {
    if (!isAuthenticatedSession()) return;
    try {
      const res = await fetch('/api/schedules', { headers: getAuthHeaders() });
      if (res.ok) {
        setSchedules(await res.json());
      }
    } catch (err) {
      console.error('Failed to fetch schedules', err);
    }
  };

  const fetchAttestationBadge = async (role?: User['role']) => {
    if (!isAuthenticatedSession()) return;
    const effectiveRole = role || user?.role;
    if (effectiveRole !== 'ADMIN' && effectiveRole !== 'AUDITOR') return;
    try {
      const res = await fetch('/api/attestation/overview', { headers: getAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        setOpenOrphanCount(data?.summary?.openFindings || 0);
      }
    } catch {
      // Non-fatal badge fetch
    }
  };

  const verifyProfile = async () => {
    try {
      const res = await fetch('/api/auth/me', { headers: getAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        setUser(data.user);
      } else {
        await handleLogout(true);
      }
    } catch (err) {
      console.error('Unable to verify user profile.', err);
    }
  };

  const handleManualRefresh = async () => {
    setIsRefreshing(true);
    try {
      await Promise.all([
        fetchConfig(),
        fetchRequests(),
        fetchSchedules(),
        fetchSpaces(),
        fetchAttestationBadge(),
        verifyProfile()
      ]);
      setRefreshTrigger((prev) => prev + 1);
      showToast('Synced.', 'info');
    } catch {
      showToast('Sync failed.', 'error');
    } finally {
      setTimeout(() => setIsRefreshing(false), 300);
    }
  };

  const initializeAuth = useCallback(async () => {
    try {
      const statusRes = await fetch('/api/auth/status');
      let detectedAuthMode = 'LOCAL';
      if (statusRes.ok) {
        const statusData = await statusRes.json();
        detectedAuthMode = statusData.authMode || 'LOCAL';
        setAuthMode(detectedAuthMode);
        setShowBootstrapHint(Boolean(statusData.showBootstrapHint));
      }

      const res = await fetch('/api/auth/me', { headers: getAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        setIapError(null);
        setUser(data.user);
        if (data.authMode === 'IAP') {
          setAuthMode('IAP');
          setIapSessionActive(true);
          setToken('IAP_SESSION');
        }
      } else {
        if (detectedAuthMode === 'IAP') {
          const errData = await res.json().catch(() => ({}));
          setIapError(
            errData.error ||
              'Access denied by Identity-Aware Proxy or user is not provisioned.'
          );
        }
        if (getStoredToken()) {
          localStorage.removeItem('jit_token');
        }
        setIapSessionActive(false);
        setToken(null);
        setUser(null);
      }
    } catch (err) {
      console.error('Auth initialization failed:', err);
    }
  }, []);

  useEffect(() => {
    initializeAuth();
  }, [initializeAuth]);

  useEffect(() => {
    if (!token) return;

    fetchConfig();
    fetchRequests();
    fetchSchedules();
    fetchSpaces();
    fetchAttestationBadge(user?.role);

    const controller = new AbortController();
    let reconnectTimer: number | null = null;
    let retryDelayMs = 1500;
    let disposed = false;

    const connectEventStream = async () => {
      if (disposed) return;
      try {
        const res = await fetch('/api/events', {
          headers: {
            ...getAuthHeaders(),
            Accept: 'text/event-stream'
          },
          signal: controller.signal
        });

        if (res.status === 401) {
          await handleLogout(true);
          return;
        }
        if (!res.ok || !res.body) {
          throw new Error(`SSE stream returned HTTP ${res.status}`);
        }

        setSseConnected(true);
        retryDelayMs = 1500;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!disposed) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const frames = buffer.split('\n\n');
          buffer = frames.pop() || '';

          for (const frame of frames) {
            const dataLines = frame
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim());
            if (dataLines.length === 0) continue;

            try {
              const parsed = JSON.parse(dataLines.join('\n'));
              if (parsed.type === 'CONNECTED') {
                setSseConnected(true);
              } else if (
                parsed.type === 'CONFIG_UPDATED' ||
                parsed.type === 'POLICY_ATTESTED' ||
                parsed.type === 'ATTESTATION_COMPLETED' ||
                parsed.type === 'ORPHAN_REMEDIATED'
              ) {
                fetchConfig();
                fetchSpaces();
                fetchRequests();
                fetchSchedules();
                fetchAttestationBadge(user?.role);
                setRefreshTrigger((prev) => prev + 1);
              } else if (parsed.type === 'SCHEDULE_UPDATED') {
                fetchSchedules();
                fetchRequests();
                setRefreshTrigger((prev) => prev + 1);
              } else if (parsed.type) {
                fetchRequests();
                setRefreshTrigger((prev) => prev + 1);
              }
            } catch {
              // Ignore malformed event frames
            }
          }
        }
      } catch (err) {
        if ((err as Error)?.name === 'AbortError' || disposed) {
          return;
        }
      } finally {
        if (!disposed) {
          setSseConnected(false);
          reconnectTimer = window.setTimeout(() => {
            void connectEventStream();
          }, retryDelayMs);
          retryDelayMs = Math.min(retryDelayMs * 2, 30000);
        }
      }
    };

    void connectEventStream();

    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchRequests();
      }
    }, 12000);

    return () => {
      disposed = true;
      clearInterval(interval);
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      controller.abort();
      setSseConnected(false);
    };
  }, [token]);

  useEffect(() => {
    if (!user) return;
    const hasGlobalAccess =
      user.role === 'ADMIN' || (user.assignedSpaces || []).includes('global');
    const accessibleNonGlobal =
      user.role === 'ADMIN'
        ? spaces
        : spaces.filter((s) => (user.assignedSpaces || []).includes(s.id));

    if (activeSpaceId === 'global' && !hasGlobalAccess && accessibleNonGlobal.length > 0) {
      setActiveSpaceId(accessibleNonGlobal[0].id);
      return;
    }

    if (
      activeSpaceId !== 'global' &&
      !accessibleNonGlobal.some((s) => s.id === activeSpaceId)
    ) {
      setActiveSpaceId(
        hasGlobalAccess ? 'global' : accessibleNonGlobal[0]?.id || 'global'
      );
    }
  }, [user, spaces, activeSpaceId]);

  useEffect(() => {
    const viewTitles: Record<ViewId, string> = {
      dashboard: 'Overview',
      schedules: 'Schedules',
      attestation: 'Attestation',
      audit: 'Audit Log',
      users: 'Users',
      settings: 'Settings',
      docs: 'Docs'
    };
    document.title = !user ? 'Sign in — gws-jit' : `${viewTitles[activeView]} — gws-jit`;
  }, [activeView, user]);

  const handleLoginSuccess = (newToken: string, loggedInUser: User) => {
    localStorage.setItem('jit_token', newToken);
    setToken(newToken);
    setUser(loggedInUser);
  };

  const handleLogout = async (silent = false) => {
    const isIap = token === 'IAP_SESSION';
    if (!isIap && getStoredToken()) {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: getAuthHeaders()
      }).catch(() => {});
    }
    localStorage.removeItem('jit_token');
    setIapSessionActive(false);
    setToken(null);
    setUser(null);
    setConfig(null);
    setRequests([]);
    setSchedules([]);
    setOpenOrphanCount(0);
    setSpaces([]);
    setActiveView('dashboard');
    setCmdOpen(false);

    if (!silent) {
      showToast(
        isIap
          ? 'Sign out of Google Workspace to end your IAP session.'
          : 'Signed out.',
        'info'
      );
    }
  };

  const accessibleSpaces = useMemo(
    () =>
      !user
        ? []
        : user.role === 'ADMIN'
          ? spaces
          : spaces.filter((s) => (user.assignedSpaces || []).includes(s.id)),
    [user, spaces]
  );

  const commandActions = useMemo<CommandAction[]>(() => {
    if (!user) return [];
    const list: CommandAction[] = [
      {
        id: 'nav-dashboard',
        group: 'Navigation',
        label: 'Overview',
        hint: 'Leases & scheduled grants',
        icon: <Shield size={14} />,
        run: () => setActiveView('dashboard')
      },
      {
        id: 'nav-schedules',
        group: 'Navigation',
        label: 'PAM Schedules',
        hint: 'Recurring maintenance windows',
        icon: <CalendarClock size={14} />,
        run: () => setActiveView('schedules')
      },
      ...(user.role === 'ADMIN' || user.role === 'AUDITOR'
        ? [
            {
              id: 'nav-attestation',
              group: 'Navigation',
              label: 'Orphan Attestation',
              hint: 'Standing accounts & compliance pack',
              icon: <ShieldAlert size={14} />,
              run: () => setActiveView('attestation')
            }
          ]
        : []),
      {
        id: 'nav-audit',
        group: 'Navigation',
        label: user.role === 'ADMIN' || user.role === 'AUDITOR' ? 'Audit Log' : 'History',
        icon: <FileText size={14} />,
        run: () => setActiveView('audit')
      }
    ];

    if (user.role === 'ADMIN') {
      list.push(
        {
          id: 'nav-users',
          group: 'Navigation',
          label: 'Users',
          hint: 'Roles & ABAC',
          icon: <Users size={14} />,
          run: () => setActiveView('users')
        },
        {
          id: 'nav-settings',
          group: 'Navigation',
          label: 'Settings',
          hint: 'Policies & spaces',
          icon: <Settings size={14} />,
          run: () => setActiveView('settings')
        }
      );
    }

    list.push({
      id: 'nav-docs',
      group: 'Navigation',
      label: 'Documentation',
      icon: <BookOpen size={14} />,
      run: () => setActiveView('docs')
    });

    if (user.role === 'ADMIN' || (user.assignedSpaces || []).includes('global')) {
      list.push({
        id: 'space-global',
        group: 'Switch space',
        label: `Global (${config?.domain || 'company.com'})`,
        icon: <Globe size={14} />,
        run: () => setActiveSpaceId('global')
      });
    }

    for (const s of accessibleSpaces) {
      list.push({
        id: `space-${s.id}`,
        group: 'Switch space',
        label: `${s.name} (${s.domain})`,
        icon: <Globe size={14} />,
        run: () => setActiveSpaceId(s.id)
      });
    }

    list.push(
      {
        id: 'act-sync',
        group: 'Actions',
        label: 'Sync directory state',
        icon: <RefreshCw size={14} />,
        run: () => {
          void handleManualRefresh();
        }
      },
      {
        id: 'act-theme',
        group: 'Actions',
        label: scheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme',
        icon: scheme === 'dark' ? <Sun size={14} /> : <Moon size={14} />,
        run: () => toggleScheme()
      },
      {
        id: 'act-logout',
        group: 'Actions',
        label: 'Sign out',
        run: () => {
          void handleLogout(false);
        }
      }
    );

    return list;
  }, [user, config, accessibleSpaces, scheme, toggleScheme]);

  const renderToast = () => {
    if (!toast) return null;
    const dotClass =
      toast.type === 'error'
        ? 'dot--red'
        : toast.type === 'info'
          ? 'dot--neutral'
          : 'dot--green';
    return (
      <div className="toast" role="status" aria-live="polite">
        <span className={`dot ${dotClass}`} />
        <span>{toast.message}</span>
      </div>
    );
  };

  if (!token || !user) {
    return (
      <>
        <Login
          onLoginSuccess={handleLoginSuccess}
          showToast={showToast}
          authMode={authMode}
          showBootstrapHint={showBootstrapHint}
          iapError={iapError}
          onRetryAuth={initializeAuth}
          colorScheme={scheme}
          onToggleColorScheme={toggleScheme}
        />
        {renderToast()}
      </>
    );
  }

  const spaceRequests = requests.filter((r) => {
    if (activeSpaceId === 'global') {
      return !r.spaceId;
    }
    return r.spaceId === activeSpaceId;
  });

  const activeCount = spaceRequests.filter((r) => r.status === 'ACTIVE').length;
  const scheduledCount = spaceRequests.filter((r) => r.status === 'SCHEDULED').length;
  const pendingCount = spaceRequests.filter((r) => r.status === 'PENDING').length;

  const pendingScheduleCount = schedules.filter((s) => s.status === 'PENDING_APPROVAL').length;
  const reviewBadgeCount =
    user.role === 'ADMIN' || user.role === 'APPROVER'
      ? requests.filter((r) => r.status === 'PENDING').length
      : pendingCount;

  const activeSpacePolicies =
    activeSpaceId === 'global'
      ? config?.groupPolicies || []
      : spaces.find((s) => s.id === activeSpaceId)?.groupPolicies || [];

  const eligibleGroupCount = activeSpacePolicies.filter((policy) => {
    if (!policy.requiredAttributes || policy.requiredAttributes.length === 0) return true;
    const attrs = user.attributes || [];
    return policy.requiredAttributes.every((a) => attrs.includes(a));
  }).length;

  const activeSpaceObj = spaces.find((s) => s.id === activeSpaceId);
  const activeDomainLabel =
    activeSpaceId === 'global'
      ? config?.domain || 'company.com'
      : activeSpaceObj?.domain || 'space';

  const canViewAuditLedger = user.role === 'ADMIN' || user.role === 'AUDITOR';

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link visually-hidden">
        Skip to main content
      </a>

      {/* Google Admin Top Bar (Single Clean Row) */}
      <header className="topbar">
        <div className="topbar-left">
          <button
            type="button"
            className="brand-btn"
            onClick={() => setActiveView('dashboard')}
          >
            <AnimatedLogo size={26} />
            <span>Workspace JIT Access</span>
          </button>

          <span
            className={`mode-tag ${config?.mode === 'LIVE' ? 'mode-tag--live' : 'mode-tag--sandbox'}`}
            title={
              config?.mode === 'LIVE'
                ? `Connected to Google Workspace (${sseConnected ? 'live sync' : 'polling'})`
                : 'Local sandbox simulation mode'
            }
          >
            {config?.mode === 'LIVE' ? 'Live' : 'Sandbox'}
          </span>
        </div>

        <div className="topbar-right">
          <div className="scope-switcher">
            <Globe size={14} className="text-muted" style={{ flexShrink: 0 }} />
            <span className="scope-label">Workspace:</span>
            <select
              aria-label="Workspace scope"
              className="scope-select"
              value={activeSpaceId}
              onChange={(e) => setActiveSpaceId(e.target.value)}
            >
              {(user.role === 'ADMIN' ||
                (user.assignedSpaces || []).includes('global')) && (
                <option value="global">
                  Global ({config?.domain || 'company.com'})
                </option>
              )}
              {accessibleSpaces.map((space) => (
                <option key={space.id} value={space.id}>
                  {space.name} ({space.domain})
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            className="icon-btn"
            onClick={handleManualRefresh}
            disabled={isRefreshing}
            title="Refresh data"
            aria-label="Refresh data"
          >
            <RefreshCw size={16} className={isRefreshing ? 'spin' : ''} />
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={toggleScheme}
            title={scheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            aria-label={scheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          >
            {scheme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
          </button>

          <div className="user-menu">
            <span className="user-identity" title={`${user.name} (${user.role})`}>
              {user.email}
            </span>
            <button
              type="button"
              className="action-link"
              onClick={() => handleLogout(false)}
            >
              Sign out
            </button>
          </div>
        </div>
      </header>

      {/* Google Admin 2-Column Body: Left Navigation Rail + Flat White Workspace */}
      <div className="shell-body">
        <aside className="left-rail" aria-label="Main navigation">
          <nav className="rail-nav">
            <div className="rail-section-label">Access</div>
            <button
              type="button"
              className={`rail-item ${activeView === 'dashboard' ? 'active' : ''}`}
              onClick={() => setActiveView('dashboard')}
            >
              <span className="rail-item-main">
                <Shield size={16} />
                <span>Overview</span>
              </span>
              {reviewBadgeCount > 0 && <span className="rail-count">{reviewBadgeCount}</span>}
            </button>

            <button
              type="button"
              className={`rail-item ${activeView === 'schedules' ? 'active' : ''}`}
              onClick={() => setActiveView('schedules')}
            >
              <span className="rail-item-main">
                <CalendarClock size={16} />
                <span>Schedules</span>
              </span>
              {pendingScheduleCount > 0 && (
                <span className="rail-count">{pendingScheduleCount}</span>
              )}
            </button>

            {canViewAuditLedger && (
              <>
                <div className="rail-section-label">Governance</div>
                <button
                  type="button"
                  className={`rail-item ${activeView === 'attestation' ? 'active' : ''}`}
                  onClick={() => setActiveView('attestation')}
                >
                  <span className="rail-item-main">
                    <ShieldAlert size={16} />
                    <span>Orphan Attestation</span>
                  </span>
                  {openOrphanCount > 0 && (
                    <span className="rail-count rail-count--danger">{openOrphanCount}</span>
                  )}
                </button>
              </>
            )}

            <button
              type="button"
              className={`rail-item ${activeView === 'audit' ? 'active' : ''}`}
              onClick={() => setActiveView('audit')}
            >
              <span className="rail-item-main">
                <FileText size={16} />
                <span>{canViewAuditLedger ? 'Audit log' : 'History'}</span>
              </span>
            </button>

            {user.role === 'ADMIN' && (
              <>
                <div className="rail-section-label">Administration</div>
                <button
                  type="button"
                  className={`rail-item ${activeView === 'users' ? 'active' : ''}`}
                  onClick={() => setActiveView('users')}
                >
                  <span className="rail-item-main">
                    <Users size={16} />
                    <span>Users</span>
                  </span>
                </button>

                <button
                  type="button"
                  className={`rail-item ${activeView === 'settings' ? 'active' : ''}`}
                  onClick={() => setActiveView('settings')}
                >
                  <span className="rail-item-main">
                    <Settings size={16} />
                    <span>Settings</span>
                  </span>
                </button>
              </>
            )}

            <div className="rail-section-label">Reference</div>
            <button
              type="button"
              className={`rail-item ${activeView === 'docs' ? 'active' : ''}`}
              onClick={() => setActiveView('docs')}
            >
              <span className="rail-item-main">
                <BookOpen size={16} />
                <span>Documentation</span>
              </span>
            </button>
          </nav>

          <div className="rail-footer">
            <div>Role: {user.role.toLowerCase()}</div>
            {(user.attributes || []).length > 0 && (
              <div>Tags: {(user.attributes || []).join(', ')}</div>
            )}
          </div>
        </aside>

        {/* Flat Main Workspace */}
        <main id="main-content" className="main-container">
          {activeView === 'schedules' ? (
            <Schedules
              currentUser={user}
              schedules={schedules}
              fetchSchedules={fetchSchedules}
              showToast={showToast}
              activeSpaceId={activeSpaceId}
              spaces={spaces}
              activeSpacePolicies={activeSpacePolicies}
              maxRecurringSpanDays={config?.governance?.maxRecurringSpanDays || 90}
              refreshTrigger={refreshTrigger}
            />
          ) : activeView === 'attestation' && canViewAuditLedger ? (
            <Attestation
              currentUser={user}
              showToast={showToast}
              onStateChanged={() => {
                void fetchRequests();
                void fetchSchedules();
                void fetchConfig();
                void fetchAttestationBadge(user.role);
              }}
              refreshTrigger={refreshTrigger}
            />
          ) : activeView === 'users' && user.role === 'ADMIN' ? (
            <>
              <div className="page-header">
                <div>
                  <h1 className="page-title">Users</h1>
                  <p className="page-meta">
                    Manage portal roles, eligibility tags, and assigned tenant spaces.
                  </p>
                </div>
              </div>
              <UserManagement
                currentUser={user}
                showToast={showToast}
                refreshTrigger={refreshTrigger}
                eligibleAttributes={config?.eligibleAttributes || []}
              />
            </>
          ) : activeView === 'settings' && user.role === 'ADMIN' ? (
            <>
              <div className="page-header">
                <div>
                  <h1 className="page-title">Settings</h1>
                  <p className="page-meta">
                    Google Workspace credentials, group policies, tenant spaces, and attestation rules.
                  </p>
                </div>
              </div>
              <SettingsView
                showToast={showToast}
                onConfigUpdated={() => {
                  fetchConfig();
                  fetchSpaces();
                }}
              />
            </>
          ) : activeView === 'audit' ? (
            <>
              <div className="page-header">
                <div>
                  <h1 className="page-title">
                    {canViewAuditLedger ? 'Audit log' : 'Request history'}
                  </h1>
                  <p className="page-meta">
                    {canViewAuditLedger
                      ? 'Record of privilege requests, approvals, scheduled activations, attestations, and revocations.'
                      : 'Your past access requests in this workspace.'}
                  </p>
                </div>
              </div>
              {canViewAuditLedger ? (
                <AuditTrailView showToast={showToast} refreshTrigger={refreshTrigger} />
              ) : (
                <DashboardHistory
                  currentUser={user}
                  requests={requests}
                  activeSpaceId={activeSpaceId}
                  spaces={spaces}
                />
              )}
            </>
          ) : activeView === 'docs' ? (
            <>
              <div className="page-header">
                <div>
                  <h1 className="page-title">Documentation</h1>
                  <p className="page-meta">
                    System architecture, operator manual, and Google Cloud deployment guide.
                  </p>
                </div>
              </div>
              <Documentation />
            </>
          ) : (
            <>
              <div className="page-header">
                <div>
                  <h1 className="page-title">Access overview</h1>
                  <p className="page-meta tabular">
                    <span>{activeCount} active</span>
                    <span>·</span>
                    <span>{scheduledCount} scheduled</span>
                    <span>·</span>
                    <span>{pendingCount} pending approval</span>
                    <span>·</span>
                    <span>
                      {user.role === 'AUDITOR' ? activeSpacePolicies.length : eligibleGroupCount} eligible groups ({activeDomainLabel})
                    </span>
                  </p>
                </div>
                {user.role !== 'AUDITOR' && (
                  <div className="page-actions">
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => setRequestDrawerOpen(true)}
                    >
                      <Plus size={16} />
                      Request access
                    </button>
                  </div>
                )}
              </div>

              {/* Full-Width Access Tables & Queues */}
              <div className="stack-lg">
                <Dashboard
                  currentUser={user}
                  requests={requests}
                  fetchRequests={fetchRequests}
                  showToast={showToast}
                  activeSpaceId={activeSpaceId}
                  spaces={spaces}
                  globalPolicies={config?.groupPolicies || []}
                />

                <section className="section-block">
                  <div className="section-bar">
                    <h2 className="section-title">Recent activity</h2>
                    <span className="section-meta">
                      Expired, revoked, and denied requests for your account
                    </span>
                  </div>
                  <DashboardHistory
                    currentUser={user}
                    requests={requests}
                    activeSpaceId={activeSpaceId}
                    spaces={spaces}
                  />
                </section>
              </div>

              {/* Hidden counter probe keeps eligibleGroupCount accurate before opening drawer */}
              {user.role !== 'AUDITOR' && (
                <Drawer
                  open={requestDrawerOpen}
                  onClose={() => setRequestDrawerOpen(false)}
                  title="Request access"
                  description="Immediate JIT elevation or scheduled Google Workspace PAM window"
                >
                  <Request
                    currentUser={user}
                    showToast={showToast}
                    onSuccess={() => {
                      setRequestDrawerOpen(false);
                      void fetchRequests();
                    }}
                    activeSpaceId={activeSpaceId}
                    activeSpacePolicies={activeSpacePolicies}
                    spaceAutoApproval={
                      activeSpaceId === 'global'
                        ? Boolean(config?.autoApproval)
                        : Boolean(activeSpaceObj?.autoApproval)
                    }
                    maxScheduledLeadDays={config?.governance?.maxScheduledLeadDays || 30}
                    refreshTrigger={refreshTrigger}
                    embeddedInDrawer
                  />
                </Drawer>
              )}
            </>
          )}
        </main>
      </div>

      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        actions={commandActions}
      />

      {renderToast()}
    </div>
  );
}

function DashboardHistory({
  currentUser,
  requests,
  activeSpaceId,
  spaces
}: {
  currentUser: User;
  requests: JitRequest[];
  activeSpaceId: string;
  spaces: SpaceConfig[];
}) {
  const userRequests = requests.filter(
    (r) => r.requesterEmail.toLowerCase() === currentUser.email.toLowerCase()
  );
  const spaceRequests = userRequests.filter((r) => {
    if (activeSpaceId === 'global') {
      return !r.spaceId;
    }
    return r.spaceId === activeSpaceId;
  });
  const historyRequests = spaceRequests.filter(
    (r) => r.status !== 'ACTIVE' && r.status !== 'SCHEDULED'
  );

  const statusPillClass = (status: JitRequest['status']) => {
    switch (status) {
      case 'PENDING':
        return 'pill-pending';
      case 'APPROVED':
        return 'pill-active';
      case 'SCHEDULED':
        return 'pill-scheduled';
      case 'DENIED':
      case 'FAILED':
        return 'pill-denied';
      case 'REVOKED':
      case 'CANCELLED':
        return 'pill-revoked';
      default:
        return 'pill-expired';
    }
  };

  if (historyRequests.length === 0) {
    return (
      <div className="empty-state">
        <div className="empty-state-title">No past requests</div>
        <span>Completed and expired sessions will show up here.</span>
      </div>
    );
  }

  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th scope="col">Group</th>
            <th scope="col">Requested</th>
            <th scope="col">Duration</th>
            <th scope="col">Status</th>
            <th scope="col">Reason</th>
          </tr>
        </thead>
        <tbody>
          {historyRequests.map((req) => (
            <tr key={req.id}>
              <td>
                <div style={{ fontWeight: 500 }}>{req.groupName}</div>
                <div className="finding-sub">
                  {req.groupEmail}
                  {req.spaceId ? ` · ${spaces.find((s) => s.id === req.spaceId)?.name || 'Space'}` : ''}
                  {req.ticketId ? ` · ${req.ticketId}` : ''}
                  {req.isBreakGlass ? ' · Break-glass' : ''}
                </div>
              </td>
              <td className="text-muted tabular" style={{ whiteSpace: 'nowrap' }}>
                {new Date(req.requestedAt).toISOString().replace('T', ' ').slice(0, 16)} UTC
              </td>
              <td className="text-muted tabular">{req.durationMinutes}m</td>
              <td>
                <span className={`pill ${statusPillClass(req.status)}`}>
                  {req.status}
                </span>
              </td>
              <td className="text-muted">
                <div>
                  {req.status === 'DENIED' && req.approverEmail
                    ? `Denied by ${req.approverEmail}`
                    : req.justification}
                </div>
                {req.reviewNote && (
                  <div className="finding-sub">Note: {req.reviewNote}</div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AuditTrailView({
  showToast,
  refreshTrigger
}: {
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
  refreshTrigger: number;
}) {
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<'ALL' | 'REQUEST' | 'APPROVE' | 'REVOKE' | 'CONFIG'>('ALL');

  const handleExport = async () => {
    try {
      showToast('Exporting CSV...', 'info');
      const res = await fetch('/api/logs/export', {
        headers: getAuthHeaders()
      });
      if (res.ok) {
        const blob = await res.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `gws-jit-audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.URL.revokeObjectURL(url);
        showToast('CSV exported.', 'success');
      } else {
        showToast('Failed to export CSV.', 'error');
      }
    } catch {
      showToast('Error downloading CSV.', 'error');
    }
  };

  const fetchLogs = async () => {
    try {
      const res = await fetch('/api/logs', { headers: getAuthHeaders() });
      if (res.ok) {
        setLogs(await res.json());
      } else {
        showToast('Not authorized to view audit log.', 'error');
      }
    } catch {
      showToast('Failed to load audit log.', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchLogs();
  }, [refreshTrigger]);

  const actionPillClass = (action: string) => {
    if (action.includes('BREAK_GLASS') || action.includes('BLOCKED')) return 'pill-denied';
    if (
      action.includes('APPROVE') ||
      action.includes('ACTIVATE') ||
      action.includes('EXTEND') ||
      action.includes('REMEDIATE') ||
      action.includes('CONVERT')
    ) {
      return 'pill-active';
    }
    if (action.includes('SCHEDULE') || action.includes('MATERIALIZE')) return 'pill-scheduled';
    if (action.includes('REQUEST') || action.includes('WAIVER')) return 'pill-pending';
    if (action.includes('DENY') || action.includes('REVOKE') || action.includes('CANCEL') || action.includes('ERROR') || action.includes('ORPHAN')) {
      return 'pill-denied';
    }
    return 'pill-neutral';
  };

  const filteredLogs = logs.filter((log) => {
    const matchesCategory =
      category === 'ALL' ||
      (category === 'REQUEST' && (log.action.includes('REQUEST') || log.action.includes('BREAK_GLASS') || log.action.includes('SCHEDULE'))) ||
      (category === 'APPROVE' && (log.action.includes('APPROVE') || log.action.includes('ACTIVATE') || log.action.includes('EXTEND') || log.action.includes('CONVERT'))) ||
      (category === 'REVOKE' && (log.action.includes('REVOKE') || log.action.includes('DENY') || log.action.includes('CANCEL') || log.action.includes('REMEDIATE') || log.action.includes('ORPHAN'))) ||
      (category === 'CONFIG' && (log.action.includes('CONFIG') || log.action.includes('SPACE') || log.action.includes('USER') || log.action.includes('ATTEST') || log.action.includes('GOVERNANCE') || log.action.includes('EVIDENCE')));

    if (!matchesCategory) return false;
    if (!query.trim()) return true;
    const q = query.toLowerCase();
    return (
      log.actor.toLowerCase().includes(q) ||
      log.action.toLowerCase().includes(q) ||
      log.details.toLowerCase().includes(q)
    );
  });

  if (loading) {
    return (
      <section className="surface-card">
        <div className="empty-state">Loading audit log...</div>
      </section>
    );
  }

  return (
    <section className="stack-md">
      <div className="filter-bar">
        <div className="filter-group">
          <div className="input-wrap" style={{ width: '260px' }}>
            <Search size={15} className="input-icon" />
            <input
              type="text"
              className="input input--with-icon"
              placeholder="Filter actor, event, or ticket"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          {(['ALL', 'REQUEST', 'APPROVE', 'REVOKE', 'CONFIG'] as const).map((cat) => (
            <button
              key={cat}
              type="button"
              className={`filter-pill ${category === cat ? 'active' : ''}`}
              onClick={() => setCategory(cat)}
            >
              {cat === 'ALL' ? 'All' : cat.charAt(0) + cat.slice(1).toLowerCase()}
            </button>
          ))}
        </div>

        <button type="button" className="btn btn-text btn-sm" onClick={handleExport}>
          <Download size={14} />
          Export CSV
        </button>
      </div>

      {filteredLogs.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-title">No matching entries</div>
          <span>Try adjusting your search or filter.</span>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Time (UTC)</th>
                <th scope="col">Actor</th>
                <th scope="col">Event</th>
                <th scope="col">Details</th>
              </tr>
            </thead>
            <tbody>
              {filteredLogs.map((log) => (
                <tr key={log.id}>
                  <td className="text-muted tabular" style={{ whiteSpace: 'nowrap' }}>
                    {new Date(log.timestamp).toISOString().replace('T', ' ').slice(0, 19)}Z
                  </td>
                  <td style={{ fontWeight: 500 }}>{log.actor}</td>
                  <td>
                    <span className={`pill ${actionPillClass(log.action)}`}>{log.action}</span>
                  </td>
                  <td className="text-muted">{log.details}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export default App;
