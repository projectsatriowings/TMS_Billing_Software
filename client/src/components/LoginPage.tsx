import React, { useState, useEffect } from 'react';
import { Capacitor } from '@capacitor/core';
import { api, setToken, type User, type Shop } from '../api';
import './auth/modernLogin.css';

const StoreLogoIcon: React.FC<{ size?: number }> = ({ size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    <polyline points="9 22 9 12 15 12 15 22" />
  </svg>
);

const MailIcon: React.FC<{ size?: number }> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z" />
    <polyline points="22,6 12,13 2,6" />
  </svg>
);

const LockIcon: React.FC<{ size?: number }> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
);

/** 3D extruded architectural illustration tinted in the Admin Deep Plum palette */
const StoreIllustration: React.FC = () => (
  <svg className="rl-illustration-svg" viewBox="0 0 460 280" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="plumFaceLight" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor="#FFFFFF" />
        <stop offset="100%" stopColor="#F5EDF4" />
      </linearGradient>
      <linearGradient id="plumFaceMid" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stopColor="#F3EBF4" />
        <stop offset="100%" stopColor="#DFD0E2" />
      </linearGradient>
      <linearGradient id="plumSide" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor="#866E88" />
        <stop offset="100%" stopColor="#49364A" />
      </linearGradient>
      <linearGradient id="plumSideSoft" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor="#C9B7CB" />
        <stop offset="100%" stopColor="#9B839E" />
      </linearGradient>
      <radialGradient id="floorShadow" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor="rgba(73, 54, 74, 0.22)" />
        <stop offset="100%" stopColor="rgba(73, 54, 74, 0)" />
      </radialGradient>
    </defs>

    {/* 3D Ground Depth Shadow */}
    <ellipse cx="230" cy="264" rx="205" ry="14" fill="url(#floorShadow)" />

    {/* Left 3D Building */}
    <polygon points="34,262 34,132 100,112 100,262" fill="url(#plumFaceMid)" stroke="#49364A" strokeWidth="2.2" strokeLinejoin="round" />
    <polygon points="100,262 100,112 118,122 118,262" fill="url(#plumSideSoft)" stroke="#49364A" strokeWidth="2.2" strokeLinejoin="round" />

    {/* Tall Center-Left 3D Building */}
    <polygon points="112,262 112,72 184,48 184,262" fill="url(#plumFaceLight)" stroke="#49364A" strokeWidth="2.2" strokeLinejoin="round" />
    <polygon points="184,262 184,48 206,62 206,262" fill="url(#plumSide)" stroke="#49364A" strokeWidth="2.2" strokeLinejoin="round" />
    <line x1="130" y1="88" x2="130" y2="240" stroke="#49364A" strokeWidth="2" strokeLinecap="round" />
    <line x1="148" y1="82" x2="148" y2="240" stroke="#49364A" strokeWidth="2" strokeLinecap="round" />
    <line x1="166" y1="76" x2="166" y2="240" stroke="#49364A" strokeWidth="2" strokeLinecap="round" />

    {/* Center 3D Storefront Block */}
    <polygon points="196,262 196,118 258,136 258,262" fill="url(#plumFaceMid)" stroke="#49364A" strokeWidth="2.2" strokeLinejoin="round" />
    <polygon points="258,262 258,136 276,144 276,262" fill="url(#plumSideSoft)" stroke="#49364A" strokeWidth="2.2" strokeLinejoin="round" />

    {/* Main Tall 3D Tower */}
    <polygon points="266,262 266,42 352,42 352,262" fill="url(#plumFaceLight)" stroke="#49364A" strokeWidth="2.2" strokeLinejoin="round" />
    <polygon points="352,262 352,42 378,56 378,262" fill="url(#plumSide)" stroke="#49364A" strokeWidth="2.2" strokeLinejoin="round" />
    {[62, 88, 114, 140, 166].map((y) => (
      <g key={y}>
        <rect x="282" y={y} width="10" height="14" rx="2" fill="#EADFE8" stroke="#49364A" strokeWidth="1.6" />
        <rect x="304" y={y} width="10" height="14" rx="2" fill="#EADFE8" stroke="#49364A" strokeWidth="1.6" />
        <rect x="326" y={y} width="10" height="14" rx="2" fill="#EADFE8" stroke="#49364A" strokeWidth="1.6" />
      </g>
    ))}

    {/* Right 3D Wing */}
    <polygon points="366,262 366,86 414,104 414,262" fill="url(#plumFaceMid)" stroke="#49364A" strokeWidth="2.2" strokeLinejoin="round" />
    <polygon points="414,262 414,104 430,114 430,262" fill="url(#plumSideSoft)" stroke="#49364A" strokeWidth="2.2" strokeLinejoin="round" />

    {/* 3D Shaded Foliage Trees */}
    <g>
      <circle cx="80" cy="212" r="19" fill="#EADFE8" stroke="#49364A" strokeWidth="2.2" />
      <path d="M80 193a19 19 0 0 1 0 38c6 0 12-8 12-19s-6-19-12-19z" fill="#D5C2D6" />
      <line x1="80" y1="224" x2="80" y2="262" stroke="#49364A" strokeWidth="2.4" strokeLinecap="round" />
    </g>
    <g>
      <circle cx="230" cy="202" r="22" fill="#F5EDF4" stroke="#49364A" strokeWidth="2.2" />
      <path d="M230 180a22 22 0 0 1 0 44c7 0 14-10 14-22s-7-22-14-22z" fill="#DFD0E2" />
      <line x1="230" y1="216" x2="230" y2="262" stroke="#49364A" strokeWidth="2.4" strokeLinecap="round" />
    </g>
    <g>
      <circle cx="392" cy="218" r="16" fill="#EADFE8" stroke="#49364A" strokeWidth="2.2" />
      <path d="M392 202a16 16 0 0 1 0 32c5 0 10-7 10-16s-5-16-10-16z" fill="#D5C2D6" />
      <line x1="392" y1="228" x2="392" y2="262" stroke="#49364A" strokeWidth="2.4" strokeLinecap="round" />
    </g>
  </svg>
);

interface LoginPageProps {
  initialRole?: 'super_admin' | 'store_manager' | 'cashier';
  onSuccess: (data: { token: string; user: User; shop: Shop }) => void;
  onNavigateRegister: () => void;
  onBackToHome?: () => void;
  onRequirePasswordChange?: (params: {
    changeToken: string;
    tempPassword?: string;
    identifier?: string;
  }) => void;
}

export const LoginPage: React.FC<LoginPageProps> = ({
  onSuccess,
  onRequirePasswordChange,
}) => {
  // Sync store_manager module toggle from server for downstream views without showing role tabs
  useEffect(() => {
    let active = true;
    api<{ success: boolean; storeManagerEnabled: boolean }>('/api/auth/features')
      .then((res) => {
        if (active && res && typeof res.storeManagerEnabled === 'boolean') {
          try {
            localStorage.setItem('feature_store_manager_enabled', String(res.storeManagerEnabled));
          } catch {}
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // No demo logins prefilled
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [error, setError] = useState<string>('');
  const [isLoading, setIsLoading] = useState(false);

  // Forgot password modal state
  const [showForgotModal, setShowForgotModal] = useState(false);
  const [forgotIdentifier, setForgotIdentifier] = useState('');
  const [forgotStatus, setForgotStatus] = useState<{ message: string; isError: boolean } | null>(null);
  const [isSendingReset, setIsSendingReset] = useState(false);

  // Desktop Software Download modal state
  const [showDownloadModal, setShowDownloadModal] = useState(false);
  const [isInstalled, setIsInstalled] = useState(() => {
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as any).standalone === true ||
      Boolean((window as any).electronAPI)
    );
  });

  useEffect(() => {
    const installedHandler = () => setIsInstalled(true);
    window.addEventListener('appinstalled', installedHandler);
    return () => window.removeEventListener('appinstalled', installedHandler);
  }, []);

  const triggerDownload = (url: string, filename: string) => {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const handleDownloadZip = () => {
    triggerDownload('/api/download/desktop-zip', 'Atriowings-Billing-Windows-Setup.zip');
  };

  const handleDownloadInstaller = () => {
    triggerDownload('/api/download/desktop', 'Atriowings Billing Software Setup 0.1.0.exe');
  };

  const handleDownloadApk = () => {
    triggerDownload('/api/download/android', 'Atriowings-Billing.apk');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (!email.trim() || !password) {
      setError('Please provide both your email/username and password.');
      return;
    }

    setIsLoading(true);
    try {
      const data = await api<{
        token?: string;
        user?: User;
        shop?: Shop;
        requirePasswordChange?: boolean;
        changeToken?: string;
      }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: email.trim(), identifier: email.trim(), password }),
      });

      if (data.requirePasswordChange && data.changeToken) {
        if (onRequirePasswordChange) {
          onRequirePasswordChange({
            changeToken: data.changeToken,
            tempPassword: password,
            identifier: email.trim(),
          });
        }
        return;
      }

      if (data.token && data.user && data.shop) {
        setToken(data.token);
        try {
          localStorage.setItem('user', JSON.stringify(data.user));
          localStorage.setItem('shop', JSON.stringify(data.shop));
          sessionStorage.setItem('user', JSON.stringify(data.user));
          sessionStorage.setItem('shop', JSON.stringify(data.shop));
        } catch { }
        onSuccess(data as { token: string; user: User; shop: Shop });
      }
    } catch (err: any) {
      setError(err?.message || 'Invalid credentials. Please verify your email/username and password.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleSendForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!forgotIdentifier.trim()) {
      setForgotStatus({ message: 'Please enter your username or registered email address.', isError: true });
      return;
    }

    setIsSendingReset(true);
    setForgotStatus(null);
    try {
      await api<{ ok: boolean; message: string }>('/api/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ identifier: forgotIdentifier.trim() }),
      });
      setForgotStatus({
        message: 'If an account with this identifier exists, a password reset link has been dispatched to your email.',
        isError: false,
      });
    } catch (err: any) {
      setForgotStatus({
        message: err?.message || 'Unable to process password reset request at this time.',
        isError: true,
      });
    } finally {
      setIsSendingReset(false);
    }
  };

  return (
    <div className="rl-page">
      <div className="rl-card">
        {/* LEFT COLUMN: Admin Soft Plum Sign-In Form */}
        <div className="rl-left">
          <div className="rl-brand" title="Atriowings Billing Software">
            <img
              src="/logo-transparent.png"
              alt="Atriowings Billing Software"
              style={{ width: '54px', height: '54px', objectFit: 'contain', flexShrink: 0 }}
            />
            <span className="rl-brand-name">Atriowings Billing Software</span>
          </div>

          <div className="rl-form-wrap">
            <h1 className="rl-heading">Sign In</h1>
            <p className="rl-subheading">Welcome back! Please enter your details to continue</p>

            {error && (
              <div className="modern-error-banner" role="alert" style={{ marginBottom: '1rem' }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4">
                  <circle cx="12" cy="12" r="10"></circle>
                  <line x1="12" y1="8" x2="12" y2="12"></line>
                  <line x1="12" y1="16" x2="12.01" y2="16"></line>
                </svg>
                <span>{error}</span>
              </div>
            )}

            <form onSubmit={handleSubmit} className="rl-form">
              <div className="rl-field-group">
                <label className="rl-label" htmlFor="rl-email">
                  Email or Username *
                </label>
                <div className="rl-input-wrap">
                  <span className="rl-input-icon">
                    <MailIcon size={16} />
                  </span>
                  <input
                    id="rl-email"
                    type="text"
                    className="rl-input"
                    required
                    autoFocus
                    placeholder="Enter email or username"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="username"
                  />
                </div>
              </div>

              <div className="rl-field-group">
                <label className="rl-label" htmlFor="rl-password">
                  Password *
                </label>
                <div className="rl-input-wrap">
                  <span className="rl-input-icon">
                    <LockIcon size={16} />
                  </span>
                  <input
                    id="rl-password"
                    type={showPassword ? 'text' : 'password'}
                    className="rl-input"
                    required
                    placeholder="Enter password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="current-password"
                  />
                  <button
                    type="button"
                    className="rl-pwd-toggle"
                    onClick={() => setShowPassword(!showPassword)}
                    title={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? (
                      <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
                        <line x1="1" y1="1" x2="23" y2="23" />
                      </svg>
                    ) : (
                      <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                        <circle cx="12" cy="12" r="3" />
                      </svg>
                    )}
                  </button>
                </div>
              </div>

              <button type="submit" className="rl-submit-btn" disabled={isLoading}>
                {isLoading ? 'Signing in...' : 'Sign in'}
              </button>
            </form>
          </div>

          <div className="rl-footer-links">
            {!isInstalled && !Capacitor.isNativePlatform() && (
              <button type="button" className="rl-download-link" onClick={() => setShowDownloadModal(true)}>
                Download Desktop &amp; Mobile App
              </button>
            )}
            <span>©2026 Atriowings All rights reserved.</span>
          </div>
        </div>

        {/* RIGHT COLUMN: Pure White Editorial Quote & Illustration */}
        <div className="rl-right">
          <div className="rl-quote-block">
            <span className="rl-quote-mark" aria-hidden="true">“</span>
            <p className="rl-quote-text">
              Fast barcode POS billing, GST retail &amp; wholesale invoices, live multi-branch stock tracking, and effortless daily register closing—built for Atriowings Billing Software.
            </p>
            <span className="rl-quote-mark closing" aria-hidden="true">”</span>

            <div className="rl-author-row">
              <img
                src="/logo-transparent.png"
                alt="Atriowings Billing Software"
                style={{ width: '48px', height: '48px', objectFit: 'contain', flexShrink: 0 }}
              />
              <div>
                <div className="rl-author-name">Atriowings Billing Software</div>
                <div className="rl-author-sub">POS Counter, GST Invoicing &amp; Inventory Hub</div>
              </div>
            </div>
          </div>

          <div className="rl-illustration-wrap">
            <StoreIllustration />
          </div>
        </div>
      </div>

      {/* Modern Forgot Password Modal */}
      {showForgotModal && (
        <div
          className="login-forgot-modal-backdrop"
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.65)',
            backdropFilter: 'blur(4px)',
            WebkitBackdropFilter: 'blur(4px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
            padding: '1.5rem 1rem',
            boxSizing: 'border-box',
          }}
          onClick={() => setShowForgotModal(false)}
        >
          <div
            className="login-forgot-modal-card"
            style={{
              width: '100%',
              maxWidth: '460px',
              maxHeight: 'calc(100dvh - 32px)',
              overflowY: 'auto',
              background: '#FFFFFF',
              borderRadius: '20px',
              padding: '2rem',
              boxShadow: '0 20px 40px rgba(0, 0, 0, 0.2)',
              display: 'flex',
              flexDirection: 'column',
              gap: '1.25rem',
              boxSizing: 'border-box',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <h3 style={{ margin: 0, fontSize: '1.3rem', fontWeight: 800, color: '#0F172A' }}>
                Reset Your Password
              </h3>
              <button
                type="button"
                style={{ background: 'none', border: 'none', fontSize: '1.25rem', cursor: 'pointer', color: '#94A3B8' }}
                onClick={() => setShowForgotModal(false)}
              >
                ✕
              </button>
            </div>

            <p style={{ margin: 0, fontSize: '0.85rem', color: '#64748B', lineHeight: '1.5' }}>
              Enter your username or registered email address. We&apos;ll send you a secure link to reset your credentials.
            </p>

            {forgotStatus && (
              <div
                style={{
                  padding: '0.75rem 1rem',
                  borderRadius: '10px',
                  fontSize: '0.825rem',
                  fontWeight: 600,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.5rem',
                  background: forgotStatus.isError ? '#FEE2E2' : '#DCFCE7',
                  color: forgotStatus.isError ? '#B91C1C' : '#15803D',
                  border: `1px solid ${forgotStatus.isError ? '#FCA5A5' : '#86EFAC'}`,
                }}
              >
                <span>{forgotStatus.isError ? '⚠️' : '✅'}</span>
                <span>{forgotStatus.message}</span>
              </div>
            )}

            <form onSubmit={handleSendForgotPassword} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div className="modern-input-group">
                <label className="modern-label" htmlFor="forgot-identifier">
                  <span>Username or Registered Email</span>
                </label>
                <input
                  id="forgot-identifier"
                  type="text"
                  className="modern-input"
                  placeholder="Enter username or email"
                  value={forgotIdentifier}
                  onChange={(e) => setForgotIdentifier(e.target.value)}
                  required
                  style={{ paddingLeft: '1rem' }}
                />
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '0.75rem', marginTop: '0.5rem' }}>
                <button
                  type="button"
                  style={{
                    background: '#F1F5F9',
                    border: 'none',
                    padding: '0.65rem 1.15rem',
                    borderRadius: '10px',
                    fontWeight: 700,
                    fontSize: '0.85rem',
                    color: '#475569',
                    cursor: 'pointer',
                  }}
                  onClick={() => setShowForgotModal(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="modern-btn-submit"
                  style={{ width: 'auto', padding: '0.65rem 1.25rem', marginTop: 0 }}
                  disabled={isSendingReset}
                >
                  {isSendingReset ? 'Sending...' : 'Send Reset Link'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modern Desktop Software Download Modal */}
      {showDownloadModal && (
        <div
          className="login-download-modal-backdrop"
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.72)',
            backdropFilter: 'blur(6px)',
            WebkitBackdropFilter: 'blur(6px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
            padding: '1.25rem 1rem',
            boxSizing: 'border-box',
          }}
          onClick={() => setShowDownloadModal(false)}
        >
          <div
            className="login-download-modal-card"
            style={{
              width: '100%',
              maxWidth: '520px',
              background: '#FFFFFF',
              borderRadius: '24px',
              padding: '2rem',
              boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.25)',
              display: 'flex',
              flexDirection: 'column',
              gap: '1.25rem',
              maxHeight: 'calc(100dvh - 32px)',
              overflowY: 'auto',
              boxSizing: 'border-box',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
                <img
                  src="/logo-transparent.png"
                  alt="Atriowings Billing Software"
                  style={{
                    width: '54px',
                    height: '54px',
                    objectFit: 'contain',
                  }}
                />
                <div>
                  <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 800, color: '#0F172A', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    Atriowings Software Download
                    <span style={{ fontSize: '0.7rem', background: '#F5EDF4', color: '#49364A', padding: '2px 8px', borderRadius: '9999px', fontWeight: 700 }}>
                      v0.1.0
                    </span>
                  </h3>
                  <p style={{ margin: '3px 0 0', fontSize: '0.8rem', color: '#64748B' }}>
                    Full Windows installer (.exe) &amp; Android mobile app (.apk)
                  </p>
                </div>
              </div>
              <button
                type="button"
                style={{
                  background: '#F1F5F9',
                  border: 'none',
                  borderRadius: '50%',
                  width: '32px',
                  height: '32px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: '1rem',
                  cursor: 'pointer',
                  color: '#64748B',
                }}
                onClick={() => setShowDownloadModal(false)}
              >
                ✕
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', marginTop: '0.25rem' }}>
              <button
                type="button"
                onClick={handleDownloadZip}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '0.65rem',
                  padding: '0.9rem 1.25rem',
                  borderRadius: '14px',
                  backgroundColor: '#49364A',
                  color: '#FFFFFF',
                  border: 'none',
                  fontSize: '0.95rem',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                <span>Download Windows Setup (.zip — Recommended)</span>
              </button>

              <button
                type="button"
                onClick={handleDownloadInstaller}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '0.55rem',
                  padding: '0.72rem 1rem',
                  borderRadius: '12px',
                  background: '#FAF6FA',
                  color: '#49364A',
                  border: '1.5px solid #D9CBD9',
                  fontSize: '0.84rem',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                <span>Direct Windows Installer (.exe)</span>
              </button>

              <button
                type="button"
                onClick={handleDownloadApk}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '0.55rem',
                  padding: '0.7rem 1rem',
                  borderRadius: '12px',
                  background: '#F8FAFC',
                  color: '#475569',
                  border: '1.5px solid #E2E8F0',
                  fontSize: '0.825rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                <span>Download Android App (.apk)</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
