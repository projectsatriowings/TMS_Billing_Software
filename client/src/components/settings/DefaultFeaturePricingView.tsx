import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  adminFetchPlans,
  adminUpdatePlan,
  type SubscriptionPlan,
  type PlanFeatureDef,
} from '../../api';
import {
  PLAN_FEATURES,
  DEFAULT_FEATURE_ADDON_PRICES_MINOR,
  normalizePlanFeatures,
} from '../../../../shared/plans.ts';
import { IndianRupee, RefreshCw, Save, Search, Copy, CheckCircle2 } from 'lucide-react';
import './PlanAccessControlView.css';

interface Props {
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

export const DefaultFeaturePricingView: React.FC<Props> = ({ showToast }) => {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [featureCatalog, setFeatureCatalog] = useState<PlanFeatureDef[]>(PLAN_FEATURES);
  const [draftAddonPrices, setDraftAddonPrices] = useState<Record<string, Record<string, number>>>({});
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');

  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  const loadPlans = useCallback(async () => {
    setLoading(true);
    try {
      const res = await adminFetchPlans();
      const pls = res.plans || [];
      setPlans(pls);
      if (res.featureCatalog?.length) setFeatureCatalog(res.featureCatalog);

      const pricesMap: Record<string, Record<string, number>> = {};
      for (const p of pls) {
        const norm = normalizePlanFeatures(p.features, p.code);
        pricesMap[p.id] = { ...(norm.addonPrices || {}) };
      }
      setDraftAddonPrices(pricesMap);
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to load default feature pricing', 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadPlans();
  }, [loadPlans]);

  const stdPlan = useMemo(() => plans.find((p) => p.code === 'STANDARD') || null, [plans]);
  const proPlan = useMemo(() => plans.find((p) => p.code === 'PRO') || null, [plans]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const f of featureCatalog) set.add(f.category || 'Core');
    return ['ALL', ...Array.from(set)];
  }, [featureCatalog]);

  const groupedFeatures = useMemo(() => {
    const q = search.trim().toLowerCase();
    const groups: Record<string, PlanFeatureDef[]> = {};
    for (const f of featureCatalog) {
      const cat = f.category || 'Core';
      if (categoryFilter !== 'ALL' && cat !== categoryFilter) continue;
      if (q && !f.label.toLowerCase().includes(q) && !f.description.toLowerCase().includes(q)) continue;
      if (!groups[cat]) groups[cat] = [];
      groups[cat].push(f);
    }
    return Object.entries(groups);
  }, [featureCatalog, search, categoryFilter]);

  const setPriceRupees = (planId: string, featureKey: string, rawVal: string) => {
    const parsed = parseFloat(rawVal);
    const minor = Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 100) : 0;
    setDraftAddonPrices((prev) => ({
      ...prev,
      [planId]: {
        ...(prev[planId] || {}),
        [featureKey]: minor,
      },
    }));
  };

  const handleCopyStdToPro = () => {
    if (!stdPlan || !proPlan) return;
    setDraftAddonPrices((prev) => ({
      ...prev,
      [proPlan.id]: { ...(prev[stdPlan.id] || {}) },
    }));
    showToastRef.current('Copied Standard add-on prices to Pro draft. Click Save All Default Prices to persist.', 'info');
  };

  const handleSavePlanPrices = async (plan: SubscriptionPlan) => {
    if (plan.code === 'PREMIUM') return;
    setSaving(true);
    try {
      const existing = normalizePlanFeatures(plan.features, plan.code);
      await adminUpdatePlan(plan.id, {
        features: {
          modules: existing.modules,
          limits: existing.limits,
          addonPrices: draftAddonPrices[plan.id] || existing.addonPrices || { ...DEFAULT_FEATURE_ADDON_PRICES_MINOR },
        },
      });
      showToastRef.current(`Saved default add-on pricing for ${plan.name}`, 'success');
      window.dispatchEvent(new Event('subscription_updated'));
      void loadPlans();
    } catch (err: any) {
      showToastRef.current(err?.message || `Failed to save pricing for ${plan.name}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAll = async () => {
    const targets = [stdPlan, proPlan].filter(Boolean) as SubscriptionPlan[];
    if (targets.length === 0) return;
    setSaving(true);
    try {
      for (const plan of targets) {
        const existing = normalizePlanFeatures(plan.features, plan.code);
        await adminUpdatePlan(plan.id, {
          features: {
            modules: existing.modules,
            limits: existing.limits,
            addonPrices: draftAddonPrices[plan.id] || existing.addonPrices || { ...DEFAULT_FEATURE_ADDON_PRICES_MINOR },
          },
        });
      }
      showToastRef.current('Saved default feature & module add-on prices for Standard & Pro', 'success');
      window.dispatchEvent(new Event('subscription_updated'));
      void loadPlans();
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to save default add-on prices', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="pac-root">
      <div className="pac-hero">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '1rem' }}>
          <div>
            <h2 className="pac-hero-title">
              <IndianRupee size={20} />
              Default Feature &amp; Module Add-on Pricing
            </h2>
            <p className="pac-hero-sub">
              Set the default monthly add-on price (₹/mo) for every locked feature on Standard &amp; Pro. All modules &amp; features remain free on Premium.
            </p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
            <button type="button" className="pac-refresh-btn" onClick={loadPlans} disabled={loading || saving}>
              <RefreshCw size={14} className={loading ? 'spin' : ''} /> Refresh
            </button>
            <button
              type="button"
              className="pac-tab-btn active"
              style={{ padding: '0.5rem 1rem' }}
              onClick={handleSaveAll}
              disabled={saving || loading}
            >
              <Save size={14} /> {saving ? 'Saving...' : 'Save All Default Prices'}
            </button>
          </div>
        </div>
      </div>

      {/* Tier Overview Cards */}
      <div className="pac-tier-grid">
        {stdPlan && (
          <div className="pac-tier-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
              <strong style={{ fontSize: '0.96rem' }}>Standard Default Add-ons</strong>
              <button
                type="button"
                className="pac-btn-primary"
                style={{ padding: '0.35rem 0.72rem', fontSize: '0.75rem' }}
                onClick={() => handleSavePlanPrices(stdPlan)}
                disabled={saving}
              >
                <Save size={12} /> Save Standard
              </button>
            </div>
            <div style={{ fontSize: '0.76rem', color: '#64748b' }}>
              Applies by default to all Standard workspaces unless a per-customer price override is set.
            </div>
          </div>
        )}

        {proPlan && (
          <div className="pac-tier-card pro">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
              <strong style={{ fontSize: '0.96rem' }}>Pro Default Add-ons</strong>
              <button
                type="button"
                className="pac-btn-primary"
                style={{ padding: '0.35rem 0.72rem', fontSize: '0.75rem' }}
                onClick={() => handleSavePlanPrices(proPlan)}
                disabled={saving}
              >
                <Save size={12} /> Save Pro
              </button>
            </div>
            <div style={{ fontSize: '0.76rem', color: '#64748b' }}>
              Applies by default to all Pro workspaces when a module is locked unless overridden per customer.
            </div>
          </div>
        )}

        <div className="pac-tier-card premium">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
            <strong style={{ fontSize: '0.96rem' }}>Premium Enterprise</strong>
            <span className="pac-free-pill">
              <CheckCircle2 size={12} style={{ marginRight: '4px' }} /> Free (Included)
            </span>
          </div>
          <div style={{ fontSize: '0.76rem', color: '#64748b' }}>
            All {featureCatalog.length} modules &amp; features are unlocked free under Premium Enterprise.
          </div>
        </div>
      </div>

      {/* Filters & Helper Toolbar */}
      <div className="pac-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap', flex: '1 1 360px' }}>
          <div style={{ position: 'relative', minWidth: '220px', flex: '0 1 280px' }}>
            <Search size={14} style={{ position: 'absolute', left: '11px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
            <input
              type="text"
              className="pac-search-input"
              placeholder="Search feature or module..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="pac-filter-pills">
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                className={`pac-filter-pill ${categoryFilter === cat ? 'active' : ''}`}
                onClick={() => setCategoryFilter(cat)}
              >
                {cat === 'ALL' ? 'All Categories' : cat}
              </button>
            ))}
          </div>
        </div>
        {stdPlan && proPlan && (
          <button type="button" className="pac-btn-outline" onClick={handleCopyStdToPro} disabled={saving}>
            <Copy size={13} /> Copy Standard → Pro
          </button>
        )}
      </div>

      {/* Default Feature Pricing Matrix Table */}
      <div className="pac-card" style={{ padding: 0, overflowX: 'auto' }}>
        <table className="pac-matrix-table">
          <thead>
            <tr>
              <th>Feature / Module</th>
              <th style={{ textAlign: 'center' }}>Standard Default</th>
              <th style={{ textAlign: 'center' }}>Standard Add-on Price (₹/mo)</th>
              <th style={{ textAlign: 'center' }}>Pro Default</th>
              <th style={{ textAlign: 'center' }}>Pro Add-on Price (₹/mo)</th>
              <th style={{ textAlign: 'center' }}>Premium</th>
            </tr>
          </thead>
          <tbody>
            {groupedFeatures.length === 0 ? (
              <tr>
                <td colSpan={6} style={{ textAlign: 'center', padding: '2rem', color: '#64748b' }}>
                  No features match this search filter.
                </td>
              </tr>
            ) : (
              groupedFeatures.map(([cat, items]) => (
                <React.Fragment key={cat}>
                  <tr className="pac-cat-row">
                    <td colSpan={6}>{cat}</td>
                  </tr>
                  {items.map((f) => {
                    const stdNorm = stdPlan ? normalizePlanFeatures(stdPlan.features, stdPlan.code) : null;
                    const proNorm = proPlan ? normalizePlanFeatures(proPlan.features, proPlan.code) : null;
                    const stdIncluded = Boolean(stdNorm?.modules[f.key]);
                    const proIncluded = Boolean(proNorm?.modules[f.key]);
                    const stdPriceMinor = stdPlan
                      ? draftAddonPrices[stdPlan.id]?.[f.key] ?? DEFAULT_FEATURE_ADDON_PRICES_MINOR[f.key] ?? 19900
                      : 0;
                    const proPriceMinor = proPlan
                      ? draftAddonPrices[proPlan.id]?.[f.key] ?? DEFAULT_FEATURE_ADDON_PRICES_MINOR[f.key] ?? 19900
                      : 0;
                    return (
                      <tr key={f.key}>
                        <td>
                          <div style={{ fontWeight: 700, fontSize: '0.84rem' }}>{f.label}</div>
                          <div style={{ fontSize: '0.73rem', color: '#64748b' }}>{f.description}</div>
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          <span className="pac-plan-mini-pill" style={stdIncluded ? { background: '#ecfdf5', color: '#047857', borderColor: '#a7f3d0' } : undefined}>
                            {stdIncluded ? 'Included' : 'Locked'}
                          </span>
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          {stdPlan && (
                            <span className="pac-addon-price-box">
                              <span>₹</span>
                              <input
                                type="number"
                                min={0}
                                step="1"
                                className="pac-addon-price-input"
                                aria-label={`Standard default price for ${f.label}`}
                                value={Math.round(stdPriceMinor / 100)}
                                onChange={(e) => setPriceRupees(stdPlan.id, f.key, e.target.value)}
                              />
                              <span>/mo</span>
                            </span>
                          )}
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          <span className="pac-plan-mini-pill" style={proIncluded ? { background: '#ecfdf5', color: '#047857', borderColor: '#a7f3d0' } : undefined}>
                            {proIncluded ? 'Included' : 'Locked'}
                          </span>
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          {proPlan && (
                            <span className="pac-addon-price-box">
                              <span>₹</span>
                              <input
                                type="number"
                                min={0}
                                step="1"
                                className="pac-addon-price-input"
                                aria-label={`Pro default price for ${f.label}`}
                                value={Math.round(proPriceMinor / 100)}
                                onChange={(e) => setPriceRupees(proPlan.id, f.key, e.target.value)}
                              />
                              <span>/mo</span>
                            </span>
                          )}
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          <span className="pac-free-pill">Free</span>
                        </td>
                      </tr>
                    );
                  })}
                </React.Fragment>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
