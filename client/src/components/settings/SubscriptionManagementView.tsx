import React, { useState, useEffect, useCallback } from 'react';
import {
  fetchMySubscription,
  fetchPublicPlans,
  requestPlanRenewalOrUpgrade,
  type CustomerSubscription,
  type SubscriptionPlan,
  type PlanFeatureDef,
} from '../../api';
import { PLAN_FEATURES, formatTrialCountdown } from '../../../../shared/plans.ts';
import { Crown, RefreshCw, CheckCircle2, Clock, AlertTriangle, ArrowUpRight } from 'lucide-react';

interface Props {
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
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

export const SubscriptionManagementView: React.FC<Props> = ({ showToast }) => {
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
  const [reqPaymentRef, setReqPaymentRef] = useState('');
  const [reqNotes, setReqNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [subRes, plansRes] = await Promise.all([fetchMySubscription(), fetchPublicPlans()]);
      setSubscription(subRes.subscription);
      setPlans(plansRes.plans || []);
      if (subRes.featureCatalog?.length) setFeatureCatalog(subRes.featureCatalog);
      if (subRes.subscription?.planCode) {
        setReqPlanCode(subRes.subscription.planCode);
        if (subRes.subscription.proStoreOption === 5) setReqProStores(5);
      }
    } catch (err: any) {
      showToast(err?.message || 'Failed to load subscription details', 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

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

  if (loading && !subscription) {
    return (
      <div className="card" style={{ padding: '2rem', textAlign: 'center', color: '#64748b' }}>
        Loading your subscription details...
      </div>
    );
  }

  const history = subscription?.history || [];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Current Plan Summary Card */}
      <div className="card" style={{ padding: '1.5rem', borderRadius: '16px', background: '#ffffff', border: '1px solid #e2e8f0' }}>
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
            <button type="button" className="btn btn-primary" onClick={() => setShowRenewModal(true)}>
              <ArrowUpRight size={14} /> Renew / Upgrade Plan
            </button>
          </div>
        </div>

        {subscription && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.85rem', marginTop: '1.25rem' }}>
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
                  : 'Your subscription period has expired. Please renew to unlock all features.'
                : 'Your subscription is awaiting payment verification by the platform administrator.'}
            </span>
          </div>
        )}
      </div>

      {/* Included Features */}
      {subscription && (
        <div className="card" style={{ padding: '1.25rem 1.5rem', borderRadius: '16px', background: '#ffffff', border: '1px solid #e2e8f0' }}>
          <h4 style={{ margin: '0 0 0.75rem', fontSize: '0.96rem', fontWeight: 700 }}>Plan Feature Entitlements</h4>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '0.6rem' }}>
            {featureCatalog.map((f) => {
              const enabled = Boolean(subscription.effectiveFeatures?.[f.key]);
              return (
                <div
                  key={f.key}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '0.55rem 0.75rem',
                    borderRadius: '8px',
                    border: `1px solid ${enabled ? '#a7f3d0' : '#e2e8f0'}`,
                    background: enabled ? '#ecfdf5' : '#f8fafc',
                    color: enabled ? '#065f46' : '#94a3b8',
                    fontSize: '0.8rem',
                    fontWeight: 600,
                  }}
                >
                  <CheckCircle2 size={14} />
                  <span>{f.label}</span>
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
                    <td style={{ fontSize: '0.8rem' }}>{h.newPlanCode || '—'}</td>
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

      {/* Renew / Upgrade Request Modal */}
      {showRenewModal && (
        <div className="modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.55)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
          <form
            onSubmit={handleRequestSubmit}
            className="modal-card"
            style={{ background: '#ffffff', borderRadius: '16px', width: '100%', maxWidth: '520px', maxHeight: '88vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: '0 24px 48px rgba(15, 23, 42, 0.22)' }}
          >
            <div style={{ padding: '1rem 1.35rem', borderBottom: '1px solid #e2e8f0', flexShrink: 0 }}>
              <h3 style={{ margin: 0, fontSize: '1.08rem', fontWeight: 800 }}>Request Plan Renewal / Upgrade</h3>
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
              <div>
                <label className="field-label">Payment Reference / UPI TXN ID (Optional)</label>
                <input type="text" className="form-input" style={{ width: '100%' }} value={reqPaymentRef} onChange={(e) => setReqPaymentRef(e.target.value)} placeholder="Enter UTR / Transaction ID if paid" />
              </div>
              <div>
                <label className="field-label">Notes (Optional)</label>
                <textarea className="form-input" rows={2} style={{ width: '100%' }} value={reqNotes} onChange={(e) => setReqNotes(e.target.value)} placeholder="Any remarks for verification..." />
              </div>
            </div>
            <div style={{ padding: '0.85rem 1.35rem', borderTop: '1px solid #e2e8f0', display: 'flex', justifyContent: 'flex-end', gap: '8px', flexShrink: 0, background: '#f8fafc' }}>
              <button type="button" className="btn btn-secondary" onClick={() => setShowRenewModal(false)}>Cancel</button>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                {submitting ? 'Submitting...' : 'Submit Request'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
