import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  fetchMySubscription,
  fetchPublicPlans,
  requestPlanRenewalOrUpgrade,
  requestAddonFeaturePurchase,
  retryTenantProvisioning,
  type CustomerSubscription,
  type SubscriptionPlan,
  type PlanFeatureDef,
} from '../../api';
import { PLAN_FEATURES, DEFAULT_FEATURE_ADDON_PRICES_MINOR, formatTrialCountdown } from '../../../../shared/plans.ts';
import { RazorpayCheckout } from '../payment/RazorpayCheckout';
import { Crown, RefreshCw, CheckCircle2, Lock, Clock, AlertTriangle, ArrowUpRight, Layers, ShieldCheck, RotateCcw } from 'lucide-react';

const PLAN_TIER_RANK: Record<string, number> = {
  STANDARD: 1,
  PRO: 2,
  PREMIUM: 3,
};

interface Props {
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
  usageStats?: {
    productsCount?: number;
    branchesCount?: number;
  };
}

function fmtRupees(minor: number | null | undefined): string {
  const val = Number(minor || 0) / 100;
  return `₹${val.toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function fmtDate(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

export const SubscriptionManagementView: React.FC<Props> = ({ showToast, usageStats }) => {
  const [loading, setLoading] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);
  const [subscription, setSubscription] = useState<CustomerSubscription | null>(null);
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [featureCatalog, setFeatureCatalog] = useState<PlanFeatureDef[]>(PLAN_FEATURES);

  // Self-service renewal/upgrade modal
  const [showRenewModal, setShowRenewModal] = useState(false);
  const [reqPlanCode, setReqPlanCode] = useState('STANDARD');
  const [reqProStores, setReqProStores] = useState<3 | 5>(3);
  const [reqCycle, setReqCycle] = useState<'monthly' | 'yearly'>('monthly');
  const [planViewCycle, setPlanViewCycle] = useState<'monthly' | 'yearly'>('monthly');
  const [reqPaymentRef, setReqPaymentRef] = useState('');
  const [reqNotes, setReqNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Add-on feature purchase modal (Standard / Pro only)
  const [addonTarget, setAddonTarget] = useState<PlanFeatureDef | null>(null);
  const [addonCycle, setAddonCycle] = useState<'monthly' | 'yearly'>('monthly');
  const [addonPaymentRef, setAddonPaymentRef] = useState('');
  const [addonNotes, setAddonNotes] = useState('');
  const [submittingAddon, setSubmittingAddon] = useState(false);
  const [showManualRenew, setShowManualRenew] = useState(false);
  const [showManualAddon, setShowManualAddon] = useState(false);
  const [retryingProvision, setRetryingProvision] = useState(false);

  const showToastRef = useRef(showToast);
  useEffect(() => {
    showToastRef.current = showToast;
  }, [showToast]);

  const showRenewModalRef = useRef(showRenewModal);
  useEffect(() => {
    showRenewModalRef.current = showRenewModal;
  }, [showRenewModal]);

  const openRenewModal = useCallback(
    (planCode?: string, cycleOverride?: 'monthly' | 'yearly') => {
      setReqPlanCode(planCode || subscription?.planCode || 'STANDARD');
      setReqProStores(subscription?.proStoreOption === 5 ? 5 : 3);
      setReqCycle(cycleOverride || (subscription?.billingCycle === 'yearly' ? 'yearly' : 'monthly'));
      setShowRenewModal(true);
    },
    [subscription]
  );

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [subRes, plansRes] = await Promise.all([fetchMySubscription(), fetchPublicPlans()]);
      setSubscription(subRes.subscription);
      setPlans(plansRes.plans || []);
      if (subRes.featureCatalog?.length) setFeatureCatalog(subRes.featureCatalog);
      if (!showRenewModalRef.current && subRes.subscription?.planCode) {
        setReqPlanCode(subRes.subscription.planCode);
        if (subRes.subscription.proStoreOption === 5) setReqProStores(5);
      }
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to load subscription details', 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleRequestSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const res = await requestPlanRenewalOrUpgrade({
        planCode: reqPlanCode,
        proStoreOption: reqPlanCode === 'PRO' ? reqProStores : undefined,
        billingCycle: reqCycle,
        paymentRef: reqPaymentRef.trim() || undefined,
        notes: reqNotes.trim() || undefined,
      });
      setSubscription(res.subscription);
      setShowRenewModal(false);
      setReqPaymentRef('');
      setReqNotes('');
      showToast('Renewal / upgrade request submitted! Your current access remains active pending verification.', 'success');
    } catch (err: any) {
      showToast(err?.message || 'Failed to submit renewal request', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddonSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!addonTarget) return;
    setSubmittingAddon(true);
    try {
      const res = await requestAddonFeaturePurchase({
        featureKey: addonTarget.key,
        billingCycle: addonCycle,
        paymentRef: addonPaymentRef.trim() || undefined,
        notes: addonNotes.trim() || undefined,
      });
      setSubscription(res.subscription);
      showToastRef.current(`Add-on request submitted for ${addonTarget.label}.`, 'success');
      setAddonTarget(null);
      setAddonPaymentRef('');
      setAddonNotes('');
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to request add-on feature', 'error');
    } finally {
      setSubmittingAddon(false);
    }
  };

  const handleRetryProvisioning = async () => {
    setRetryingProvision(true);
    try {
      const res = await retryTenantProvisioning();
      if (res.subscription) setSubscription(res.subscription);
      window.dispatchEvent(new Event('subscription_updated'));
      if (res.success) {
        showToast('Workspace setup completed!', 'success');
      } else {
        showToast(res.provisioning?.error || 'Workspace setup is still pending.', 'warning');
      }
    } catch (err: any) {
      showToast(err?.message || 'Failed to retry workspace setup', 'error');
    } finally {
      setRetryingProvision(false);
    }
  };

  if (loading && !subscription) {
    return (
      <div className="card" style={{ padding: '2rem', textAlign: 'center', color: '#64748b' }}>
        Loading your subscription details...
      </div>
    );
  }

  const history = subscription?.history || [];
  const isPremiumPlan = String(subscription?.planCode || '').toUpperCase() === 'PREMIUM';
  const pendingAddonKeys = new Set(
    history
      .filter((h) => h.action === 'addon_purchase_requested' && h.paymentStatus === 'pending' && h.metadata?.featureKey)
      .map((h) => String(h.metadata!.featureKey))
  );
  const limits = subscription?.effectiveLimits;
  const unlimitedProducts = Boolean(subscription?.effectiveFeatures?.unlimited_products) || (limits?.maxProducts ?? 0) >= 999999;
  const enabledCount = subscription
    ? featureCatalog.filter((f) => Boolean(subscription.effectiveFeatures?.[f.key])).length
    : 0;
  const currentPlanObj = plans.find((p) => p.code === subscription?.planCode || p.id === subscription?.planId);
  const displayPlanAmountMinor =
    subscription?.paymentAmountMinor && subscription.paymentAmountMinor > 0
      ? subscription.paymentAmountMinor
      : subscription?.billingCycle === 'yearly'
        ? currentPlanObj?.yearlyPriceMinor
        : currentPlanObj?.monthlyPriceMinor;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Current Plan Summary Card */}
      <div className="card" style={{ padding: '1.5rem', borderRadius: '16px', background: '#ffffff', border: '1px solid #e2e8f0', marginTop: '50px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '1rem' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Crown size={20} color="#6366f1" />
              <h3 style={{ margin: 0, fontSize: '1.18rem', fontWeight: 800, color: '#0f172a' }}>My Subscription</h3>
              {subscription && (
                <span
                  className="badge"
                  style={{
                    background: subscription.isAccessGranted ? '#ecfdf5' : '#fffbeb',
                    color: subscription.isAccessGranted ? '#047857' : '#b45309',
                    border: `1px solid ${subscription.isAccessGranted ? '#a7f3d0' : '#fde68a'}`,
                    fontWeight: 700,
                  }}
                >
                  {subscription.planCode}
                  {subscription.planCode === 'PRO' && subscription.proStoreOption ? ` (${subscription.proStoreOption} Stores)` : ''}
                  {' • '}
                  {subscription.status.replace(/_/g, ' ').toUpperCase()}
                </span>
              )}
            </div>
            <p style={{ margin: '6px 0 0', fontSize: '0.85rem', color: '#64748b' }}>
              {subscription?.planName} — {subscription?.billingCycle?.toUpperCase()} billing cycle
            </p>
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button type="button" className="btn btn-secondary" onClick={loadData}>
              <RefreshCw size={14} /> Refresh
            </button>
            <button type="button" className="btn btn-primary" onClick={() => openRenewModal()}>
              <ArrowUpRight size={14} /> Renew / Upgrade Plan
            </button>
          </div>
        </div>

        {subscription && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.85rem', marginTop: '1.25rem' }}>
            <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.85rem' }}>
              <div style={{ fontSize: '0.72rem', color: '#64748b', fontWeight: 600 }}>Start Date</div>
              <div style={{ fontSize: '0.98rem', fontWeight: 700, marginTop: '4px' }}>{fmtDate(subscription.startDate)}</div>
            </div>
            <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.85rem' }}>
              <div style={{ fontSize: '0.72rem', color: '#64748b', fontWeight: 600 }}>Expiry Date</div>
              <div style={{ fontSize: '0.98rem', fontWeight: 700, marginTop: '4px' }}>{fmtDate(subscription.expiryDate)}</div>
            </div>
            <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.85rem' }}>
              <div style={{ fontSize: '0.72rem', color: '#64748b', fontWeight: 600 }}>Remaining Time</div>
              {(() => {
                const cd = formatTrialCountdown(subscription.expiryDate, nowMs);
                const expired = subscription.isExpired || cd.isExpired;
                if (expired) {
                  return (
                    <div style={{ fontSize: '1.1rem', fontWeight: 800, marginTop: '4px', color: '#b91c1c' }}>
                      Ended
                    </div>
                  );
                }
                if (subscription.status === 'trial' && cd.isWithinTwoDays) {
                  return (
                    <div style={{ fontSize: '1.05rem', fontWeight: 800, marginTop: '4px', color: '#d97706' }}>
                      {cd.shortLabel}
                    </div>
                  );
                }
                return (
                  <div style={{ fontSize: '1.1rem', fontWeight: 800, marginTop: '4px', color: subscription.remainingDays <= 5 ? '#b91c1c' : '#047857' }}>
                    {subscription.remainingDays} days
                  </div>
                );
              })()}
            </div>
            <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.85rem' }}>
              <div style={{ fontSize: '0.72rem', color: '#64748b', fontWeight: 600 }}>Payment Status</div>
              <div style={{ fontSize: '0.98rem', fontWeight: 700, marginTop: '4px', textTransform: 'uppercase' }}>
                {subscription.paymentStatus}
              </div>
            </div>
            <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.85rem' }}>
              <div style={{ fontSize: '0.72rem', color: '#64748b', fontWeight: 600 }}>
                {subscription.paymentStatus === 'paid' ? 'Paid Amount' : 'Plan Tariff'}
              </div>
              <div style={{ fontSize: '0.98rem', fontWeight: 700, marginTop: '4px' }}>
                {displayPlanAmountMinor ? fmtRupees(displayPlanAmountMinor) : '—'}
                <span style={{ fontSize: '0.74rem', color: '#64748b', fontWeight: 600 }}>
                  {displayPlanAmountMinor ? ` / ${subscription.billingCycle === 'yearly' ? 'yr' : 'mo'}` : ''}
                </span>
              </div>
            </div>
            <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.85rem' }}>
              <div style={{ fontSize: '0.72rem', color: '#64748b', fontWeight: 600 }}>Payment Ref / TXN ID</div>
              <div style={{ fontSize: '0.9rem', fontWeight: 700, marginTop: '4px', color: '#334155', wordBreak: 'break-all' }}>
                {subscription.paymentRef || '—'}
              </div>
            </div>
          </div>
        )}

        {subscription?.scheduledUpgrades && subscription.scheduledUpgrades.length > 0 && (
          <div style={{ marginTop: '1rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            {subscription.scheduledUpgrades.map((su) => (
              <div
                key={su.id}
                style={{
                  padding: '0.75rem 1rem',
                  borderRadius: '10px',
                  background: '#eef2ff',
                  border: '1px solid #c7d2fe',
                  color: '#3730a3',
                  fontSize: '0.83rem',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '0.5rem',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Clock size={16} />
                  <span>
                    <strong>Scheduled Upgrade: {su.planName || su.planCode}</strong> ({su.billingCycle.toUpperCase()}) — Activates automatically on{' '}
                    <strong>{fmtDate(su.scheduledStartDate)}</strong> until <strong>{fmtDate(su.scheduledExpiryDate)}</strong>.
                  </span>
                </div>
                <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: '#ffffff', border: '1px solid #c7d2fe' }}>
                  SCHEDULED
                </span>
              </div>
            ))}
          </div>
        )}

        {subscription?.requestedPlanCode && (
          <div style={{ marginTop: '1rem', padding: '0.75rem 1rem', borderRadius: '10px', background: '#f5f3ff', border: '1px solid #ddd6fe', color: '#5b21b6', fontSize: '0.83rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Clock size={16} />
            <span>
              Pending upgrade/renewal request: <strong>{subscription.requestedPlanCode}</strong> ({subscription.requestedBillingCycle || 'monthly'}). Your current plan access remains uninterrupted while payment verification completes.
            </span>
          </div>
        )}

        {subscription && (subscription.provisioningStatus === 'provisioning' || subscription.provisioningStatus === 'provisioning_failed') && (
          <div
            style={{
              marginTop: '1rem',
              padding: '0.85rem 1rem',
              borderRadius: '10px',
              background: '#fffbeb',
              border: '1px solid #fde68a',
              color: '#92400e',
              fontSize: '0.85rem',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '0.75rem',
              fontWeight: 600,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <AlertTriangle size={16} />
              <span>
                {subscription.provisioningStatus === 'provisioning_failed'
                  ? `Payment verified, but workspace setup failed${subscription.provisioningError ? `: ${subscription.provisioningError}` : '.'}`
                  : 'Payment verified! Your isolated workspace is currently being provisioned.'}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleRetryProvisioning}
              disabled={retryingProvision}
            >
              <RotateCcw size={14} /> {retryingProvision ? 'Retrying...' : 'Retry Workspace Setup'}
            </button>
          </div>
        )}

        {subscription && !subscription.isAccessGranted && (
          <div
            style={{
              marginTop: '1rem',
              padding: '0.85rem 1rem',
              borderRadius: '10px',
              background: subscription.isExpired ? '#fef2f2' : '#fffbeb',
              border: `1px solid ${subscription.isExpired ? '#fecaca' : '#fde68a'}`,
              color: subscription.isExpired ? '#991b1b' : '#92400e',
              fontSize: '0.85rem',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              fontWeight: 600,
            }}
          >
            <AlertTriangle size={16} />
            <span>
              {subscription.isExpired
                ? subscription.paymentStatus === 'trial'
                  ? `Trial Ended — Your free trial ended on ${fmtDate(subscription.expiryDate)}. Access is paused (not paid). Please upgrade or renew a plan below to continue.`
                  : subscription.scheduledUpgrades && subscription.scheduledUpgrades.length > 0
                    ? `Your previous subscription period ended on ${fmtDate(subscription.expiryDate)}. Your scheduled ${subscription.scheduledUpgrades[0].planName || subscription.scheduledUpgrades[0].planCode} upgrade will activate automatically on ${fmtDate(subscription.scheduledUpgrades[0].scheduledStartDate)}.`
                    : 'Your subscription period has expired. Please renew to unlock all features.'
                : 'Your subscription is awaiting payment verification by the platform administrator.'}
            </span>
          </div>
        )}
      </div>

      {/* Plan Capacity Limits & Current Usage */}
      {subscription && limits && (
        <div className="card" style={{ padding: '1.25rem 1.5rem', borderRadius: '16px', background: '#ffffff', border: '1px solid #e2e8f0' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.85rem', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Layers size={18} color="#4f46e5" />
              <h4 style={{ margin: 0, fontSize: '0.96rem', fontWeight: 700 }}>Plan Capacity &amp; Account Limits</h4>
            </div>
            <span style={{ fontSize: '0.78rem', color: '#64748b', fontWeight: 600 }}>
              Multi-Branch: {subscription.effectiveFeatures?.multi_branch ? 'Enabled' : 'Single Store'}
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '0.75rem' }}>
            {[
              {
                label: 'Products DB Limit',
                value: unlimitedProducts
                  ? 'Unlimited'
                  : typeof usageStats?.productsCount === 'number'
                    ? `${usageStats.productsCount.toLocaleString('en-IN')} / ${limits.maxProducts.toLocaleString('en-IN')}`
                    : limits.maxProducts.toLocaleString('en-IN'),
                sub: unlimitedProducts ? 'Unlimited catalog capacity' : 'Active products allowed',
              },
              {
                label: 'Branches Limit',
                value:
                  limits.maxBranches >= 999
                    ? 'Unlimited'
                    : typeof usageStats?.branchesCount === 'number'
                      ? `${usageStats.branchesCount} / ${limits.maxBranches}`
                      : String(limits.maxBranches),
                sub: subscription.effectiveFeatures?.multi_branch ? 'Multi-branch unlocked' : 'Single store mode',
              },
              {
                label: 'Store Managers',
                value: limits.maxManagers >= 999 ? 'Unlimited' : String(limits.maxManagers),
                sub: subscription.effectiveFeatures?.multi_branch ? 'Per workspace' : 'Requires Multi-Branch',
              },
              {
                label: 'Counters / Branch',
                value: limits.maxCounters >= 999 ? 'Unlimited' : String(limits.maxCounters),
                sub: 'POS billing terminals',
              },
              {
                label: 'Cashiers / Branch',
                value: limits.maxCashiers >= 999 ? 'Unlimited' : String(limits.maxCashiers),
                sub: 'Active cashier logins',
              },
              {
                label: 'Total Users',
                value: limits.maxUsers >= 999 ? 'Unlimited' : String(limits.maxUsers),
                sub: 'Staff accounts included',
              },
            ].map((item) => (
              <div
                key={item.label}
                style={{
                  border: '1px solid #e2e8f0',
                  borderRadius: '10px',
                  padding: '0.8rem 0.9rem',
                  background: '#f8fafc',
                }}
              >
                <div style={{ fontSize: '0.72rem', color: '#64748b', fontWeight: 600 }}>{item.label}</div>
                <div style={{ fontSize: '1.05rem', fontWeight: 800, color: '#0f172a', marginTop: '3px' }}>{item.value}</div>
                <div style={{ fontSize: '0.72rem', color: '#64748b', marginTop: '2px' }}>{item.sub}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Included Features */}
      {subscription && (
        <div className="card" style={{ padding: '1.25rem 1.5rem', borderRadius: '16px', background: '#ffffff', border: '1px solid #e2e8f0' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.85rem', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <ShieldCheck size={18} color="#059669" />
              <h4 style={{ margin: 0, fontSize: '0.96rem', fontWeight: 700 }}>Plan Feature Entitlements</h4>
            </div>
            <span
              style={{
                background: '#eef2ff',
                color: '#4338ca',
                padding: '0.2rem 0.65rem',
                borderRadius: '999px',
                fontSize: '0.75rem',
                fontWeight: 700,
              }}
            >
              {enabledCount} / {featureCatalog.length} Enabled
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(225px, 1fr))', gap: '0.6rem' }}>
            {featureCatalog.map((f) => {
              const enabled = Boolean(subscription.effectiveFeatures?.[f.key]);
              const showAddonPrice = !enabled && !isPremiumPlan;
              const addonMinor = Number(
                subscription.addonPrices?.[f.key] ?? DEFAULT_FEATURE_ADDON_PRICES_MINOR[f.key] ?? 19900
              );
              const isAddonPending = showAddonPrice && pendingAddonKeys.has(f.key);
              return (
                <div
                  key={f.key}
                  onClick={() => {
                    if (showAddonPrice && !isAddonPending) {
                      setAddonTarget(f);
                      setAddonCycle(subscription.billingCycle === 'yearly' ? 'yearly' : 'monthly');
                    }
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    padding: '0.55rem 0.75rem',
                    borderRadius: '8px',
                    border: `1px solid ${enabled ? '#a7f3d0' : '#e2e8f0'}`,
                    background: enabled ? '#ecfdf5' : '#f8fafc',
                    color: enabled ? '#065f46' : '#64748b',
                    fontSize: '0.8rem',
                    fontWeight: 600,
                    cursor: showAddonPrice && !isAddonPending ? 'pointer' : 'default',
                  }}
                  title={showAddonPrice && !isAddonPending ? `Click to buy ${f.label} add-on (${fmtRupees(addonMinor)}/mo)` : undefined}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                    {enabled ? <CheckCircle2 size={14} color="#059669" style={{ flexShrink: 0 }} /> : <Lock size={13} color="#94a3b8" style={{ flexShrink: 0 }} />}
                    <span>{f.label}</span>
                  </span>
                  {enabled ? (
                    <span style={{ fontSize: '0.68rem', fontWeight: 700, color: '#047857', flexShrink: 0 }}>
                      Active
                    </span>
                  ) : showAddonPrice ? (
                    <span
                      style={{
                        fontSize: '0.68rem',
                        fontWeight: 700,
                        color: isAddonPending ? '#5b21b6' : '#b45309',
                        background: isAddonPending ? '#f3e8ff' : '#fef3c7',
                        border: `1px solid ${isAddonPending ? '#ddd6fe' : '#fde68a'}`,
                        borderRadius: '999px',
                        padding: '2px 7px',
                        whiteSpace: 'nowrap',
                        flexShrink: 0,
                      }}
                    >
                      {isAddonPending
                        ? `Pending • ${fmtRupees(addonMinor)}/mo`
                        : addonMinor > 0
                          ? `Locked • ${fmtRupees(addonMinor)}/mo`
                          : 'Locked'}
                    </span>
                  ) : (
                    <span style={{ fontSize: '0.68rem', fontWeight: 700, color: '#b45309', flexShrink: 0 }}>
                      Locked
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Available Plans Comparison */}
      {plans.length > 0 && (
        <div className="card" style={{ padding: '1.25rem 1.5rem', borderRadius: '16px', background: '#ffffff', border: '1px solid #e2e8f0' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '0.85rem' }}>
            <h4 style={{ margin: 0, fontSize: '0.96rem', fontWeight: 700 }}>Available Plans</h4>
            <div style={{ display: 'inline-flex', border: '1px solid #e2e8f0', borderRadius: '8px', overflow: 'hidden', background: '#f8fafc' }}>
              {(['monthly', 'yearly'] as const).map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setPlanViewCycle(c)}
                  style={{
                    padding: '0.32rem 0.7rem',
                    border: 'none',
                    background: planViewCycle === c ? '#49364A' : 'transparent',
                    color: planViewCycle === c ? '#ffffff' : '#475569',
                    fontSize: '0.75rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  {c === 'monthly' ? 'Monthly' : 'Yearly'}
                </button>
              ))}
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '0.9rem' }}>
            {plans.map((p) => {
              const currentCode = String(subscription?.planCode || '').toUpperCase();
              const targetCode = String(p.code || '').toUpperCase();
              const isCurrent = currentCode === targetCode;
              const currentRank = PLAN_TIER_RANK[currentCode] ?? 0;
              const targetRank = PLAN_TIER_RANK[targetCode] ?? 0;
              const pLimits = p.features?.limits;
              const pModules = p.features?.modules || {};
              const unlockedCount = Object.values(pModules).filter(Boolean).length;
              const cycleMinor = planViewCycle === 'yearly' ? p.yearlyPriceMinor : p.monthlyPriceMinor;

              const ctaLabel = isCurrent
                ? `Renew ${p.name}`
                : targetRank < currentRank
                  ? `Downgrade Plan · ${p.name} (${fmtRupees(cycleMinor)})`
                  : `Upgrade Plan · ${p.name} (${fmtRupees(cycleMinor)})`;

              return (
                <div
                  key={p.id}
                  style={{
                    border: isCurrent ? '2px solid #4f46e5' : '1px solid #e2e8f0',
                    borderRadius: '12px',
                    padding: '1rem',
                    background: isCurrent ? '#f5f3ff' : '#ffffff',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    gap: '0.75rem',
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                      <strong style={{ fontSize: '0.98rem', color: '#0f172a' }}>{p.name}</strong>
                      {isCurrent && (
                        <span style={{ background: '#4f46e5', color: '#fff', fontSize: '0.68rem', fontWeight: 700, padding: '2px 8px', borderRadius: '999px' }}>
                          Current
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: '1.15rem', fontWeight: 800, color: '#0f172a', marginTop: '0.4rem' }}>
                      {fmtRupees(p.monthlyPriceMinor)}
                      <span style={{ fontSize: '0.76rem', color: '#64748b', fontWeight: 600 }}> / month</span>
                      {p.yearlyPriceMinor > 0 && (
                        <span style={{ fontSize: '0.74rem', color: '#64748b', fontWeight: 600, marginLeft: '6px' }}>
                          ({fmtRupees(p.yearlyPriceMinor)}/yr)
                        </span>
                      )}
                    </div>
                    {p.description && (
                      <p style={{ margin: '0.4rem 0 0', fontSize: '0.78rem', color: '#64748b', lineHeight: 1.4 }}>{p.description}</p>
                    )}
                    {pLimits && (
                      <div style={{ marginTop: '0.6rem', fontSize: '0.76rem', color: '#334155', display: 'flex', flexDirection: 'column', gap: '2px' }}>
                        <span>• Branches: <strong>{pLimits.maxBranches >= 999 ? 'Unlimited' : pLimits.maxBranches}</strong></span>
                        <span>• Counters / Branch: <strong>{pLimits.maxCounters >= 999 ? 'Unlimited' : pLimits.maxCounters}</strong></span>
                        <span>• Products DB: <strong>{pLimits.maxProducts >= 999999 ? 'Unlimited' : pLimits.maxProducts.toLocaleString('en-IN')}</strong></span>
                        <span>• Features: <strong>{unlockedCount}</strong> modules unlocked</span>
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className={isCurrent ? 'btn btn-secondary' : 'btn btn-primary'}
                    style={{ width: '100%' }}
                    onClick={() => openRenewModal(p.code, planViewCycle)}
                  >
                    {ctaLabel}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Renewal & Payment History (No internal BY operator column) */}
      <div className="card" style={{ padding: '1.25rem 1.5rem', borderRadius: '16px', background: '#ffffff', border: '1px solid #e2e8f0' }}>
        <h4 style={{ margin: '0 0 0.75rem', fontSize: '0.96rem', fontWeight: 700 }}>Renewal &amp; Payment History</h4>
        <div style={{ overflowX: 'auto' }}>
          <table className="data-table" style={{ width: '100%' }}>
            <thead>
              <tr>
                <th>Date</th>
                <th>Activity</th>
                <th>Plan</th>
                <th>Billing Cycle</th>
                <th>Amount</th>
                <th>Payment Status</th>
                <th>Reference / Notes</th>
              </tr>
            </thead>
            <tbody>
              {history.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', padding: '1.5rem', color: '#64748b' }}>
                    No billing history recorded yet.
                  </td>
                </tr>
              ) : (
                history.map((h) => (
                  <tr key={h.id}>
                    <td style={{ fontSize: '0.8rem' }}>{fmtDate(h.createdAt)}</td>
                    <td style={{ fontSize: '0.8rem', fontWeight: 600 }}>{h.action.replace(/_/g, ' ')}</td>
                    <td style={{ fontSize: '0.8rem' }}>{h.metadata?.featureLabel ? `Add-on: ${h.metadata.featureLabel}` : h.newPlanCode || '—'}</td>
                    <td style={{ fontSize: '0.8rem' }}>{h.billingCycle || '—'}</td>
                    <td style={{ fontSize: '0.8rem' }}>{fmtRupees(h.amountMinor)}</td>
                    <td style={{ fontSize: '0.8rem', textTransform: 'uppercase' }}>{h.paymentStatus}</td>
                    <td style={{ fontSize: '0.78rem', color: '#64748b' }}>
                      {h.paymentRef ? `Ref: ${h.paymentRef}` : h.notes || '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Buy Add-on Feature Modal (Standard / Pro only) */}
      {addonTarget && subscription && !isPremiumPlan && (() => {
        const monthlyAddonMinor = Number(
          subscription.addonPrices?.[addonTarget.key] ?? DEFAULT_FEATURE_ADDON_PRICES_MINOR[addonTarget.key] ?? 19900
        );
        const totalAddonMinor = addonCycle === 'yearly' ? monthlyAddonMinor * 12 : monthlyAddonMinor;
        return (
          <div className="modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.55)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
            <div
              className="modal-card"
              style={{ background: '#ffffff', borderRadius: '16px', width: '100%', maxWidth: '480px', maxHeight: '88vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: '0 24px 48px rgba(15, 23, 42, 0.22)' }}
            >
              <div style={{ padding: '1rem 1.35rem', borderBottom: '1px solid #e2e8f0', flexShrink: 0, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <h3 style={{ margin: 0, fontSize: '1.08rem', fontWeight: 800 }}>Unlock Add-on Feature</h3>
                <button type="button" className="btn btn-secondary" onClick={() => { setAddonTarget(null); setShowManualAddon(false); }}>Close</button>
              </div>
              <div style={{ padding: '1.2rem 1.35rem', overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
                <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.85rem', background: '#f8fafc' }}>
                  <div style={{ fontSize: '0.92rem', fontWeight: 800, color: '#0f172a' }}>{addonTarget.label}</div>
                  <div style={{ fontSize: '0.78rem', color: '#64748b', marginTop: '3px' }}>{addonTarget.description}</div>
                </div>
                <div>
                  <label className="field-label">Billing Cycle</label>
                  <select className="form-input" style={{ width: '100%' }} value={addonCycle} onChange={(e) => setAddonCycle(e.target.value as 'monthly' | 'yearly')}>
                    <option value="monthly">Monthly ({fmtRupees(monthlyAddonMinor)}/mo)</option>
                    <option value="yearly">Yearly ({fmtRupees(monthlyAddonMinor * 12)}/yr)</option>
                  </select>
                </div>

                <RazorpayCheckout
                  orderParams={{
                    featureKey: addonTarget.key,
                    billingCycle: addonCycle,
                  }}
                  amountLabel={`${fmtRupees(totalAddonMinor)} / ${addonCycle === 'yearly' ? 'yr' : 'mo'}`}
                  title={`Add-on: ${addonTarget.label}`}
                  subtitle={`${subscription.planCode} Add-on Tariff • Instant unlock`}
                  prefill={{
                    name: subscription.ownerName || '',
                    email: subscription.email || '',
                    contact: subscription.phone || '',
                  }}
                  buttonLabel={`Pay ${fmtRupees(totalAddonMinor)} & Unlock`}
                  onSuccess={(result) => {
                    if (result.subscription) setSubscription(result.subscription);
                    window.dispatchEvent(new Event('subscription_updated'));
                    showToastRef.current(`${addonTarget.label} unlocked!`, 'success');
                    setAddonTarget(null);
                    setShowManualAddon(false);
                  }}
                  onFailure={(msg) => showToastRef.current(msg, 'error')}
                />

                <button
                  type="button"
                  onClick={() => setShowManualAddon((v) => !v)}
                  style={{ background: 'none', border: 'none', color: '#64748b', fontSize: '0.78rem', fontWeight: 600, cursor: 'pointer', textAlign: 'left', padding: 0 }}
                >
                  {showManualAddon ? 'Hide manual bank/UPI reference' : 'Already paid via Bank/UPI? Submit reference manually'}
                </button>

                {showManualAddon && (
                  <form onSubmit={handleAddonSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', padding: '0.75rem', borderRadius: '10px', border: '1px solid #e2e8f0', background: '#f8fafc' }}>
                    <div>
                      <label className="field-label">Payment Reference / UPI TXN ID (Optional)</label>
                      <input type="text" className="form-input" style={{ width: '100%' }} value={addonPaymentRef} onChange={(e) => setAddonPaymentRef(e.target.value)} placeholder="Enter UTR / Transaction ID if paid" />
                    </div>
                    <div>
                      <label className="field-label">Notes (Optional)</label>
                      <textarea className="form-input" rows={2} style={{ width: '100%' }} value={addonNotes} onChange={(e) => setAddonNotes(e.target.value)} placeholder="Any remarks for verification..." />
                    </div>
                    <button type="submit" className="btn btn-secondary" disabled={submittingAddon}>
                      {submittingAddon ? 'Submitting...' : `Submit Manual Request (${fmtRupees(totalAddonMinor)})`}
                    </button>
                  </form>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Renew / Upgrade Request Modal */}
      {showRenewModal && (() => {
        const chosenPlan =
          plans.find((p) => String(p.code).toUpperCase() === reqPlanCode.toUpperCase()) ||
          plans[0];
        const chosenMinor = reqCycle === 'yearly' ? Number(chosenPlan?.yearlyPriceMinor || 0) : Number(chosenPlan?.monthlyPriceMinor || 0);
        return (
          <div className="modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.55)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
            <div
              className="modal-card"
              style={{ background: '#ffffff', borderRadius: '16px', width: '100%', maxWidth: '520px', maxHeight: '88vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: '0 24px 48px rgba(15, 23, 42, 0.22)' }}
            >
              <div style={{ padding: '1rem 1.35rem', borderBottom: '1px solid #e2e8f0', flexShrink: 0, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <h3 style={{ margin: 0, fontSize: '1.08rem', fontWeight: 800 }}>Renew / Upgrade Plan</h3>
                <button type="button" className="btn btn-secondary" onClick={() => { setShowRenewModal(false); setShowManualRenew(false); }}>Close</button>
              </div>
              <div style={{ padding: '1.25rem 1.35rem', overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
                <div>
                  <label className="field-label">Select Plan</label>
                  <select className="form-input" style={{ width: '100%' }} value={reqPlanCode} onChange={(e) => setReqPlanCode(e.target.value)}>
                    {(plans.length ? plans : [{ code: 'STANDARD', name: 'Standard Plan' }, { code: 'PRO', name: 'Pro Plan' }, { code: 'PREMIUM', name: 'Premium Enterprise' }]).map((p) => (
                      <option key={p.code} value={p.code}>
                        {p.name} ({p.code})
                      </option>
                    ))}
                  </select>
                </div>
                {reqPlanCode === 'PRO' && (
                  <div>
                    <label className="field-label">Store Count</label>
                    <select className="form-input" style={{ width: '100%' }} value={reqProStores} onChange={(e) => setReqProStores(Number(e.target.value) === 5 ? 5 : 3)}>
                      <option value={3}>3 Stores</option>
                      <option value={5}>5 Stores</option>
                    </select>
                  </div>
                )}
                <div>
                  <label className="field-label">Billing Cycle</label>
                  <select className="form-input" style={{ width: '100%' }} value={reqCycle} onChange={(e) => setReqCycle(e.target.value as 'monthly' | 'yearly')}>
                    <option value="monthly">Monthly</option>
                    <option value="yearly">Yearly</option>
                  </select>
                </div>

                <RazorpayCheckout
                  orderParams={{
                    planCode: reqPlanCode,
                    billingCycle: reqCycle,
                    proStoreOption: reqPlanCode === 'PRO' ? reqProStores : undefined,
                  }}
                  amountLabel={chosenMinor > 0 ? `${fmtRupees(chosenMinor)} / ${reqCycle === 'yearly' ? 'yr' : 'mo'}` : 'Authoritative Plan Price'}
                  title={`${chosenPlan?.name || reqPlanCode}${reqPlanCode === 'PRO' ? ` (${reqProStores} Stores)` : ''}`}
                  subtitle={`${reqCycle === 'yearly' ? 'Yearly' : 'Monthly'} subscription`}
                  prefill={{
                    name: subscription?.ownerName || '',
                    email: subscription?.email || '',
                    contact: subscription?.phone || '',
                  }}
                  buttonLabel={chosenMinor > 0 ? `Pay ${fmtRupees(chosenMinor)} & Activate` : 'Pay & Activate Plan'}
                  onSuccess={(result) => {
                    if (result.subscription) setSubscription(result.subscription);
                    window.dispatchEvent(new Event('subscription_updated'));
                    showToast('Subscription activated successfully!', 'success');
                    setShowRenewModal(false);
                    setShowManualRenew(false);
                  }}
                  onFailure={(msg) => showToast(msg, 'error')}
                />

                <button
                  type="button"
                  onClick={() => setShowManualRenew((v) => !v)}
                  style={{ background: 'none', border: 'none', color: '#64748b', fontSize: '0.78rem', fontWeight: 600, cursor: 'pointer', textAlign: 'left', padding: 0 }}
                >
                  {showManualRenew ? 'Hide manual bank/UPI reference' : 'Already paid via Bank/UPI? Submit reference manually'}
                </button>

                {showManualRenew && (
                  <form onSubmit={handleRequestSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', padding: '0.75rem', borderRadius: '10px', border: '1px solid #e2e8f0', background: '#f8fafc' }}>
                    <div>
                      <label className="field-label">Payment Reference / UPI TXN ID (Optional)</label>
                      <input type="text" className="form-input" style={{ width: '100%' }} value={reqPaymentRef} onChange={(e) => setReqPaymentRef(e.target.value)} placeholder="Enter UTR / Transaction ID if paid" />
                    </div>
                    <div>
                      <label className="field-label">Notes (Optional)</label>
                      <textarea className="form-input" rows={2} style={{ width: '100%' }} value={reqNotes} onChange={(e) => setReqNotes(e.target.value)} placeholder="Any remarks for verification..." />
                    </div>
                    <button type="submit" className="btn btn-secondary" disabled={submitting}>
                      {submitting ? 'Submitting...' : 'Submit Manual Request'}
                    </button>
                  </form>
                )}
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
