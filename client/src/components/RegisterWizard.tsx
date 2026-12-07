import React, { useState } from 'react';
import { BUSINESS_TYPES_META } from './businessTypes';
import { STATES } from '../../../shared/states';
import { api, setToken, type User, type Shop, type CustomerSubscription } from '../api';
import './auth/registerWizard.css';

interface RegisterWizardProps {
  initialBusinessType?: string;
  onSuccess: (data: { token: string; user: User; shop: Shop; subscription?: CustomerSubscription | null }) => void;
  onBackToHome: () => void;
  onNavigateLogin: () => void;
}

const PLAN_CARDS = [
  {
    code: 'STANDARD' as const,
    title: 'Standard',
    price: '₹999 / mo',
    badge: 'Single Store',
    summary: '1 Store · 3 Counters · 3,000 Products · POS & GST',
  },
  {
    code: 'PRO' as const,
    title: 'Pro',
    price: '₹2,499 / mo',
    badge: 'Multi-Store',
    summary: '3 or 5 Stores · Stock Transfers · Wholesale · Vision OCR',
  },
  {
    code: 'PREMIUM' as const,
    title: 'Premium',
    price: '₹4,999 / mo',
    badge: 'Enterprise',
    summary: 'Unlimited Stores & Products · Dedicated Neon DB · Priority AI OCR',
  },
];

export const RegisterWizard: React.FC<RegisterWizardProps> = ({
  initialBusinessType = 'retail',
  onSuccess,
  onBackToHome,
  onNavigateLogin,
}) => {
  const [error, setError] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [showMoreOptions, setShowMoreOptions] = useState<boolean>(false);

  // Essential Quick-Start Fields (optimized for trial users)
  const [businessName, setBusinessName] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [ownerPhone, setOwnerPhone] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [password, setPassword] = useState('');

  // Trial enabled by default so desktop/trial users get instant access without friction
  const [startTrial, setStartTrial] = useState<boolean>(true);

  // Optional Details (collapsed under "More Options")
  const [selectedPlan, setSelectedPlan] = useState<'STANDARD' | 'PRO' | 'PREMIUM'>('STANDARD');
  const [proStoreOption, setProStoreOption] = useState<3 | 5>(3);
  const [businessType, setBusinessType] = useState<string>(initialBusinessType || 'retail');
  const [businessAddress, setBusinessAddress] = useState('');
  const [stateCode, setStateCode] = useState('33');
  const [gstin, setGstin] = useState('');
  const [invoicePrefix, setInvoicePrefix] = useState('INV');
  const [language, setLanguage] = useState<'en' | 'ta' | 'hi'>('en');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (!businessName.trim()) return setError('Shop / Business Name is required.');
    if (!ownerName.trim()) return setError('Your Name is required.');
    const phoneDigits = ownerPhone.replace(/\D/g, '');
    if (phoneDigits && (phoneDigits.length < 10 || phoneDigits.length > 13)) {
      return setError('Please enter a valid 10-digit mobile number.');
    }
    if (!ownerEmail.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(ownerEmail.trim())) {
      return setError('Please enter a valid email address.');
    }
    if (password.length < 8) {
      return setError('Password must be at least 8 characters long.');
    }
    if (gstin.trim() && gstin.trim().length !== 15) {
      return setError('GSTIN must be 15 characters if provided.');
    }
    if (invoicePrefix.trim() && !/^[A-Za-z0-9]{1,6}$/.test(invoicePrefix.trim())) {
      return setError('Invoice prefix must be 1 to 6 letters or digits.');
    }

    setIsSubmitting(true);
    try {
      const payload: Record<string, any> = {
        name: businessName.trim(),
        businessType: businessType || 'retail',
        ownerName: ownerName.trim(),
        email: ownerEmail.trim().toLowerCase(),
        password,
        phone: phoneDigits || undefined,
        address: businessAddress.trim() || undefined,
        stateCode: stateCode || '33',
        gstin: gstin.trim() ? gstin.trim().toUpperCase() : undefined,
        invoicePrefix: invoicePrefix.trim().toUpperCase() || 'INV',
        language,
        planCode: selectedPlan,
        proStoreOption: selectedPlan === 'PRO' ? proStoreOption : undefined,
        startTrial,
      };
      const res = await api<{ token: string; user: User; shop: Shop; subscription?: CustomerSubscription | null }>('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setToken(res.token);
      try {
        localStorage.setItem('user', JSON.stringify(res.user));
        localStorage.setItem('shop', JSON.stringify(res.shop));
        localStorage.setItem('app_account_onboarded', 'true');
        sessionStorage.setItem('user', JSON.stringify(res.user));
        sessionStorage.setItem('shop', JSON.stringify(res.shop));
      } catch {}
      onSuccess(res);
    } catch (err: any) {
      setError(err.message || 'Registration failed.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="plum-reg-page">
      <header className="plum-reg-topbar">
        <div className="plum-reg-topbar-inner">
          <div onClick={onBackToHome} style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', cursor: 'pointer' }}>
            <span style={{ fontSize: '1.2rem' }}>⚡</span>
            <span style={{ fontWeight: 800, fontSize: '1.05rem', letterSpacing: '-0.01em' }}>A2Z Billing SaaS</span>
            <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: 'rgba(255,255,255,0.14)', border: '1px solid rgba(255,255,255,0.22)' }}>
              14-Day Free Trial
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
            <button
              type="button"
              onClick={onNavigateLogin}
              style={{ background: '#ffffff', border: 'none', color: '#261427', borderRadius: '999px', padding: '0.45rem 1rem', fontSize: '0.82rem', fontWeight: 700, cursor: 'pointer' }}
            >
              Already Registered? Login
            </button>
          </div>
        </div>
      </header>

      <div className="plum-reg-shell">
        <aside className="plum-reg-sidebar">
          <div>
            <span style={{ fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em', color: '#e6d7e8' }}>
              Quick Start
            </span>
            <h3 style={{ margin: '0.35rem 0 0.25rem', fontSize: '1.2rem', fontWeight: 800 }}>Start Your Free Trial</h3>
            <p style={{ margin: 0, fontSize: '0.8rem', color: 'rgba(255,255,255,0.75)' }}>
              Ready in under 30 seconds — only 5 basic details needed.
            </p>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            {[
              { num: '1', title: '14-Day Free Trial', subtitle: 'Instant access, no payment required today' },
              { num: '2', title: 'POS & GST Billing', subtitle: 'Fast barcode checkout, UPI & receipts' },
              { num: '3', title: 'Setup Store Later', subtitle: 'Add GSTIN, address & printers anytime in Settings' },
            ].map((item) => (
              <div key={item.num} className="plum-reg-step-item active" style={{ cursor: 'default' }}>
                <div className="plum-reg-step-circle">{item.num}</div>
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  <span style={{ fontSize: '0.88rem', fontWeight: 700 }}>{item.title}</span>
                  <span style={{ fontSize: '0.74rem', opacity: 0.78 }}>{item.subtitle}</span>
                </div>
              </div>
            ))}
          </div>

          <div style={{ background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '14px', padding: '0.9rem', fontSize: '0.78rem', lineHeight: 1.5, color: 'rgba(255,255,255,0.84)' }}>
            <div style={{ fontWeight: 800, marginBottom: '4px' }}>Already have an account?</div>
            <div style={{ marginBottom: '0.55rem' }}>Existing owners, managers & cashiers can sign in directly.</div>
            <button
              type="button"
              onClick={onNavigateLogin}
              style={{
                width: '100%',
                background: 'rgba(255,255,255,0.16)',
                border: '1px solid rgba(255,255,255,0.28)',
                color: '#ffffff',
                borderRadius: '8px',
                padding: '0.45rem 0.75rem',
                fontSize: '0.8rem',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              Sign In to Existing Account →
            </button>
          </div>
        </aside>

        <main className="plum-reg-main">
          <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div>
              <span style={{ fontSize: '0.74rem', fontWeight: 800, color: '#4a284b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Quick Registration
              </span>
              <h2 style={{ margin: '0.25rem 0 0.2rem', fontSize: '1.45rem', fontWeight: 800 }}>Create Your Store Account</h2>
              <p style={{ margin: 0, fontSize: '0.85rem', color: '#645566' }}>
                Fill in just your shop &amp; login details to begin right away.
              </p>
            </div>

            <div className="plum-reg-grid-2">
              <div>
                <label className="field-label">Shop / Business Name *</label>
                <input
                  type="text"
                  className="plum-reg-input"
                  value={businessName}
                  onChange={(e) => setBusinessName(e.target.value)}
                  placeholder="e.g. Sri Krishna Textiles"
                  autoFocus
                  required
                />
              </div>
              <div>
                <label className="field-label">Your Name *</label>
                <input
                  type="text"
                  className="plum-reg-input"
                  value={ownerName}
                  onChange={(e) => setOwnerName(e.target.value)}
                  placeholder="e.g. Ramesh Kumar"
                  required
                />
              </div>
            </div>

            <div className="plum-reg-grid-2">
              <div>
                <label className="field-label">Mobile Number</label>
                <input
                  type="tel"
                  className="plum-reg-input"
                  maxLength={10}
                  value={ownerPhone}
                  onChange={(e) => setOwnerPhone(e.target.value.replace(/\D/g, ''))}
                  placeholder="9876543210 (optional)"
                />
              </div>
              <div>
                <label className="field-label">Email (Login ID) *</label>
                <input
                  type="email"
                  className="plum-reg-input"
                  value={ownerEmail}
                  onChange={(e) => setOwnerEmail(e.target.value)}
                  placeholder="owner@yourstore.in"
                  required
                />
              </div>
            </div>

            <div>
              <label className="field-label">Password * (minimum 8 characters)</label>
              <div style={{ position: 'relative' }}>
                <input
                  type={showPassword ? 'text' : 'password'}
                  className="plum-reg-input"
                  style={{ width: '100%', paddingRight: '4.5rem' }}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Create a password (min 8 characters)"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  style={{
                    position: 'absolute',
                    right: '0.75rem',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    background: 'transparent',
                    border: 'none',
                    color: '#4a284b',
                    fontSize: '0.78rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  {showPassword ? 'Hide' : 'Show'}
                </button>
              </div>
            </div>

            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                padding: '0.75rem 0.9rem',
                borderRadius: '12px',
                background: startTrial ? '#f5eff7' : '#faf8fb',
                border: `1px solid ${startTrial ? '#7c3aed' : '#e6dce8'}`,
                fontSize: '0.86rem',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              <input type="checkbox" checked={startTrial} onChange={(e) => setStartTrial(e.target.checked)} />
              <span>
                Start with a <strong>14-day Free Trial</strong> (Recommended — instant access, pay later)
              </span>
            </label>

            <div>
              <button
                type="button"
                onClick={() => setShowMoreOptions((prev) => !prev)}
                className="link-action-btn"
                style={{ fontSize: '0.82rem', fontWeight: 700 }}
              >
                {showMoreOptions ? '▾ Hide Optional Details (Plan, GSTIN, Address)' : '▸ Optional Details (Plan, Business Type, GSTIN, Address)'}
              </button>

              {showMoreOptions && (
                <div style={{ marginTop: '0.85rem', padding: '1rem', borderRadius: '12px', border: '1px solid #e6dce8', background: '#faf8fb', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
                  <div className="plum-reg-plan-grid">
                    {PLAN_CARDS.map((p) => {
                      const active = selectedPlan === p.code;
                      return (
                        <button
                          type="button"
                          key={p.code}
                          onClick={() => setSelectedPlan(p.code)}
                          className={`plum-reg-plan-card ${active ? 'active' : ''}`}
                        >
                          <div className="plum-reg-plan-head">
                            <span className="plum-reg-plan-name">{p.title}</span>
                            <span className="plum-reg-plan-tag">{p.badge}</span>
                          </div>
                          <div style={{ fontSize: '1.05rem', fontWeight: 800, color: '#3b1e36' }}>{p.price}</div>
                          <div style={{ fontSize: '0.74rem', color: '#645566' }}>{p.summary}</div>
                        </button>
                      );
                    })}
                  </div>

                  {selectedPlan === 'PRO' && (
                    <div className="plum-reg-pro-stores">
                      <label className="field-label" style={{ margin: 0 }}>Pro Plan Store Count</label>
                      <div className="plum-reg-pro-store-row">
                        {[3, 5].map((cnt) => (
                          <button
                            type="button"
                            key={cnt}
                            className={`plum-reg-pro-store-btn ${proStoreOption === cnt ? 'active' : ''}`}
                            onClick={() => setProStoreOption(cnt as 3 | 5)}
                          >
                            <strong>{cnt} Stores</strong>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="plum-reg-grid-3">
                    <div>
                      <label className="field-label">Business Type</label>
                      <select className="plum-reg-input" value={businessType} onChange={(e) => setBusinessType(e.target.value)}>
                        {BUSINESS_TYPES_META.map((b) => (
                          <option key={b.id} value={b.id}>{b.title}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="field-label">State / UT</label>
                      <select className="plum-reg-input" value={stateCode} onChange={(e) => setStateCode(e.target.value)}>
                        {STATES.map((s) => (
                          <option key={s.code} value={s.code}>{s.code} - {s.name}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="field-label">GSTIN (Optional)</label>
                      <input type="text" className="plum-reg-input" maxLength={15} value={gstin} onChange={(e) => setGstin(e.target.value.toUpperCase())} placeholder="15-char GSTIN" />
                    </div>
                  </div>

                  <div className="plum-reg-grid-3">
                    <div style={{ gridColumn: 'span 2' }}>
                      <label className="field-label">Address (Optional)</label>
                      <input type="text" className="plum-reg-input" value={businessAddress} onChange={(e) => setBusinessAddress(e.target.value)} placeholder="Street, City (can be added later)" />
                    </div>
                    <div>
                      <label className="field-label">Language / Prefix</label>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <input type="text" className="plum-reg-input" style={{ width: '76px' }} maxLength={6} value={invoicePrefix} onChange={(e) => setInvoicePrefix(e.target.value.toUpperCase())} placeholder="INV" />
                        <select className="plum-reg-input" value={language} onChange={(e) => setLanguage(e.target.value as 'en' | 'ta' | 'hi')}>
                          <option value="en">EN</option>
                          <option value="ta">தமிழ்</option>
                          <option value="hi">हिन्दी</option>
                        </select>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {error && <div className="wizard-error-banner">{error}</div>}

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginTop: '0.25rem' }}>
              <button type="button" onClick={onNavigateLogin} className="link-action-btn">
                Already have an account? Sign In →
              </button>
              <button type="submit" className="plum-reg-submit-btn" disabled={isSubmitting}>
                {isSubmitting
                  ? 'Creating Account...'
                  : startTrial
                    ? 'Start 14-Day Free Trial →'
                    : 'Create Business Account →'}
              </button>
            </div>
          </form>
        </main>
      </div>
    </div>
  );
};
