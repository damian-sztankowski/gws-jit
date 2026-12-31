import { useState } from 'react';
import AnimatedLogo from './AnimatedLogo.tsx';
import { User } from '../types.ts';
import { ColorScheme } from '../theme.ts';
import { Eye, EyeOff, AlertCircle, ShieldAlert, RefreshCw, Sun, Moon } from 'lucide-react';

interface LoginProps {
  onLoginSuccess: (token: string, user: User) => void;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
  authMode?: string;
  showBootstrapHint?: boolean;
  iapError?: string | null;
  onRetryAuth?: () => void;
  colorScheme: ColorScheme;
  onToggleColorScheme: () => void;
}

export default function Login({
  onLoginSuccess,
  showToast,
  authMode = 'LOCAL',
  showBootstrapHint = false,
  iapError = null,
  onRetryAuth,
  colorScheme,
  onToggleColorScheme
}: LoginProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password.trim()) {
      setError('Email and password are required.');
      return;
    }
    setLoading(true);
    setError('');

    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password })
      });
      const data = await res.json();
      if (res.ok && data.token) {
        showToast(`Signed in as ${data.user.email}`, 'success');
        onLoginSuccess(data.token, data.user);
      } else {
        setError(data.error || 'Invalid email or password.');
      }
    } catch {
      setError('Could not reach the server.');
      showToast('Network error during sign-in.', 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleQuickFill = () => {
    setEmail('superadmin@company.com');
    setPassword('password');
    setError('');
  };

  const isIapMode = authMode === 'IAP';

  return (
    <div className="auth-page">
      <div className="auth-theme-toggle">
        <button
          type="button"
          className="icon-btn icon-btn--bordered"
          onClick={onToggleColorScheme}
          title={colorScheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          aria-label={colorScheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
        >
          {colorScheme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
        </button>
      </div>

      <main className="auth-card">
        <div className="auth-header">
          <AnimatedLogo size={34} />
          <h1 className="auth-title">
            {isIapMode ? 'SSO sign-in required' : 'Sign in to GWS JIT'}
          </h1>
          <p className="auth-subtitle">
            {isIapMode
              ? 'Authentication is managed by Google Cloud Identity-Aware Proxy.'
              : 'Temporary privileged access and orphan attestation for Google Workspace.'}
          </p>
        </div>

        <div className="auth-panel">
          {isIapMode ? (
            <>
              <div className="callout callout--danger" role="alert">
                <ShieldAlert size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>
                  {iapError ||
                    'Your IAP session could not be verified or your account has not been added to gws-jit yet.'}
                </span>
              </div>

              {onRetryAuth && (
                <button
                  type="button"
                  className="btn btn-primary btn-block"
                  onClick={onRetryAuth}
                >
                  <RefreshCw size={14} />
                  Retry verification
                </button>
              )}
            </>
          ) : (
            <>
              {error && (
                <div className="callout callout--danger" role="alert">
                  <AlertCircle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <span>{error}</span>
                </div>
              )}

              <form onSubmit={handleLogin}>
                <div className="field">
                  <label htmlFor="email" className="field-label">Email</label>
                  <input
                    id="email"
                    type="email"
                    className="input"
                    placeholder="you@company.com"
                    autoComplete="email"
                    autoFocus
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                  />
                </div>

                <div className="field">
                  <label htmlFor="password" className="field-label">Password</label>
                  <div className="input-wrap">
                    <input
                      id="password"
                      type={showPassword ? 'text' : 'password'}
                      className="input input--with-trail"
                      placeholder="••••••••"
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required
                    />
                    <button
                      type="button"
                      className="input-trail-btn"
                      onClick={() => setShowPassword(!showPassword)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                    >
                      {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  className="btn btn-primary btn-block"
                  style={{ marginTop: '1.15rem' }}
                  disabled={loading}
                >
                  {loading ? 'Signing in...' : 'Continue'}
                </button>
              </form>
            </>
          )}
        </div>

        {!isIapMode && showBootstrapHint && (
          <>
            <div className="auth-dev-bar">
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: '0.875rem', fontWeight: 600 }}>Local sandbox admin</div>
                <div className="text-muted" style={{ fontSize: '0.82rem' }}>
                  superadmin@company.com
                </div>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleQuickFill}
              >
                Use credentials
              </button>
            </div>

            <p className="auth-footer">
              Change the default password under Users before production use, or enable{' '}
              <code>AUTH_MODE=IAP</code>.
            </p>
          </>
        )}
      </main>
    </div>
  );
}
