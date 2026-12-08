import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  adminFetchSubscriptions,
  adminUpdateCustomerModuleOverrides,
  adminResolveAddonRequest,
  adminUpdatePlan,
  type CustomerSubscription,
  type SubscriptionPlan,
  type PlanFeatureDef,
  type PlanLimits,
} from '../../api';
import { PLAN_FEATURES, DEFAULT_FEATURE_ADDON_PRICES_MINOR, normalizePlanFeatures } from '../../../../shared/plans.ts';
import {
  Sliders,
  Shield,
  Crown,
  Check,
  RotateCcw,
  RefreshCw,
  Search,
  Building2,
  Layers,
  Sparkles,
  Save,
} from 'lucide-react';
import './PlanAccessControlView.css';

interface Props {
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

export const PlanAccessControlView: React.FC<Props> = ({ showToast }) => {
  const [mode, setMode] = useState<'customer' | 'matrix'>('customer');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [subscriptions, setSubscriptions] = useState<CustomerSubscription[]>([]);
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [featureCatalog, setFeatureCatalog] = useState<PlanFeatureDef[]>(PLAN_FEATURES);

  // Customer Custom Access state
  const [planFilter, setPlanFilter] = useState<'ALL' | 'STANDARD' | 'PRO' | 'PREMIUM'>('ALL');
  const [search, setSearch] = useState('');
  const [selectedTenantId, setSelectedTenantId] = useState<string>('');
  const [draftOverrides, setDraftOverrides] = useState<Record<string, boolean>>({});
  const [draftLimits, setDraftLimits] = useState<Partial<PlanLimits>>({});

  // Plan Matrix state
  const [draftPlanModules, setDraftPlanModules] = useState<Record<string, Record<string, boolean>>>({});
  const [draftPlanAddonPrices, setDraftPlanAddonPrices] = useState<Record<string, Record<string, number>>>({});
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await adminFetchSubscriptions();
      const subs = res.subscriptions || [];
      const pls = res.plans || [];
      setSubscriptions(subs);
      setPlans(pls);
      if (res.featureCatalog?.length) setFeatureCatalog(res.featureCatalog);

      if (subs.length > 0) {
        setSelectedTenantId((prev) =>
          prev && subs.some((s) => s.tenantId === prev) ? prev : subs[0].tenantId
        );
      }

      const matrix: Record<string, Record<string, boolean>> = {};
      const addonPricesMap: Record<string, Record<string, number>> = {};
      for (const p of pls) {
        const norm = normalizePlanFeatures(p.features, p.code);
        matrix[p.id] = { ...norm.modules };
        addonPricesMap[p.id] = { ...(norm.addonPrices || {}) };
      }
      setDraftPlanModules(matrix);
      setDraftPlanAddonPrices(addonPricesMap);
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to load Plan Access Control data', 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const filteredCustomers = useMemo(() => {
    let list = subscriptions;
    if (planFilter !== 'ALL') list = list.filter((s) => s.planCode === planFilter);
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      list = list.filter(
        (s) =>
          (s.shopName || '').toLowerCase().includes(q) ||
          (s.ownerName || '').toLowerCase().includes(q) ||
          (s.email || '').toLowerCase().includes(q)
      );
    }
    return list;
  }, [subscriptions, planFilter, search]);

  const selectedCustomer = useMemo(
    () => subscriptions.find((s) => s.tenantId === selectedTenantId) || null,
    [subscriptions, selectedTenantId]
  );

  const selectedCustomerPlan = useMemo(
    () =>
      selectedCustomer
        ? plans.find((p) => p.id === selectedCustomer.planId || p.code === selectedCustomer.planCode) || null
        : null,
    [plans, selectedCustomer]
  );

  useEffect(() => {
    if (!selectedCustomer) return;
    setDraftOverrides({ ...(selectedCustomer.moduleOverrides || {}) });
    setDraftLimits({ ...(selectedCustomer.effectiveLimits || {}) });
  }, [selectedCustomer]);

  const getBaseFeaturesForCustomer = useCallback(
    (c: CustomerSubscription) => {
      const plan = plans.find((p) => p.id === c.planId || p.code === c.planCode);
      return plan
        ? normalizePlanFeatures(plan.features)
        : {
            modules: {} as Record<string, boolean>,
            limits: { maxBranches: 1, maxCounters: 3, maxManagers: 1, maxCashiers: 3, maxProducts: 3000, maxUsers: 5 },
          };
    },
    [plans]
  );

  const selectedPlanBase = useMemo(() => {
    if (!selectedCustomer) {
      return { modules: {} as Record<string, boolean>, limits: { maxBranches: 1, maxCounters: 3, maxManagers: 1, maxCashiers: 3, maxProducts: 3000, maxUsers: 5 } };
    }
    return getBaseFeaturesForCustomer(selectedCustomer);
  }, [selectedCustomer, getBaseFeaturesForCustomer]);

  const groupedFeatures = useMemo(() => {
    const groups: Record<string, PlanFeatureDef[]> = {};
    for (const f of featureCatalog) {
      const cat = f.category || 'Core';
      if (!groups[cat]) groups[cat] = [];
      groups[cat].push(f);
    }
    return Object.entries(groups);
  }, [featureCatalog]);

  const enabledFeatureCount = useMemo(() => {
    return featureCatalog.filter((f) => {
      const baseVal = Boolean(selectedPlanBase.modules[f.key]);
      return typeof draftOverrides[f.key] === 'boolean' ? draftOverrides[f.key] : baseVal;
    }).length;
  }, [featureCatalog, draftOverrides, selectedPlanBase.modules]);

  const getCustomCountForCustomer = (c: CustomerSubscription) => {
    const base = getBaseFeaturesForCustomer(c);
    const modCount = Object.entries(c.moduleOverrides || {}).filter(
      ([k, v]) => typeof v === 'boolean' && v !== Boolean(base.modules[k])
    ).length;
    const limCount = Object.entries(c.limitOverrides || {}).filter(([k, v]) => {
      const baseVal = Number((base.limits as unknown as Record<string, number>)[k]);
      return typeof v === 'number' && Number.isFinite(v) && v !== baseVal;
    }).length;
    return modCount + limCount;
  };

  const formatPlanLabel = (code: string) => {
    const upper = String(code || '').toUpperCase();
    if (upper === 'STANDARD') return 'Standard';
    if (upper === 'PRO') return 'Pro';
    if (upper === 'PREMIUM') return 'Premium';
    return code;
  };

  const formatStatusLabel = (status: string) => {
    const s = String(status || '').toLowerCase();
    if (!s) return 'Active';
    return s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, ' ');
  };

  const toggleOverrideKey = (key: string, nextVal: boolean) => {
    const baseVal = Boolean(selectedPlanBase.modules[key]);
    setDraftOverrides((prev) => {
      const copy = { ...prev };
      if (nextVal === baseVal) {
        delete copy[key];
      } else {
        copy[key] = nextVal;
      }
      return copy;
    });
  };

  const handleApplyUnlimitedProductsPreset = () => {
    setDraftOverrides((prev) => ({
      ...prev,
      unlimited_products: true,
      multi_branch: false,
    }));
    setDraftLimits((prev) => ({
      ...prev,
      maxProducts: 999999,
      maxBranches: 1,
    }));
    showToast('Applied "Unlimited Products Only (No Multi-Branch)" preset. Click Save Access to apply.', 'info');
  };

  const handleEnableAllFeatures = () => {
    setDraftOverrides((prev) => {
      const next = { ...prev };
      for (const f of featureCatalog) {
        const baseVal = Boolean(selectedPlanBase.modules[f.key]);
        if (baseVal) delete next[f.key];
        else next[f.key] = true;
      }
      return next;
    });
  };

  const handleSaveCustomerOverrides = async () => {
    if (!selectedCustomer) return;
    setSaving(true);
    try {
      const cleanedModuleOverrides: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(draftOverrides || {})) {
        if (typeof v === 'boolean' && v !== Boolean(selectedPlanBase.modules[k])) {
          cleanedModuleOverrides[k] = v;
        }
      }
      const cleanedLimitOverrides: Partial<PlanLimits> = {};
      for (const [k, v] of Object.entries(draftLimits || {}) as Array<[keyof PlanLimits, number | undefined]>) {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v !== selectedPlanBase.limits[k]) {
          cleanedLimitOverrides[k] = v;
        }
      }
      const res = await adminUpdateCustomerModuleOverrides(selectedCustomer.tenantId, {
        moduleOverrides: cleanedModuleOverrides,
        limitOverrides: cleanedLimitOverrides,
        notes: 'Updated from Plan & Client Access Control',
      });
      // Also persist any edited add-on prices for Standard / Pro plan
      if (selectedCustomerPlan && selectedCustomerPlan.code !== 'PREMIUM') {
        const currentAddon = normalizePlanFeatures(selectedCustomerPlan.features, selectedCustomerPlan.code).addonPrices || {};
        const draftAddon = draftPlanAddonPrices[selectedCustomerPlan.id] || {};
        const addonChanged = featureCatalog.some(
          (f) => Number(draftAddon[f.key] ?? currentAddon[f.key] ?? 0) !== Number(currentAddon[f.key] ?? 0)
        );
        if (addonChanged) {
          const existing = normalizePlanFeatures(selectedCustomerPlan.features, selectedCustomerPlan.code);
          await adminUpdatePlan(selectedCustomerPlan.id, {
            features: {
              modules: draftPlanModules[selectedCustomerPlan.id] || existing.modules,
              limits: existing.limits,
              addonPrices: draftAddon,
            },
          });
        }
      }
      if (res?.subscription) {
        setSubscriptions((prev) =>
          prev.map((s) => (s.tenantId === selectedCustomer.tenantId ? res.subscription : s))
        );
      }
      showToastRef.current(`Saved custom access for ${selectedCustomer.shopName}`, 'success');
      window.dispatchEvent(new Event('subscription_updated'));
      void loadData();
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to save customer overrides', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleResetCustomerOverrides = async () => {
    if (!selectedCustomer) return;
    setSaving(true);
    try {
      const res = await adminUpdateCustomerModuleOverrides(selectedCustomer.tenantId, {
        resetToDefaults: true,
        notes: 'Reset to plan defaults',
      });
      if (res?.subscription) {
        setSubscriptions((prev) =>
          prev.map((s) => (s.tenantId === selectedCustomer.tenantId ? res.subscription : s))
        );
      }
      showToastRef.current(`Reset ${selectedCustomer.shopName} to ${formatPlanLabel(selectedCustomer.planCode)} defaults`, 'success');
      window.dispatchEvent(new Event('subscription_updated'));
      void loadData();
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to reset overrides', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleSavePlanMatrix = async (plan: SubscriptionPlan) => {
    setSaving(true);
    try {
      const existing = normalizePlanFeatures(plan.features, plan.code);
      const nextAddonPrices =
        plan.code === 'PREMIUM'
          ? {}
          : draftPlanAddonPrices[plan.id] || existing.addonPrices || { ...DEFAULT_FEATURE_ADDON_PRICES_MINOR };
      await adminUpdatePlan(plan.id, {
        features: {
          modules: draftPlanModules[plan.id] || existing.modules,
          limits: existing.limits,
          addonPrices: nextAddonPrices,
        },
      });
      showToastRef.current(`Updated features & add-on prices for ${plan.name}`, 'success');
      window.dispatchEvent(new Event('subscription_updated'));
      void loadData();
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to save plan matrix', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleSavePlanAddonPricesOnly = async () => {
    if (!selectedCustomerPlan || selectedCustomerPlan.code === 'PREMIUM') return;
    await handleSavePlanMatrix(selectedCustomerPlan);
  };

  const setAddonPriceRupees = (planId: string, featureKey: string, rupeesRaw: string) => {
    const parsed = parseFloat(rupeesRaw);
    const minor = Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 100) : 0;
    setDraftPlanAddonPrices((prev) => ({
      ...prev,
      [planId]: {
        ...(prev[planId] || {}),
        [featureKey]: minor,
      },
    }));
  };

  const handleResolveAddon = async (requestId: string, featureLabel: string, decision: 'approve' | 'reject') => {
    if (!selectedCustomer) return;
    setSaving(true);
    try {
      const res = await adminResolveAddonRequest(selectedCustomer.tenantId, requestId, decision);
      if (res?.subscription) {
        setSubscriptions((prev) =>
          prev.map((s) => (s.tenantId === selectedCustomer.tenantId ? res.subscription : s))
        );
      }
      showToastRef.current(
        decision === 'approve'
          ? `Approved & enabled ${featureLabel} for ${selectedCustomer.shopName}`
          : `Rejected ${featureLabel} add-on request`,
        decision === 'approve' ? 'success' : 'info'
      );
      window.dispatchEvent(new Event('subscription_updated'));
      void loadData();
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to resolve add-on request', 'error');
    } finally {
      setSaving(false);
    }
  };

  // Derived capacity values
  const multiBranchOn =
    typeof draftOverrides.multi_branch === 'boolean'
      ? draftOverrides.multi_branch
      : Boolean(selectedPlanBase.modules.multi_branch);

  const unlimitedProductsOn =
    typeof draftOverrides.unlimited_products === 'boolean'
      ? draftOverrides.unlimited_products
      : Boolean(selectedPlanBase.modules.unlimited_products || Number(draftLimits.maxProducts ?? 0) >= 999999);

  const unlimitedManagersOn = Number(draftLimits.maxManagers ?? 1) >= 999;
  const unlimitedCashiersOn = Number(draftLimits.maxCashiers ?? 3) >= 999;
  const unlimitedBranchesOn = Number(draftLimits.maxBranches ?? 1) >= 999;
  const unlimitedCountersOn = Number(draftLimits.maxCounters ?? 3) >= 999;

  return (
    <div className="pac-root">
      {/* Dark Plum Hero Header */}
      <div className="pac-hero">
        <div className="pac-hero-top">
          <div>
            <h2 className="pac-hero-title">
              <Sliders size={20} />
              Plan &amp; Client Access Control
            </h2>
            <p className="pac-hero-sub">
              Toggle modules &amp; capacity limits per customer (e.g. Unlimited Products without Multi-Branch) or across Standard → Pro → Premium.
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
          <div className="pac-tabs">
            <button
              type="button"
              className={`pac-tab-btn ${mode === 'customer' ? 'active' : ''}`}
              onClick={() => setMode('customer')}
            >
              <Shield size={14} /> Client Custom Access
            </button>
            <button
              type="button"
              className={`pac-tab-btn ${mode === 'matrix' ? 'active' : ''}`}
              onClick={() => setMode('matrix')}
            >
              <Crown size={14} /> Standard → Premium Matrix
            </button>
          </div>
          <button type="button" className="pac-refresh-btn" onClick={loadData} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> Refresh
          </button>
        </div>
      </div>

      {mode === 'customer' ? (
        <div className="pac-client-layout">
          {/* Left Customer Selector Card */}
          <div className="pac-card pac-customer-sidebar">
            <div style={{ fontSize: '0.92rem', fontWeight: 800, color: '#1f1620', marginBottom: '0.65rem' }}>
              Customers ({subscriptions.length})
            </div>

            <div style={{ position: 'relative', marginBottom: '0.65rem' }}>
              <Search size={14} style={{ position: 'absolute', left: '11px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
              <input
                type="text"
                className="pac-search-input"
                placeholder="Search customer..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>

            {/* Plan Filter Pills */}
            <div className="pac-filter-pills">
              {(['ALL', 'STANDARD', 'PRO', 'PREMIUM'] as const).map((pf) => (
                <button
                  key={pf}
                  type="button"
                  onClick={() => setPlanFilter(pf)}
                  className={`pac-filter-pill ${planFilter === pf ? 'active' : ''}`}
                >
                  {pf === 'ALL' ? 'All' : formatPlanLabel(pf)}
                </button>
              ))}
            </div>

            <div className="pac-client-list">
              {filteredCustomers.length === 0 ? (
                <div style={{ padding: '1.2rem 0.5rem', textAlign: 'center', fontSize: '0.8rem', color: '#94a3b8' }}>
                  No customers match this filter
                </div>
              ) : (
                filteredCustomers.map((c) => {
                  const active = c.tenantId === selectedTenantId;
                  const customCount = getCustomCountForCustomer(c);
                  const pendingAddonCount = c.pendingAddonRequests?.length || 0;
                  return (
                    <button
                      key={c.tenantId}
                      type="button"
                      onClick={() => setSelectedTenantId(c.tenantId)}
                      className={`pac-client-item ${active ? 'active' : ''}`}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                        <span className="pac-client-name">{c.shopName}</span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                          {pendingAddonCount > 0 && (
                            <span className="pac-req-pill">{pendingAddonCount} Add-on</span>
                          )}
                          {customCount > 0 && (
                            <span className="pac-custom-pill">{customCount} Custom</span>
                          )}
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '2px' }}>
                        <span className="pac-plan-mini-pill">{formatPlanLabel(c.planCode)}</span>
                        <span style={{ fontSize: '0.73rem', color: '#64748b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {c.ownerName || c.email || c.tenantId}
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Right Panel: Selected Customer Controls */}
          {selectedCustomer ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {/* Customer Action Header Card */}
              <div className="pac-card pac-customer-header-card">
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
                    <h3 style={{ margin: 0, fontSize: '1.15rem', fontWeight: 800, color: '#0f172a' }}>
                      {selectedCustomer.shopName}
                    </h3>
                    <span className="pac-plan-mini-pill">{formatPlanLabel(selectedCustomer.planCode)}</span>
                  </div>
                  <div style={{ fontSize: '0.8rem', color: '#64748b', marginTop: '0.2rem' }}>
                    Owner: <strong style={{ color: '#475569' }}>{selectedCustomer.ownerName || '—'}</strong> • Status:{' '}
                    <strong style={{ color: '#0f172a' }}>{formatStatusLabel(selectedCustomer.status)}</strong>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="pac-preset-btn"
                    onClick={handleApplyUnlimitedProductsPreset}
                    disabled={saving}
                  >
                    <Sparkles size={14} /> Unlimited Products Only (No Multi-Branch)
                  </button>
                  <button
                    type="button"
                    className="pac-btn-outline"
                    onClick={handleResetCustomerOverrides}
                    disabled={saving}
                  >
                    <RotateCcw size={14} /> Reset Plan Defaults
                  </button>
                  <button
                    type="button"
                    className="pac-btn-primary"
                    onClick={handleSaveCustomerOverrides}
                    disabled={saving}
                  >
                    <Check size={15} /> {saving ? 'Saving...' : 'Save Access'}
                  </button>
                </div>
              </div>

              {/* Pending Add-on Purchase Requests for Selected Customer */}
              {(selectedCustomer.pendingAddonRequests?.length ?? 0) > 0 && (
                <div className="pac-addon-req-banner">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.55rem', flexWrap: 'wrap', gap: '0.4rem' }}>
                    <strong style={{ fontSize: '0.88rem', color: '#78350f' }}>
                      Pending Add-on Requests ({selectedCustomer.pendingAddonRequests!.length})
                    </strong>
                    <span style={{ fontSize: '0.74rem', color: '#92400e' }}>
                      Approve to unlock immediately or Reject
                    </span>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    {selectedCustomer.pendingAddonRequests!.map((req) => (
                      <div key={req.id} className="pac-addon-req-item">
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 800, fontSize: '0.84rem', color: '#0f172a' }}>
                            {req.featureLabel}{' '}
                            <span style={{ color: '#3b1e36', fontWeight: 700 }}>
                              (₹{Math.round(req.amountMinor / 100).toLocaleString('en-IN')} / {req.billingCycle === 'yearly' ? 'yr' : 'mo'})
                            </span>
                          </div>
                          <div style={{ fontSize: '0.74rem', color: '#64748b', marginTop: '2px' }}>
                            {req.paymentRef ? `Ref: ${req.paymentRef} • ` : ''}
                            {req.notes || 'Requested from client subscription portal'}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: '0.45rem', flexShrink: 0 }}>
                          <button
                            type="button"
                            className="pac-btn-primary"
                            style={{ padding: '0.38rem 0.75rem', fontSize: '0.75rem' }}
                            disabled={saving}
                            onClick={() => handleResolveAddon(req.id, req.featureLabel, 'approve')}
                          >
                            <Check size={13} /> Approve &amp; Enable
                          </button>
                          <button
                            type="button"
                            className="pac-btn-outline"
                            style={{ padding: '0.38rem 0.7rem', fontSize: '0.75rem', color: '#b91c1c', borderColor: '#fecaca' }}
                            disabled={saving}
                            onClick={() => handleResolveAddon(req.id, req.featureLabel, 'reject')}
                          >
                            Reject
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Card 1: Branch, Product DB & Staff Capacity */}
              <div className="pac-card">
                <div className="pac-section-heading">
                  <Building2 size={17} color="#3b1e36" />
                  <span>Branch, Product DB &amp; Staff Capacity</span>
                </div>

                <div className="pac-capacity-grid">
                  {/* 1. Multi-Branch Access */}
                  <div className="pac-capacity-tile">
                    <div className="pac-cap-top">
                      <div>
                        <div className="pac-cap-title">Multi-Branch Access</div>
                        <div className="pac-cap-sub">Allow creating branches &amp; managers</div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={multiBranchOn}
                        className={`pac-switch ${multiBranchOn ? 'on' : ''}`}
                        onClick={() => {
                          const next = !multiBranchOn;
                          toggleOverrideKey('multi_branch', next);
                          if (!next) {
                            setDraftLimits((prev) => ({ ...prev, maxBranches: 1 }));
                          } else if (Number(draftLimits.maxBranches ?? 1) <= 1) {
                            const baseBr = selectedPlanBase.limits.maxBranches || 3;
                            setDraftLimits((prev) => ({ ...prev, maxBranches: baseBr > 1 ? baseBr : 3 }));
                          }
                        }}
                      >
                        <span className="pac-switch-thumb" />
                      </button>
                    </div>
                    <div className={`pac-cap-status ${multiBranchOn ? 'enabled' : ''}`}>
                      {multiBranchOn ? 'Enabled (Multi-Store)' : 'Single Store Only'}
                    </div>
                  </div>

                  {/* 2. Unlimited Products DB */}
                  <div className="pac-capacity-tile">
                    <div className="pac-cap-top">
                      <div>
                        <div className="pac-cap-title">Unlimited Products DB</div>
                        <div className="pac-cap-sub">
                          {unlimitedProductsOn
                            ? 'Unlimited products'
                            : 'Import & store unlimited products'}
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={unlimitedProductsOn}
                        className={`pac-switch ${unlimitedProductsOn ? 'on' : ''}`}
                        onClick={() => {
                          const next = !unlimitedProductsOn;
                          toggleOverrideKey('unlimited_products', next);
                          setDraftLimits((prev) => ({
                            ...prev,
                            maxProducts: next
                              ? 999999
                              : selectedPlanBase.limits.maxProducts < 999999
                                ? selectedPlanBase.limits.maxProducts
                                : 3000,
                          }));
                        }}
                      >
                        <span className="pac-switch-thumb" />
                      </button>
                    </div>
                    {!unlimitedProductsOn && (
                      <div className="pac-cap-input-wrap">
                        <span className="pac-cap-input-icon">∞</span>
                        <input
                          type="number"
                          min={1}
                          className="pac-cap-input has-icon"
                          value={draftLimits.maxProducts ?? 3000}
                          onChange={(e) => {
                            const val = Math.max(1, Number(e.target.value || 1));
                            setDraftLimits((prev) => ({ ...prev, maxProducts: val }));
                            if (val >= 999999) toggleOverrideKey('unlimited_products', true);
                            else toggleOverrideKey('unlimited_products', false);
                          }}
                        />
                      </div>
                    )}
                  </div>

                  {/* 3. Branches Limit */}
                  <div className="pac-capacity-tile">
                    <div className="pac-cap-top">
                      <div>
                        <div className="pac-cap-title">Branches Limit</div>
                        <div className="pac-cap-sub">
                          {unlimitedBranchesOn
                            ? 'Unlimited branches'
                            : `Up to ${draftLimits.maxBranches ?? 1} branch(es)`}
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={unlimitedBranchesOn}
                        className={`pac-switch ${unlimitedBranchesOn ? 'on' : ''}`}
                        onClick={() => {
                          setDraftLimits((prev) => ({
                            ...prev,
                            maxBranches: unlimitedBranchesOn
                              ? selectedPlanBase.limits.maxBranches < 999
                                ? selectedPlanBase.limits.maxBranches
                                : 3
                              : 999,
                          }));
                        }}
                      >
                        <span className="pac-switch-thumb" />
                      </button>
                    </div>
                    {!unlimitedBranchesOn && (
                      <input
                        type="number"
                        min={1}
                        className="pac-cap-input"
                        value={draftLimits.maxBranches ?? 1}
                        onChange={(e) =>
                          setDraftLimits((prev) => ({ ...prev, maxBranches: Math.max(1, Number(e.target.value || 1)) }))
                        }
                      />
                    )}
                  </div>

                  {/* 4. Store Managers */}
                  <div className="pac-capacity-tile">
                    <div className="pac-cap-top">
                      <div>
                        <div className="pac-cap-title">Store Managers</div>
                        <div className="pac-cap-sub">
                          {unlimitedManagersOn
                            ? 'Unlimited store managers'
                            : `Up to ${draftLimits.maxManagers ?? 1} manager(s)`}
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={unlimitedManagersOn}
                        className={`pac-switch ${unlimitedManagersOn ? 'on' : ''}`}
                        onClick={() => {
                          const next = !unlimitedManagersOn;
                          setDraftLimits((prev) => ({
                            ...prev,
                            maxManagers: next
                              ? 999
                              : selectedPlanBase.limits.maxManagers < 999
                                ? selectedPlanBase.limits.maxManagers
                                : 1,
                          }));
                        }}
                      >
                        <span className="pac-switch-thumb" />
                      </button>
                    </div>
                    {!unlimitedManagersOn && (
                      <input
                        type="number"
                        min={1}
                        className="pac-cap-input"
                        value={draftLimits.maxManagers ?? 1}
                        onChange={(e) =>
                          setDraftLimits((prev) => ({ ...prev, maxManagers: Math.max(1, Number(e.target.value || 1)) }))
                        }
                      />
                    )}
                  </div>

                  {/* 5. Cashiers / Branch */}
                  <div className="pac-capacity-tile">
                    <div className="pac-cap-top">
                      <div>
                        <div className="pac-cap-title">Cashiers / Branch</div>
                        <div className="pac-cap-sub">
                          {unlimitedCashiersOn
                            ? 'Unlimited cashiers'
                            : `Up to ${draftLimits.maxCashiers ?? 3} cashiers`}
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={unlimitedCashiersOn}
                        className={`pac-switch ${unlimitedCashiersOn ? 'on' : ''}`}
                        onClick={() =>
                          setDraftLimits((prev) => ({
                            ...prev,
                            maxCashiers: unlimitedCashiersOn
                              ? selectedPlanBase.limits.maxCashiers < 999
                                ? selectedPlanBase.limits.maxCashiers
                                : 3
                              : 999,
                          }))
                        }
                      >
                        <span className="pac-switch-thumb" />
                      </button>
                    </div>
                    {!unlimitedCashiersOn && (
                      <input
                        type="number"
                        min={1}
                        className="pac-cap-input"
                        value={draftLimits.maxCashiers ?? 3}
                        onChange={(e) =>
                          setDraftLimits((prev) => ({ ...prev, maxCashiers: Math.max(1, Number(e.target.value || 1)) }))
                        }
                      />
                    )}
                  </div>

                  {/* 6. Counters / Branch */}
                  <div className="pac-capacity-tile">
                    <div className="pac-cap-top">
                      <div>
                        <div className="pac-cap-title">Counters / Branch</div>
                        <div className="pac-cap-sub">
                          {unlimitedCountersOn
                            ? 'Unlimited counters'
                            : `Max ${draftLimits.maxCounters ?? 3} total`}
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={unlimitedCountersOn}
                        className={`pac-switch ${unlimitedCountersOn ? 'on' : ''}`}
                        onClick={() =>
                          setDraftLimits((prev) => ({
                            ...prev,
                            maxCounters: unlimitedCountersOn
                              ? selectedPlanBase.limits.maxCounters < 999
                                ? selectedPlanBase.limits.maxCounters
                                : 3
                              : 999,
                          }))
                        }
                      >
                        <span className="pac-switch-thumb" />
                      </button>
                    </div>
                    {!unlimitedCountersOn && (
                      <input
                        type="number"
                        min={1}
                        className="pac-cap-input"
                        value={draftLimits.maxCounters ?? 3}
                        onChange={(e) =>
                          setDraftLimits((prev) => ({ ...prev, maxCounters: Math.max(1, Number(e.target.value || 1)) }))
                        }
                      />
                    )}
                  </div>
                </div>
              </div>

              {/* Card 2: Feature & Module Toggles (X/23 enabled) */}
              <div className="pac-card" style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
                  <div className="pac-section-heading" style={{ margin: 0 }}>
                    <Layers size={17} color="#3b1e36" />
                    <span>Feature &amp; Module Toggles ({enabledFeatureCount}/{featureCatalog.length} enabled)</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    {selectedCustomerPlan?.code === 'PREMIUM' ? (
                      <span className="pac-free-pill">Premium: All Add-ons Free</span>
                    ) : selectedCustomerPlan ? (
                      <button
                        type="button"
                        className="pac-btn-outline"
                        style={{ padding: '0.42rem 0.8rem', fontSize: '0.78rem' }}
                        onClick={handleSavePlanAddonPricesOnly}
                        disabled={saving}
                      >
                        <Save size={13} /> Save {formatPlanLabel(selectedCustomerPlan.code)} Prices
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="pac-btn-outline"
                      style={{ padding: '0.42rem 0.8rem', fontSize: '0.78rem' }}
                      onClick={handleEnableAllFeatures}
                      disabled={saving}
                    >
                      Enable All Features
                    </button>
                  </div>
                </div>

                {groupedFeatures.map(([cat, catFeatures]) => (
                  <div key={cat}>
                    <div className="pac-cat-header">{cat}</div>
                    <div className="pac-feature-grid">
                      {catFeatures.map((f) => {
                        const baseVal = Boolean(selectedPlanBase.modules[f.key]);
                        const hasOverride = typeof draftOverrides[f.key] === 'boolean' && draftOverrides[f.key] !== baseVal;
                        const effectiveVal = typeof draftOverrides[f.key] === 'boolean' ? draftOverrides[f.key] : baseVal;
                        const isPremiumPlan = selectedCustomerPlan?.code === 'PREMIUM';
                        const addonMinor = selectedCustomerPlan
                          ? draftPlanAddonPrices[selectedCustomerPlan.id]?.[f.key] ?? DEFAULT_FEATURE_ADDON_PRICES_MINOR[f.key] ?? 19900
                          : 0;
                        const addonRupees = Math.round(addonMinor / 100);
                        const isRequested = Boolean(
                          selectedCustomer?.pendingAddonRequests?.some((r) => r.featureKey === f.key)
                        );
                        return (
                          <div key={f.key} className={`pac-feature-tile ${hasOverride || isRequested ? 'override' : ''}`}>
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div className="pac-feature-title-row">
                                <span className="pac-feature-title">{f.label}</span>
                                {hasOverride && <span className="pac-override-pill">Override</span>}
                                {isRequested && <span className="pac-req-pill">Requested</span>}
                              </div>
                              <div className="pac-feature-sub">
                                Plan default: {baseVal ? 'On' : 'Off'}
                                {isPremiumPlan && ' • Free in Premium'}
                              </div>
                              {!isPremiumPlan && selectedCustomerPlan && (
                                <div className="pac-addon-price-row">
                                  <span className="pac-addon-price-label">Add-on Price:</span>
                                  <span className="pac-addon-price-box">
                                    <span>₹</span>
                                    <input
                                      type="number"
                                      min={0}
                                      step="1"
                                      className="pac-addon-price-input"
                                      aria-label={`${f.label} add-on price`}
                                      value={addonRupees}
                                      onChange={(e) => setAddonPriceRupees(selectedCustomerPlan.id, f.key, e.target.value)}
                                    />
                                    <span>/mo</span>
                                  </span>
                                </div>
                              )}
                            </div>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={effectiveVal}
                              className={`pac-switch ${effectiveVal ? 'on' : ''}`}
                              onClick={() => toggleOverrideKey(f.key, !effectiveVal)}
                            >
                              <span className="pac-switch-thumb" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="pac-card" style={{ padding: '2rem', color: '#64748b' }}>
              Select a customer workspace to customize overrides.
            </div>
          )}
        </div>
      ) : (
        /* Plan Matrix Mode (Standard -> Pro -> Premium) */
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div className="pac-tier-grid">
            {plans.map((p) => {
              const codeLower = p.code.toLowerCase();
              const cls = codeLower === 'pro' ? 'pro' : codeLower === 'premium' ? 'premium' : '';
              const enabledCount = featureCatalog.filter((f) => Boolean(draftPlanModules[p.id]?.[f.key])).length;
              return (
                <div key={p.id} className={`pac-tier-card ${cls}`}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong style={{ fontSize: '1rem' }}>{p.name} ({p.code})</strong>
                    <button
                      type="button"
                      className="pac-btn-primary"
                      style={{ padding: '0.38rem 0.78rem', fontSize: '0.76rem' }}
                      onClick={() => handleSavePlanMatrix(p)}
                      disabled={saving}
                    >
                      <Save size={13} /> Save {formatPlanLabel(p.code)}
                    </button>
                  </div>
                  <div style={{ fontSize: '0.78rem', color: '#64748b' }}>{p.description}</div>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#3b1e36' }}>
                    {enabledCount} / {featureCatalog.length} features enabled
                  </div>
                </div>
              );
            })}
          </div>

          <div className="pac-card" style={{ padding: 0, overflowX: 'auto' }}>
            <table className="pac-matrix-table">
              <thead>
                <tr>
                  <th>Feature / Module</th>
                  {plans.map((p) => (
                    <th key={p.id} style={{ textAlign: 'center' }}>{formatPlanLabel(p.code)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {groupedFeatures.map(([cat, items]) => (
                  <React.Fragment key={cat}>
                    <tr className="pac-cat-row">
                      <td colSpan={1 + plans.length}>{cat}</td>
                    </tr>
                    {items.map((f) => (
                      <tr key={f.key}>
                        <td>
                          <div style={{ fontWeight: 700, fontSize: '0.84rem' }}>{f.label}</div>
                          <div style={{ fontSize: '0.74rem', color: '#64748b' }}>{f.description}</div>
                        </td>
                        {plans.map((p) => {
                          const on = Boolean(draftPlanModules[p.id]?.[f.key]);
                          const isPremium = p.code === 'PREMIUM';
                          const addonMinor = draftPlanAddonPrices[p.id]?.[f.key] ?? DEFAULT_FEATURE_ADDON_PRICES_MINOR[f.key] ?? 19900;
                          const addonRupees = Math.round(addonMinor / 100);
                          return (
                            <td key={p.id} style={{ textAlign: 'center' }}>
                              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px' }}>
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={on}
                                  className={`pac-switch ${on ? 'on' : ''}`}
                                  onClick={() =>
                                    setDraftPlanModules((prev) => ({
                                      ...prev,
                                      [p.id]: { ...(prev[p.id] || {}), [f.key]: !on },
                                    }))
                                  }
                                >
                                  <span className="pac-switch-thumb" />
                                </button>
                                {isPremium ? (
                                  <span className="pac-free-pill">Free</span>
                                ) : (
                                  <span className="pac-addon-price-box" title="Add-on price when locked">
                                    <span>₹</span>
                                    <input
                                      type="number"
                                      min={0}
                                      step="1"
                                      className="pac-addon-price-input"
                                      aria-label={`${p.code} ${f.label} add-on price`}
                                      value={addonRupees}
                                      onChange={(e) => setAddonPriceRupees(p.id, f.key, e.target.value)}
                                    />
                                    <span>/mo</span>
                                  </span>
                                )}
                              </div>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
