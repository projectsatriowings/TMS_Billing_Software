import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  adminFetchSubscriptions,
  adminRechargeFeatureAddon,
  adminResolveAddonRequest,
  type CustomerSubscription,
  type FeatureAddonRequest,
  type PlanFeatureDef,
} from '../../api';
import { DEFAULT_FEATURE_ADDON_PRICES_MINOR, PLAN_FEATURES } from '../../../../shared/plans.ts';
import {
  Layers,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Sliders,
  Unlock,
  X,
} from 'lucide-react';

interface Props {
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

type FilterTab = 'ALL' | 'ACTIVE' | 'EXPIRING' | 'EXPIRED' | 'PENDING';
type ModalMode = 'paid' | 'trial' | 'status';

function fmtRupees(minor: number | null | undefined): string {
  const val = Number(minor || 0) / 100;
  return `₹${val.toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function fmtDateTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function toDatetimeLocal(iso?: string | null): string {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface AggregatedFeatureAddon {
  featureKey: string;
  featureLabel: string;
  latestRequest: FeatureAddonRequest;
  requests: FeatureAddonRequest[];
  rechargeCount: number;
  totalPaidMinor: number;
  isApprovedActive: boolean;
  isPending: boolean;
  isExpired: boolean;
  isExpiringSoon: boolean;
  remainingDays: number | null;
}

function aggregateClientAddons(
  sub: CustomerSubscription,
  featureCatalog: PlanFeatureDef[],
  nowMs: number
): AggregatedFeatureAddon[] {
  const allReqs = sub.addonRequests || [];
  const byKey = new Map<string, FeatureAddonRequest[]>();
  for (const r of allReqs) {
    if (!r.featureKey) continue;
    const arr = byKey.get(r.featureKey) || [];
    arr.push(r);
    byKey.set(r.featureKey, arr);
  }

  const results: AggregatedFeatureAddon[] = [];
  for (const [featureKey, reqs] of byKey.entries()) {
    const sorted = [...reqs].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    const approvedReqs = sorted.filter((r) => r.status === 'approved');
    const activeApproved = approvedReqs.find((r) => {
      if (!r.expiryDate) return true;
      const exp = new Date(r.expiryDate).getTime();
      return !Number.isNaN(exp) && exp > nowMs;
    });
    const latest = activeApproved || sorted[0];
    const def = featureCatalog.find((f) => f.key === featureKey);
    const isApprovedActive = Boolean(activeApproved);
    const isPending = !isApprovedActive && sorted.some((r) => r.status === 'pending');

    let remainingDays: number | null = null;
    if (latest.expiryDate) {
      const expMs = new Date(latest.expiryDate).getTime();
      if (!Number.isNaN(expMs)) {
        remainingDays = Math.ceil((expMs - nowMs) / 86_400_000);
      }
    }

    const isExpiringSoon =
      isApprovedActive && remainingDays !== null && remainingDays >= 0 && remainingDays <= 7;
    const isExpired =
      !isApprovedActive &&
      !isPending &&
      (latest.status === 'expired' ||
        latest.paymentStatus === 'expired' ||
        (remainingDays !== null && remainingDays <= 0));

    const rechargeCount = approvedReqs.length;
    const totalPaidMinor = approvedReqs
      .filter((r) => r.paymentStatus === 'paid')
      .reduce((sum, r) => sum + Number(r.amountMinor || 0), 0);

    results.push({
      featureKey,
      featureLabel: latest.featureLabel || def?.label || featureKey,
      latestRequest: latest,
      requests: sorted,
      rechargeCount,
      totalPaidMinor,
      isApprovedActive,
      isPending,
      isExpired,
      isExpiringSoon,
      remainingDays,
    });
  }

  return results.sort((a, b) => {
    if (a.isPending !== b.isPending) return a.isPending ? -1 : 1;
    if (a.isExpiringSoon !== b.isExpiringSoon) return a.isExpiringSoon ? -1 : 1;
    if (a.isApprovedActive !== b.isApprovedActive) return a.isApprovedActive ? -1 : 1;
    return a.featureLabel.localeCompare(b.featureLabel);
  });
}

export const AddonManagementView: React.FC<Props> = ({ showToast }) => {
  const [loading, setLoading] = useState(true);
  const [subscriptions, setSubscriptions] = useState<CustomerSubscription[]>([]);
  const [featureCatalog, setFeatureCatalog] = useState<PlanFeatureDef[]>(PLAN_FEATURES);
  const [search, setSearch] = useState('');
  const [filterTab, setFilterTab] = useState<FilterTab>('ALL');
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Manage Add-on Modal state
  const [modalTenant, setModalTenant] = useState<CustomerSubscription | null>(null);
  const [modalMode, setModalMode] = useState<ModalMode>('paid');
  const [modalRequestId, setModalRequestId] = useState<string | undefined>(undefined);
  const [modalFeatureKey, setModalFeatureKey] = useState<string>('wholesale');
  const [modalCycle, setModalCycle] = useState<'monthly' | 'yearly' | 'custom'>('monthly');
  const [modalStart, setModalStart] = useState<string>(toDatetimeLocal());
  const [modalExpiry, setModalExpiry] = useState<string>(
    toDatetimeLocal(new Date(Date.now() + 30 * 86_400_000).toISOString())
  );
  const [modalPaymentStatus, setModalPaymentStatus] = useState<
    'paid' | 'pending' | 'failed' | 'trial' | 'waived' | 'expired'
  >('paid');
  const [modalAmountInr, setModalAmountInr] = useState<string>('499');
  const [modalPaymentRef, setModalPaymentRef] = useState<string>('');
  const [modalNotes, setModalNotes] = useState<string>('');
  const [savingModal, setSavingModal] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await adminFetchSubscriptions();
      setSubscriptions(res.subscriptions || []);
      if (res.featureCatalog?.length) setFeatureCatalog(res.featureCatalog);
    } catch (err: any) {
      showToast(err?.message || 'Failed to load add-on subscriptions', 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const nowMs = Date.now();

  const clientRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return subscriptions
      .map((sub) => ({
        sub,
        addons: aggregateClientAddons(sub, featureCatalog, nowMs),
      }))
      .filter(({ sub, addons }) => {
        if (q) {
          const hay = `${sub.shopName || ''} ${sub.ownerName || ''} ${sub.email || ''} ${sub.phone || ''} ${sub.planCode}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        if (filterTab === 'ALL') return addons.length > 0 || sub.planCode !== 'PREMIUM';
        if (filterTab === 'ACTIVE') return addons.some((a) => a.isApprovedActive);
        if (filterTab === 'EXPIRING') return addons.some((a) => a.isExpiringSoon);
        if (filterTab === 'EXPIRED') return addons.some((a) => a.isExpired);
        if (filterTab === 'PENDING') return addons.some((a) => a.isPending);
        return true;
      });
  }, [subscriptions, featureCatalog, search, filterTab, nowMs]);

  const summaryCounts = useMemo(() => {
    let active = 0;
    let expiring = 0;
    let expired = 0;
    let pending = 0;
    for (const sub of subscriptions) {
      for (const a of aggregateClientAddons(sub, featureCatalog, nowMs)) {
        if (a.isApprovedActive) active++;
        if (a.isExpiringSoon) expiring++;
        if (a.isExpired) expired++;
        if (a.isPending) pending++;
      }
    }
    return { active, expiring, expired, pending };
  }, [subscriptions, featureCatalog, nowMs]);

  const defaultFeaturePriceInr = useCallback(
    (sub: CustomerSubscription, featureKey: string, cycle: 'monthly' | 'yearly' | 'custom') => {
      const monthlyMinor = Number(
        sub.addonPrices?.[featureKey] ?? DEFAULT_FEATURE_ADDON_PRICES_MINOR[featureKey] ?? 19900
      );
      const minor = cycle === 'yearly' ? monthlyMinor * 12 : monthlyMinor;
      return String(Math.round(minor / 100));
    },
    []
  );

  const openManageModal = (
    sub: CustomerSubscription,
    existing?: AggregatedFeatureAddon
  ) => {
    const fKey = existing?.featureKey || featureCatalog[0]?.key || 'wholesale';
    const cycle = existing?.latestRequest.billingCycle || 'monthly';
    const startIso = existing?.latestRequest.startDate || new Date().toISOString();
    const expIso =
      existing?.latestRequest.expiryDate ||
      new Date(Date.now() + (cycle === 'yearly' ? 365 : 30) * 86_400_000).toISOString();
    const pStatus = (existing?.latestRequest.paymentStatus || 'paid') as any;

    setModalTenant(sub);
    setModalMode(pStatus === 'trial' ? 'trial' : existing ? 'status' : 'paid');
    setModalRequestId(existing?.latestRequest.id);
    setModalFeatureKey(fKey);
    setModalCycle(cycle);
    setModalStart(toDatetimeLocal(startIso));
    setModalExpiry(toDatetimeLocal(expIso));
    setModalPaymentStatus(
      ['paid', 'pending', 'failed', 'trial', 'waived', 'expired'].includes(pStatus) ? pStatus : 'paid'
    );
    setModalAmountInr(
      existing?.latestRequest.amountMinor
        ? String(Math.round(existing.latestRequest.amountMinor / 100))
        : defaultFeaturePriceInr(sub, fKey, cycle)
    );
    setModalPaymentRef(existing?.latestRequest.paymentRef || '');
    setModalNotes(existing?.latestRequest.notes || '');
  };

  const applyModePreset = (mode: ModalMode) => {
    setModalMode(mode);
    if (!modalTenant) return;
    const now = new Date();
    if (mode === 'paid') {
      setModalPaymentStatus('paid');
      setModalStart(toDatetimeLocal(now.toISOString()));
      const days = modalCycle === 'yearly' ? 365 : 30;
      setModalExpiry(toDatetimeLocal(new Date(now.getTime() + days * 86_400_000).toISOString()));
      setModalAmountInr(defaultFeaturePriceInr(modalTenant, modalFeatureKey, modalCycle));
    } else if (mode === 'trial') {
      setModalPaymentStatus('trial');
      setModalCycle('custom');
      setModalStart(toDatetimeLocal(now.toISOString()));
      setModalExpiry(toDatetimeLocal(new Date(now.getTime() + 7 * 86_400_000).toISOString()));
      setModalAmountInr('0');
    }
  };

  const handleQuickRecharge = async (
    sub: CustomerSubscription,
    addon: AggregatedFeatureAddon,
    action: '1mo' | '1yr' | 'toggle'
  ) => {
    const key = `${sub.tenantId}:${addon.featureKey}:${action}`;
    setBusyKey(key);
    try {
      const now = new Date();
      if (action === 'toggle') {
        const disabling = addon.isApprovedActive;
        const res = await adminRechargeFeatureAddon(sub.tenantId, {
          requestId: addon.latestRequest.id,
          featureKey: addon.featureKey,
          billingCycle: addon.latestRequest.billingCycle || 'monthly',
          startDate: addon.latestRequest.startDate || now.toISOString(),
          expiryDate: disabling
            ? now.toISOString()
            : new Date(now.getTime() + 30 * 86_400_000).toISOString(),
          paymentStatus: disabling ? 'expired' : 'paid',
          amountMinor: disabling ? 0 : addon.latestRequest.amountMinor,
          notes: disabling
            ? `Disabled by Developer (${addon.featureLabel})`
            : `Re-enabled by Developer (${addon.featureLabel})`,
        });
        setSubscriptions((prev) => prev.map((s) => (s.tenantId === sub.tenantId ? res.subscription : s)));
        showToast(
          disabling ? `${addon.featureLabel} disabled for ${sub.shopName}.` : `${addon.featureLabel} enabled for ${sub.shopName}.`,
          'success'
        );
      } else {
        const days = action === '1yr' ? 365 : 30;
        const cycle = action === '1yr' ? 'yearly' : 'monthly';
        const baseStart =
          addon.isApprovedActive && addon.latestRequest.expiryDate && new Date(addon.latestRequest.expiryDate).getTime() > now.getTime()
            ? new Date(addon.latestRequest.expiryDate)
            : now;
        const nextExp = new Date(baseStart.getTime() + days * 86_400_000);
        const monthlyMinor = Number(
          sub.addonPrices?.[addon.featureKey] ?? DEFAULT_FEATURE_ADDON_PRICES_MINOR[addon.featureKey] ?? 19900
        );
        const amountMinor = cycle === 'yearly' ? monthlyMinor * 12 : monthlyMinor;
        const res = await adminRechargeFeatureAddon(sub.tenantId, {
          featureKey: addon.featureKey,
          billingCycle: cycle,
          startDate: baseStart.toISOString(),
          expiryDate: nextExp.toISOString(),
          paymentStatus: 'paid',
          amountMinor,
          notes: `Quick recharge +${days}d by Developer`,
        });
        setSubscriptions((prev) => prev.map((s) => (s.tenantId === sub.tenantId ? res.subscription : s)));
        showToast(`Extended ${addon.featureLabel} (+${days}d) for ${sub.shopName}.`, 'success');
      }
    } catch (err: any) {
      showToast(err?.message || 'Add-on action failed', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleResolvePending = async (sub: CustomerSubscription, reqId: string, decision: 'approve' | 'reject') => {
    setBusyKey(`${sub.tenantId}:${reqId}:${decision}`);
    try {
      const res = await adminResolveAddonRequest(sub.tenantId, reqId, decision);
      setSubscriptions((prev) => prev.map((s) => (s.tenantId === sub.tenantId ? res.subscription : s)));
      showToast(`Add-on request ${decision}d.`, 'success');
    } catch (err: any) {
      showToast(err?.message || 'Failed to resolve request', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modalTenant) return;
    setSavingModal(true);
    try {
      const startIso = modalStart ? new Date(modalStart).toISOString() : new Date().toISOString();
      const expIso = modalExpiry ? new Date(modalExpiry).toISOString() : new Date(Date.now() + 30 * 86_400_000).toISOString();
      const amountMinor = Math.max(0, Math.round((Number(modalAmountInr) || 0) * 100));
      const res = await adminRechargeFeatureAddon(modalTenant.tenantId, {
        requestId: modalMode === 'status' ? modalRequestId : undefined,
        featureKey: modalFeatureKey,
        billingCycle: modalCycle,
        startDate: startIso,
        expiryDate: expIso,
        paymentStatus: modalPaymentStatus,
        amountMinor,
        paymentRef: modalPaymentRef.trim() || null,
        notes: modalNotes.trim() || null,
      });
      setSubscriptions((prev) => prev.map((s) => (s.tenantId === modalTenant.tenantId ? res.subscription : s)));
      showToast(`Saved add-on configuration for ${modalTenant.shopName}.`, 'success');
      setModalTenant(null);
    } catch (err: any) {
      showToast(err?.message || 'Failed to save add-on settings', 'error');
    } finally {
      setSavingModal(false);
    }
  };

  const modalWillUnlock = useMemo(() => {
    const expMs = modalExpiry ? new Date(modalExpiry).getTime() : 0;
    const statusOk = ['paid', 'trial', 'waived'].includes(modalPaymentStatus);
    return statusOk && expMs > Date.now();
  }, [modalExpiry, modalPaymentStatus]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
      {/* Header */}
      <div
        className="card"
        style={{
          padding: '1.25rem 1.4rem',
          borderRadius: '14px',
          background: '#ffffff',
          border: '1px solid #e2e8f0',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '0.85rem',
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Layers size={20} color="#49364A" />
            <h2 style={{ margin: 0, fontSize: '1.18rem', fontWeight: 800, color: '#0f172a' }}>
              Add-on Management
            </h2>
          </div>
          <p style={{ margin: '4px 0 0', fontSize: '0.82rem', color: '#64748b' }}>
            Client-wise module add-on entitlements, expiry tracking, trials, and recharges
          </p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={loadData} disabled={loading}>
          <RefreshCw size={14} /> Refresh
        </button>
      </div>

      {/* Filters & Search */}
      <div
        className="card"
        style={{
          padding: '0.95rem 1.15rem',
          borderRadius: '12px',
          background: '#ffffff',
          border: '1px solid #e2e8f0',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '0.75rem',
        }}
      >
        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          {(
            [
              { id: 'ALL', label: 'All Clients' },
              { id: 'ACTIVE', label: `Active (${summaryCounts.active})` },
              { id: 'EXPIRING', label: `Expiring ≤7d (${summaryCounts.expiring})` },
              { id: 'EXPIRED', label: `Expired (${summaryCounts.expired})` },
              { id: 'PENDING', label: `Pending (${summaryCounts.pending})` },
            ] as Array<{ id: FilterTab; label: string }>
          ).map((t) => {
            const active = filterTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setFilterTab(t.id)}
                style={{
                  padding: '0.42rem 0.78rem',
                  borderRadius: '999px',
                  border: `1px solid ${active ? '#49364A' : '#e2e8f0'}`,
                  background: active ? '#49364A' : '#f8fafc',
                  color: active ? '#ffffff' : '#334155',
                  fontSize: '0.78rem',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                {t.label}
              </button>
            );
          })}
        </div>

        <div style={{ position: 'relative', minWidth: '250px', flex: '0 1 300px' }}>
          <Search
            size={14}
            color="#94a3b8"
            style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)' }}
          />
          <input
            type="text"
            className="form-input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search client shop, owner, phone..."
            style={{ width: '100%', paddingLeft: '30px' }}
          />
        </div>
      </div>

      {/* Client Add-on Cards */}
      {loading ? (
        <div className="card" style={{ padding: '2rem', textAlign: 'center', color: '#64748b' }}>
          Loading client add-on entitlements...
        </div>
      ) : clientRows.length === 0 ? (
        <div className="card" style={{ padding: '2rem', textAlign: 'center', color: '#64748b' }}>
          No matching clients or add-on records found.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
          {clientRows.map(({ sub, addons }) => (
            <div
              key={sub.tenantId}
              className="card"
              style={{
                padding: '1.1rem 1.25rem',
                borderRadius: '14px',
                background: '#ffffff',
                border: '1px solid #e2e8f0',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.85rem',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: '0.98rem', color: '#0f172a' }}>{sub.shopName || sub.tenantId}</strong>
                    <span
                      style={{
                        fontSize: '0.7rem',
                        fontWeight: 700,
                        padding: '2px 8px',
                        borderRadius: '999px',
                        background: '#f5edf4',
                        color: '#49364A',
                        border: '1px solid #e9d5e8',
                      }}
                    >
                      {sub.planCode}
                    </span>
                    <span style={{ fontSize: '0.76rem', color: '#64748b' }}>
                      {sub.ownerName || ''} {sub.phone ? `• ${sub.phone}` : ''}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ fontSize: '0.78rem', padding: '0.4rem 0.78rem' }}
                  onClick={() => openManageModal(sub)}
                >
                  <Plus size={14} /> Grant / Recharge Add-on
                </button>
              </div>

              {addons.length === 0 ? (
                <div style={{ fontSize: '0.8rem', color: '#94a3b8', padding: '0.45rem 0' }}>
                  No add-on purchases or trials recorded for this client yet.
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(310px, 1fr))', gap: '0.75rem' }}>
                  {addons.map((addon) => {
                    const statusBadge = addon.isPending
                      ? { bg: '#fffbeb', color: '#b45309', border: '#fde68a', text: 'Pending Approval' }
                      : addon.isExpiringSoon
                        ? { bg: '#fff7ed', color: '#c2410c', border: '#fed7aa', text: `Expiring • ${addon.remainingDays}d left` }
                        : addon.isApprovedActive
                          ? {
                              bg: '#ecfdf5',
                              color: '#047857',
                              border: '#a7f3d0',
                              text: addon.remainingDays !== null ? `Active • ${addon.remainingDays}d left` : 'Active',
                            }
                          : { bg: '#fef2f2', color: '#b91c1c', border: '#fecaca', text: 'Expired' };

                    return (
                      <div
                        key={addon.featureKey}
                        style={{
                          border: '1px solid #e2e8f0',
                          borderRadius: '11px',
                          padding: '0.85rem',
                          background: '#f8fafc',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '0.55rem',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '6px' }}>
                          <div style={{ fontWeight: 800, fontSize: '0.88rem', color: '#0f172a' }}>{addon.featureLabel}</div>
                          <span
                            style={{
                              fontSize: '0.68rem',
                              fontWeight: 700,
                              padding: '2px 7px',
                              borderRadius: '999px',
                              background: statusBadge.bg,
                              color: statusBadge.color,
                              border: `1px solid ${statusBadge.border}`,
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {statusBadge.text}
                          </span>
                        </div>

                        <div style={{ fontSize: '0.75rem', color: '#475569', display: 'flex', flexDirection: 'column', gap: '2px' }}>
                          <span>
                            Period: <strong>{fmtDateTime(addon.latestRequest.startDate)}</strong> →{' '}
                            <strong>{fmtDateTime(addon.latestRequest.expiryDate)}</strong>
                          </span>
                          <span>
                            Recharges: <strong>{addon.rechargeCount}</strong> • Total Paid:{' '}
                            <strong>{fmtRupees(addon.totalPaidMinor)}</strong>
                          </span>
                        </div>

                        <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap', marginTop: '2px' }}>
                          {addon.isPending ? (
                            <>
                              <button
                                type="button"
                                className="btn btn-primary"
                                style={{ fontSize: '0.72rem', padding: '0.28rem 0.6rem' }}
                                disabled={busyKey !== null}
                                onClick={() => handleResolvePending(sub, addon.latestRequest.id, 'approve')}
                              >
                                Approve
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary"
                                style={{ fontSize: '0.72rem', padding: '0.28rem 0.6rem' }}
                                disabled={busyKey !== null}
                                onClick={() => handleResolvePending(sub, addon.latestRequest.id, 'reject')}
                              >
                                Reject
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="btn btn-secondary"
                                style={{ fontSize: '0.72rem', padding: '0.26rem 0.52rem' }}
                                disabled={busyKey !== null}
                                onClick={() => handleQuickRecharge(sub, addon, '1mo')}
                              >
                                +1 Mo (+30d)
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary"
                                style={{ fontSize: '0.72rem', padding: '0.26rem 0.52rem' }}
                                disabled={busyKey !== null}
                                onClick={() => handleQuickRecharge(sub, addon, '1yr')}
                              >
                                +1 Yr (+365d)
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary"
                                style={{ fontSize: '0.72rem', padding: '0.26rem 0.52rem' }}
                                disabled={busyKey !== null}
                                onClick={() => handleQuickRecharge(sub, addon, 'toggle')}
                              >
                                {addon.isApprovedActive ? 'Disable' : 'Enable'}
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ fontSize: '0.72rem', padding: '0.26rem 0.58rem', marginLeft: 'auto' }}
                            onClick={() => openManageModal(sub, addon)}
                          >
                            <Sliders size={12} /> Manage
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Manage Add-on Modal */}
      {modalTenant && (
        <div
          className="modal-overlay"
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.55)',
            zIndex: 1150,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '1rem',
          }}
        >
          <div
            className="modal-card"
            style={{
              background: '#ffffff',
              borderRadius: '16px',
              width: '100%',
              maxWidth: '580px',
              maxHeight: '90vh',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              boxShadow: '0 24px 48px rgba(15, 23, 42, 0.25)',
            }}
          >
            <div
              style={{
                padding: '1rem 1.3rem',
                borderBottom: '1px solid #e2e8f0',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <div>
                <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800 }}>
                  Manage Add-on · {modalTenant.shopName || modalTenant.tenantId}
                </h3>
                <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: '2px' }}>
                  Plan: {modalTenant.planCode} • Strict expiry-governed module entitlement
                </div>
              </div>
              <button type="button" className="btn btn-secondary" onClick={() => setModalTenant(null)}>
                <X size={15} />
              </button>
            </div>

            <form onSubmit={handleSaveModal} style={{ padding: '1.15rem 1.3rem', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              {/* Mode Tabs */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '0.45rem' }}>
                {(
                  [
                    { id: 'paid', label: 'Paid Recharge & Activation' },
                    { id: 'trial', label: 'Trial Add-on' },
                    { id: 'status', label: 'Payment / Expiry Status' },
                  ] as Array<{ id: ModalMode; label: string }>
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => applyModePreset(m.id)}
                    style={{
                      padding: '0.5rem 0.55rem',
                      borderRadius: '8px',
                      border: `1.5px solid ${modalMode === m.id ? '#49364A' : '#e2e8f0'}`,
                      background: modalMode === m.id ? '#f5edf4' : '#f8fafc',
                      color: modalMode === m.id ? '#49364A' : '#475569',
                      fontSize: '0.75rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                <div>
                  <label className="field-label">Add-on Feature</label>
                  <select
                    className="form-input"
                    style={{ width: '100%' }}
                    value={modalFeatureKey}
                    onChange={(e) => {
                      const k = e.target.value;
                      setModalFeatureKey(k);
                      if (modalMode === 'paid') {
                        setModalAmountInr(defaultFeaturePriceInr(modalTenant, k, modalCycle));
                      }
                    }}
                  >
                    {featureCatalog.map((f) => (
                      <option key={f.key} value={f.key}>
                        {f.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="field-label">Billing Duration</label>
                  <select
                    className="form-input"
                    style={{ width: '100%' }}
                    value={modalCycle}
                    onChange={(e) => {
                      const c = e.target.value as 'monthly' | 'yearly' | 'custom';
                      setModalCycle(c);
                      if (c !== 'custom') {
                        const base = modalStart ? new Date(modalStart) : new Date();
                        const days = c === 'yearly' ? 365 : 30;
                        setModalExpiry(toDatetimeLocal(new Date(base.getTime() + days * 86_400_000).toISOString()));
                        if (modalMode === 'paid') {
                          setModalAmountInr(defaultFeaturePriceInr(modalTenant, modalFeatureKey, c));
                        }
                      }
                    }}
                  >
                    <option value="monthly">Monthly (30 days)</option>
                    <option value="yearly">Yearly (365 days)</option>
                    <option value="custom">Custom Dates</option>
                  </select>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                <div>
                  <label className="field-label">Start Date &amp; Time</label>
                  <input
                    type="datetime-local"
                    className="form-input"
                    style={{ width: '100%' }}
                    value={modalStart}
                    onChange={(e) => setModalStart(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label">Expiry Date &amp; Time</label>
                  <input
                    type="datetime-local"
                    className="form-input"
                    style={{ width: '100%' }}
                    value={modalExpiry}
                    onChange={(e) => setModalExpiry(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                <div>
                  <label className="field-label">Payment Status</label>
                  <select
                    className="form-input"
                    style={{ width: '100%' }}
                    value={modalPaymentStatus}
                    onChange={(e) => setModalPaymentStatus(e.target.value as any)}
                  >
                    <option value="paid">paid</option>
                    <option value="pending">pending</option>
                    <option value="trial">trial</option>
                    <option value="waived">waived</option>
                    <option value="expired">expired</option>
                    <option value="failed">failed</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">Payment Amount (₹)</label>
                  <input
                    type="number"
                    min={0}
                    step="1"
                    className="form-input"
                    style={{ width: '100%' }}
                    value={modalAmountInr}
                    onChange={(e) => setModalAmountInr(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                <div>
                  <label className="field-label">Payment Ref / TXN ID</label>
                  <input
                    type="text"
                    className="form-input"
                    style={{ width: '100%' }}
                    value={modalPaymentRef}
                    onChange={(e) => setModalPaymentRef(e.target.value)}
                    placeholder="UTR / Razorpay ID / Manual"
                  />
                </div>
                <div>
                  <label className="field-label">Notes</label>
                  <input
                    type="text"
                    className="form-input"
                    style={{ width: '100%' }}
                    value={modalNotes}
                    onChange={(e) => setModalNotes(e.target.value)}
                    placeholder="Reason or remarks..."
                  />
                </div>
              </div>

              {/* Live Unlock / Lock Impact Banner */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  padding: '0.7rem 0.9rem',
                  borderRadius: '10px',
                  background: modalWillUnlock ? '#ecfdf5' : '#fef2f2',
                  border: `1px solid ${modalWillUnlock ? '#a7f3d0' : '#fecaca'}`,
                  color: modalWillUnlock ? '#065f46' : '#991b1b',
                  fontSize: '0.8rem',
                  fontWeight: 700,
                }}
              >
                {modalWillUnlock ? <Unlock size={16} /> : <Lock size={16} />}
                <span>
                  {modalWillUnlock
                    ? `Saving will UNLOCK this add-on until ${fmtDateTime(modalExpiry ? new Date(modalExpiry).toISOString() : null)}.`
                    : 'Saving will LOCK / EXPIRE this add-on immediately for the client.'}
                </span>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem', marginTop: '0.25rem' }}>
                <button type="button" className="btn btn-secondary" onClick={() => setModalTenant(null)}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={savingModal}>
                  {savingModal ? 'Saving...' : 'Save Add-on Configuration'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
