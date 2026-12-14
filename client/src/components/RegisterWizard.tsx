import React, { useEffect, useMemo, useState } from 'react';
import {
  Store,
  User as UserIcon,
  Lock,
  Eye,
  EyeOff,
  Sparkles,
  ShieldCheck,
  Crown,
  CreditCard,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Check,
} from 'lucide-react';
import { BUSINESS_TYPES_META } from './businessTypes';
import { STATES } from '../../../shared/states';
import { DEFAULT_PLAN_DEFINITIONS, type SubscriptionPlan } from '../../../shared/plans';
import { api, requestPlanRenewalOrUpgrade, setToken, type User, type Shop, type CustomerSubscription } from '../api';
import { RazorpayCheckout } from './payment/RazorpayCheckout';
import './auth/registerWizard.css';

interface RegisterWizardProps {
  initialBusinessType?: string;
  onSuccess: (data: { token: string; user: User; shop: Shop; subscription?: CustomerSubscription | null }) => void;
  onBackToHome: () => void;
  onNavigateLogin: () => void;
}

function fmtRupeesCompact(minor: number): string {
  const r = Math.round(Number(minor || 0) / 100);
  return `₹${r.toLocaleString('en-IN')}`;
}

export const RegisterWizard: React.FC<RegisterWizardProps> = ({
  initialBusinessType = 'retail',
  onSuccess,
  onBackToHome,
  onNavigateLogin,
}) => {
  const [step, setStep] = useState<1 | 2>(1);
  const [error, setError] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [showMoreOptions, setShowMoreOptions] = useState<boolean>(false);

  // Essential Store & Owner fields
  const [businessName, setBusinessName] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [ownerPhone, setOwnerPhone] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [password, setPassword] = useState('');

  // Checked by default -> 7-Day Free Trial; Unchecking opens Plan selection inline
  const [startTrial, setStartTrial] = useState<boolean>(true);
  const [billingCycle, setBillingCycle] = useState<'monthly' | 'yearly'>('monthly');
  const [selectedPlan, setSelectedPlan] = useState<'STANDARD' | 'PRO' | 'PREMIUM'>('PRO');
  const [proStoreOption, setProStoreOption] = useState<3 | 5>(3);

  // Paid Step 2: created pending_payment account + optional manual payment reference fallback
  const [registeredAuth, setRegisteredAuth] = useState<{
    token: string;
    user: User;
    shop: Shop;
    subscription?: CustomerSubscription | null;
  } | null>(null);
  const [showManualFallback, setShowManualFallback] = useState(false);
  const [paymentRef, setPaymentRef] = useState('');
  const [paymentNotes, setPaymentNotes] = useState('');

  // Optional Store Configuration
  const [businessType, setBusinessType] = useState<string>(initialBusinessType || 'retail');
  const [businessAddress, setBusinessAddress] = useState('');
  const [stateCode, setStateCode] = useState('33');
  const [gstin, setGstin] = useState('');
  const [invoicePrefix, setInvoicePrefix] = useState('INV');
  const [language, setLanguage] = useState<'en' | 'ta' | 'hi'>('en');

  // Dynamic plans from backend (with fallback to defaults)
  const [plans, setPlans] = useState<SubscriptionPlan[]>(() =>
    DEFAULT_PLAN_DEFINITIONS.map((p) => ({
      ...p,
      active: true,
    }))
  );

  useEffect(() => {
    let active = true;
    api<{ success: boolean; plans: SubscriptionPlan[] }>('/api/auth/plans')
      .then((res) => {
        if (active && Array.isArray(res?.plans) && res.plans.length > 0) {
          setPlans(res.plans);
        }
      })
      .catch(() => {
        // Fallback plans already populated
      });
    return () => {
      active = false;
    };
  }, []);

  const planCards = useMemo(() => {
    const order = ['STANDARD', 'PRO', 'PREMIUM'] as const;
    return order.map((code) => {
      const found = plans.find((p) => String(p.code).toUpperCase() === code);
      const fallback = DEFAULT_PLAN_DEFINITIONS.find((p) => p.code === code)!;
      const p = found || { ...fallback, active: true };
      const priceMinor = billingCycle === 'yearly' ? p.yearlyPriceMinor : p.monthlyPriceMinor;
      const subtitle =
        code === 'STANDARD'
          ? '1 Branch • 3 Counters'
          : code === 'PRO'
            ? `${proStoreOption} Branches • Full POS & Stock`
            : 'Unlimited • B2B & Analytics';
      return {
        code,
        title: code === 'STANDARD' ? 'Standard' : code === 'PRO' ? 'Pro' : 'Premium',
        price: fmtRupeesCompact(priceMinor),
        unit: billingCycle === 'yearly' ? '/yr' : '/mo',
        priceMinor,
        subtitle,
      };
    });
  }, [plans, billingCycle, proStoreOption]);

  const activePlanCard = planCards.find((p) => p.code === selectedPlan) || planCards[1] || planCards[0];

  const validateStep1 = (): string | null => {
    if (!businessName.trim()) return 'Business / Shop Name is required.';
    if (!ownerName.trim()) return 'Your Name is required.';
    const phoneDigits = ownerPhone.replace(/\D/g, '');
    if (!phoneDigits || phoneDigits.length < 10 || phoneDigits.length > 13) {
      return 'Please enter a valid 10-digit mobile number.';
    }
    if (!ownerEmail.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(ownerEmail.trim())) {
      return 'Please enter a valid email address.';
    }
    if (password.length < 8) {
      return 'Password must be at least 8 characters long.';
    }
    if (gstin.trim() && gstin.trim().length !== 15) {
      return 'GSTIN must be 15 characters if provided.';
    }
    if (invoicePrefix.trim() && !/^[A-Za-z0-9]{1,6}$/.test(invoicePrefix.trim())) {
      return 'Invoice prefix must be 1 to 6 letters or digits.';
    }
    return null;
  };

  const performRegistration = async (opts?: { deferSuccess?: boolean }) => {
    const errMsg = validateStep1();
    if (errMsg) {
      setError(errMsg);
      setStep(1);
      return null;
    }
    setError('');
    setIsSubmitting(true);
    try {
      const phoneDigits = ownerPhone.replace(/\D/g, '');
      const payload: Record<string, any> = {
        name: businessName.trim(),
        businessType: businessType || 'retail',
        ownerName: ownerName.trim(),
        email: ownerEmail.trim().toLowerCase(),
        password,
        phone: phoneDigits,
        address: businessAddress.trim() || undefined,
        stateCode: stateCode || '33',
        gstin: gstin.trim() ? gstin.trim().toUpperCase() : undefined,
        invoicePrefix: invoicePrefix.trim().toUpperCase() || 'INV',
        language,
        planCode: startTrial ? 'STANDARD' : selectedPlan,
        proStoreOption: !startTrial && selectedPlan === 'PRO' ? proStoreOption : undefined,
        billingCycle: startTrial ? 'monthly' : billingCycle,
        paymentRef: !startTrial && paymentRef.trim() ? paymentRef.trim() : undefined,
        notes: !startTrial && paymentNotes.trim() ? paymentNotes.trim() : undefined,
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
      if (opts?.deferSuccess) {
        setRegisteredAuth(res);
        return res;
      }
      onSuccess(res);
      return res;
    } catch (err: any) {
      setError(err.message || 'Registration failed.');
      return null;
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleStep1Submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const errMsg = validateStep1();
    if (errMsg) {
      setError(errMsg);
      return;
    }
    setError('');
    if (!startTrial) {
      if (registeredAuth) {
        setStep(2);
        return;
      }
      const created = await performRegistration({ deferSuccess: true });
      if (created) {
        setStep(2);
      }
      return;
    }
    await performRegistration();
  };

  const handleManualStep2Submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!registeredAuth) {
      await performRegistration();
      return;
    }
    setError('');
    setIsSubmitting(true);
    try {
      const res = await requestPlanRenewalOrUpgrade({
        planCode: selectedPlan,
        proStoreOption: selectedPlan === 'PRO' ? proStoreOption : undefined,
        billingCycle,
        paymentRef: paymentRef.trim() || undefined,
        notes: paymentNotes.trim() || undefined,
      });
      onSuccess({
        ...registeredAuth,
        subscription: res.subscription,
      });
    } catch (err: any) {
      setError(err?.message || 'Failed to submit payment reference.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="plum-reg-page">
      <header className="plum-reg-topbar">
        <div className="plum-reg-topbar-inner">
          <div onClick={onBackToHome} style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', cursor: 'pointer' }}>
            <img
              src="/logo-transparent.png"
              alt="Atriowings Billing Software"
              style={{ width: '56px', height: '56px', objectFit: 'contain', flexShrink: 0 }}
            />
            <span style={{ fontWeight: 800, fontSize: '1.1rem', letterSpacing: '-0.01em' }}>Atriowings Billing Software</span>
            <span className="plum-reg-top-pill">QUICK SETUP</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
            <button
              type="button"
              className="plum-reg-top-signin-muted"
              onClick={onNavigateLogin}
            >
              Already have an account? Sign In
            </button>
            <button
              type="button"
              className="plum-reg-top-signin-btn"
              onClick={onNavigateLogin}
            >
              <ArrowLeft size={13} /> Sign In
            </button>
          </div>
        </div>
      </header>

      <div className="plum-reg-shell">
        <aside className="plum-reg-sidebar">
          <div>
            <span className="plum-reg-side-badge">
              {startTrial ? '7-DAY TRIAL' : 'PAID SETUP'}
            </span>
            <h3 style={{ margin: '0 0 0.35rem', fontSize: '1.15rem', fontWeight: 800 }}>Start Billing in 20s</h3>
            <p style={{ margin: 0, fontSize: '0.78rem', color: 'rgba(255,255,255,0.75)', lineHeight: 1.48 }}>
              {startTrial
                ? '7-day free trial lets you start billing immediately with zero plan selection needed now.'
                : 'Choose your subscription plan and complete payment to unlock your workspace.'}
            </p>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
            <div className={`plum-reg-step-item ${step === 1 ? 'active' : 'completed'}`}>
              <div className="plum-reg-step-circle">
                {step > 1 ? <Check size={15} /> : <Sparkles size={15} />}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                <span style={{ fontSize: '0.62rem', fontWeight: 800, letterSpacing: '0.06em', opacity: 0.72 }}>STEP 1</span>
                <span style={{ fontSize: '0.84rem', fontWeight: 700 }}>Store &amp; Owner Details</span>
                <span style={{ fontSize: '0.71rem', opacity: 0.76 }}>
                  {startTrial ? '7-Day Free Trial (Instant Access)' : 'Account & Plan Selection'}
                </span>
              </div>
            </div>

            {!startTrial && (
              <div className={`plum-reg-step-item ${step === 2 ? 'active' : ''}`}>
                <div className="plum-reg-step-circle">
                  <CreditCard size={15} />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  <span style={{ fontSize: '0.62rem', fontWeight: 800, letterSpacing: '0.06em', opacity: 0.72 }}>STEP 2</span>
                  <span style={{ fontSize: '0.84rem', fontWeight: 700 }}>Plan Payment</span>
                  <span style={{ fontSize: '0.71rem', opacity: 0.76 }}>Pay online or submit reference</span>
                </div>
              </div>
            )}
          </div>

          <div className="plum-reg-private-box">
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 800, color: '#ffffff', marginBottom: '4px', fontSize: '0.78rem' }}>
              <ShieldCheck size={15} /> Private Store Workspace
            </div>
            <div>
              Your store bills, products, customers, and reports stay completely isolated and private to your account.
            </div>
          </div>
        </aside>

        <main className="plum-reg-main">
          {step === 1 ? (
            <form onSubmit={handleStep1Submit} style={{ display: 'flex', flexDirection: 'column', gap: '0.95rem' }}>
              <div>
                <span className="plum-reg-signup-pill">
                  <Sparkles size={12} />
                  {startTrial ? '7-Day Free Trial Signup' : 'Paid Subscription Setup'}
                </span>
                <h2 style={{ margin: '0.15rem 0 0.2rem', fontSize: '1.38rem', fontWeight: 800, color: '#1a0f1b' }}>
                  Create Your Store Account
                </h2>
                <p style={{ margin: 0, fontSize: '0.82rem', color: '#645566' }}>
                  Enter your basic details to get started quickly. You can update GSTIN and address anytime in Settings.
                </p>
              </div>

              <div className="plum-reg-grid-2">
                <div>
                  <label className="plum-reg-field-label">
                    <Store size={13} /> Business / Shop Name *
                  </label>
                  <input
                    type="text"
                    className="plum-reg-input"
                    value={businessName}
                    onChange={(e) => setBusinessName(e.target.value)}
                    placeholder="e.g. Shree Krishna Mart"
                    autoFocus
                    required
                  />
                </div>
                <div>
                  <label className="plum-reg-field-label">
                    <UserIcon size={13} /> Your Name *
                  </label>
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
                  <label className="plum-reg-field-label">Mobile Number *</label>
                  <input
                    type="tel"
                    className="plum-reg-input"
                    maxLength={10}
                    value={ownerPhone}
                    onChange={(e) => setOwnerPhone(e.target.value.replace(/\D/g, ''))}
                    placeholder="9876543210"
                    required
                  />
                </div>
                <div>
                  <label className="plum-reg-field-label">Email (Login ID) *</label>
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
                <label className="plum-reg-field-label">
                  <Lock size={13} /> Create Password *
                </label>
                <div style={{ position: 'relative' }}>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    className="plum-reg-input"
                    style={{ width: '100%', paddingRight: '2.8rem' }}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Minimum 8 characters"
                    required
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    onClick={() => setShowPassword((prev) => !prev)}
                    style={{
                      position: 'absolute',
                      right: '0.75rem',
                      top: '50%',
                      transform: 'translateY(-50%)',
                      background: 'transparent',
                      border: 'none',
                      color: '#645566',
                      display: 'inline-flex',
                      alignItems: 'center',
                      cursor: 'pointer',
                    }}
                  >
                    {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
              </div>

              <label className={`plum-reg-trial-box ${startTrial ? 'checked' : ''}`}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '10px' }}>
                  <input
                    type="checkbox"
                    checked={startTrial}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setStartTrial(next);
                      if (next) setStep(1);
                    }}
                    style={{ width: '16px', height: '16px', accentColor: '#351d36', cursor: 'pointer' }}
                  />
                  <span>
                    Start with <strong>7-Day Free Trial</strong>{' '}
                    <span style={{ fontWeight: 500, color: '#645566' }}>(Recommended — instant POS access)</span>
                  </span>
                </span>
                <span className="plum-reg-no-card-pill">NO CARD REQUIRED</span>
              </label>

              {/* Inline Plan Selector opens automatically when Trial is unchecked */}
              {!startTrial && (
                <div className="plum-reg-plan-box">
                  <div className="plum-reg-plan-box-head">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '0.84rem', fontWeight: 800, color: '#261427' }}>
                      <Crown size={15} /> Select Your Subscription Plan *
                    </span>
                    <div className="plum-reg-cycle-pills">
                      <button
                        type="button"
                        className={`plum-reg-cycle-btn ${billingCycle === 'monthly' ? 'active' : ''}`}
                        onClick={() => setBillingCycle('monthly')}
                      >
                        Monthly
                      </button>
                      <button
                        type="button"
                        className={`plum-reg-cycle-btn ${billingCycle === 'yearly' ? 'active' : ''}`}
                        onClick={() => setBillingCycle('yearly')}
                      >
                        Yearly
                      </button>
                    </div>
                  </div>

                  <div className="plum-reg-plan-grid">
                    {planCards.map((p) => {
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
                            <span className="plum-reg-plan-tag">{active ? 'SELECTED' : 'CHOOSE'}</span>
                          </div>
                          <div>
                            <span style={{ fontSize: '1.05rem', fontWeight: 800, color: '#261427' }}>{p.price}</span>
                            <span style={{ fontSize: '0.72rem', fontWeight: 600, color: '#645566' }}>{p.unit}</span>
                          </div>
                          <div style={{ fontSize: '0.71rem', color: '#645566' }}>{p.subtitle}</div>
                        </button>
                      );
                    })}
                  </div>

                  {selectedPlan === 'PRO' && (
                    <div className="plum-reg-pro-stores">
                      <span style={{ fontSize: '0.75rem', fontWeight: 700, color: '#4a284b' }}>Pro Branch Pack:</span>
                      <div className="plum-reg-pro-store-row">
                        {[
                          { cnt: 3 as const, title: '3 Branches', sub: 'Up to 3 stores & managers' },
                          { cnt: 5 as const, title: '5 Branches', sub: 'Up to 5 stores & managers' },
                        ].map((opt) => (
                          <button
                            type="button"
                            key={opt.cnt}
                            className={`plum-reg-pro-store-btn ${proStoreOption === opt.cnt ? 'active' : ''}`}
                            onClick={() => setProStoreOption(opt.cnt)}
                          >
                            <strong style={{ fontSize: '0.84rem' }}>{opt.title}</strong>
                            <span className="plum-reg-pro-store-sub">{opt.sub}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div>
                <button
                  type="button"
                  onClick={() => setShowMoreOptions((prev) => !prev)}
                  className="link-action-btn"
                  style={{ fontSize: '0.78rem', fontWeight: 700, color: '#261427', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                >
                  {showMoreOptions ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  Optional: Add GSTIN or Store Address
                </button>

                {showMoreOptions && (
                  <div style={{ marginTop: '0.75rem', padding: '0.95rem', borderRadius: '12px', border: '1px solid #e6dce8', background: '#faf8fb', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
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
                        <label className="field-label">Store Address (Optional)</label>
                        <input type="text" className="plum-reg-input" value={businessAddress} onChange={(e) => setBusinessAddress(e.target.value)} placeholder="Street, City (can be added later)" />
                      </div>
                      <div>
                        <label className="field-label">Language / Prefix</label>
                        <div style={{ display: 'flex', gap: '6px' }}>
                          <input type="text" className="plum-reg-input" style={{ width: '72px' }} maxLength={6} value={invoicePrefix} onChange={(e) => setInvoicePrefix(e.target.value.toUpperCase())} placeholder="INV" />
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

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginTop: '0.35rem' }}>
                <button type="button" onClick={onNavigateLogin} className="link-action-btn" style={{ fontSize: '0.8rem', fontWeight: 600, color: '#261427' }}>
                  Already have an account? Sign In →
                </button>
                <button type="submit" className="plum-reg-submit-btn" disabled={isSubmitting}>
                  {isSubmitting
                    ? 'Creating Account...'
                    : startTrial
                      ? 'Start 7-Day Free Trial →'
                      : 'Continue to Payment →'}
                </button>
              </div>
            </form>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div>
                <span className="plum-reg-signup-pill">
                  <CreditCard size={12} /> Step 2 — Plan Payment
                </span>
                <h2 style={{ margin: '0.15rem 0 0.2rem', fontSize: '1.35rem', fontWeight: 800, color: '#1a0f1b' }}>
                  Complete Plan Payment
                </h2>
                <p style={{ margin: 0, fontSize: '0.82rem', color: '#645566' }}>
                  Pay securely with Razorpay to activate your {activePlanCard.title} Plan immediately.
                </p>
              </div>

              <RazorpayCheckout
                orderParams={{
                  planCode: selectedPlan,
                  billingCycle,
                  proStoreOption: selectedPlan === 'PRO' ? proStoreOption : undefined,
                }}
                amountLabel={`${activePlanCard.price}${activePlanCard.unit}`}
                title={`${activePlanCard.title} Plan ${selectedPlan === 'PRO' ? `(${proStoreOption} Branches)` : ''}`}
                subtitle={`${businessName} • ${billingCycle === 'yearly' ? 'Yearly' : 'Monthly'} billing cycle`}
                prefill={{
                  name: ownerName.trim(),
                  email: ownerEmail.trim().toLowerCase(),
                  contact: ownerPhone.replace(/\D/g, ''),
                }}
                buttonLabel={`Pay ${activePlanCard.price}${activePlanCard.unit} & Activate`}
                onSuccess={(result) => {
                  if (registeredAuth) {
                    onSuccess({
                      ...registeredAuth,
                      subscription: result.subscription || registeredAuth.subscription,
                    });
                  }
                }}
                onPending={(result) => {
                  if (registeredAuth && result.provisioningStatus === 'provisioning') {
                    setError('');
                  }
                }}
                onFailure={(msg) => setError(msg)}
              />

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                <button
                  type="button"
                  onClick={() => setShowManualFallback((v) => !v)}
                  className="link-action-btn"
                  style={{ fontSize: '0.8rem', fontWeight: 600, color: '#645566' }}
                >
                  {showManualFallback ? 'Hide manual bank/UPI reference' : 'Already paid via Bank/UPI? Submit reference'}
                </button>
                {registeredAuth && (
                  <button
                    type="button"
                    onClick={() => onSuccess(registeredAuth)}
                    className="link-action-btn"
                    style={{ fontSize: '0.8rem', fontWeight: 700, color: '#261427' }}
                  >
                    Pay Later in Subscription Settings →
                  </button>
                )}
              </div>

              {showManualFallback && (
                <form onSubmit={handleManualStep2Submit} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', padding: '0.85rem', border: '1px solid #dfd3e0', borderRadius: '12px', background: '#faf7fb' }}>
                  <div>
                    <label className="plum-reg-field-label">Payment Reference / UPI TXN ID (Optional)</label>
                    <input
                      type="text"
                      className="plum-reg-input"
                      value={paymentRef}
                      onChange={(e) => setPaymentRef(e.target.value)}
                      placeholder="Enter UTR / Transaction ID if paid"
                    />
                  </div>
                  <div>
                    <label className="plum-reg-field-label">Notes for Verification (Optional)</label>
                    <textarea
                      rows={2}
                      className="plum-reg-input"
                      value={paymentNotes}
                      onChange={(e) => setPaymentNotes(e.target.value)}
                      placeholder="Any payment note..."
                    />
                  </div>
                  <button type="submit" className="plum-reg-submit-btn" disabled={isSubmitting}>
                    {isSubmitting ? 'Submitting...' : 'Submit Reference for Review →'}
                  </button>
                </form>
              )}

              {error && <div className="wizard-error-banner">{error}</div>}

              {!registeredAuth && (
                <div style={{ display: 'flex', justifyContent: 'flex-start' }}>
                  <button
                    type="button"
                    onClick={() => setStep(1)}
                    className="link-action-btn"
                    style={{ fontSize: '0.84rem', fontWeight: 700, color: '#261427', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                  >
                    <ArrowLeft size={14} /> Back to Account Details
                  </button>
                </div>
              )}
            </div>
          )}
        </main>
      </div>
    </div>
  );
};
