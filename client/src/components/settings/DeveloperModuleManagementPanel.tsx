import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  adminFetchSubscriptions,
  adminUpdateCustomerModuleOverrides,
  adminFetchCustomerRoleModules,
  adminSaveCustomerRoleModules,
  type CustomerSubscription,
  type SubscriptionPlan,
  type PlanFeatureDef,
} from '../../api';
import { PLAN_FEATURES, normalizePlanFeatures } from '../../../../shared/plans.ts';
import { APP_MODULES, DEFAULT_ROLE_MODULE_ACCESS, type RoleModuleAccessConfig } from '../../../../shared/modules.ts';
import { RefreshCw, Search, Sliders, Shield, Eye, RotateCcw, Save, X, Check } from 'lucide-react';

interface Props {
  showToast?: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

export const DeveloperModuleManagementPanel: React.FC<Props> = ({ showToast = () => {} }) => {
  const [subTab, setSubTab] = useState<'customer' | 'plan' | 'comparison'>('customer');
  const [loading, setLoading] = useState(true);
  const [subscriptions, setSubscriptions] = useState<CustomerSubscription[]>([]);
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [featureCatalog, setFeatureCatalog] = useState<PlanFeatureDef[]>(PLAN_FEATURES);
  const [search, setSearch] = useState('');

  // Manage Subscription Module Overrides dialog
  const [manageTarget, setManageTarget] = useState<CustomerSubscription | null>(null);
  const [draftOverrides, setDraftOverrides] = useState<Record<string, boolean>>({});
  const [savingManage, setSavingManage] = useState(false);

  // Role Access dialog
  const [roleTarget, setRoleTarget] = useState<CustomerSubscription | null>(null);
  const [roleConfig, setRoleConfig] = useState<RoleModuleAccessConfig>(DEFAULT_ROLE_MODULE_ACCESS);
  const [loadingRole, setLoadingRole] = useState(false);
  const [savingRole, setSavingRole] = useState(false);

  // View Modules dialog
  const [viewTarget, setViewTarget] = useState<CustomerSubscription | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await adminFetchSubscriptions();
      setSubscriptions(res.subscriptions || []);
      setPlans(res.plans || []);
      if (res.featureCatalog?.length) setFeatureCatalog(res.featureCatalog);
    } catch (err: any) {
      showToast(err?.message || 'Failed to load module management data', 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const filtered = useMemo(() => {
    if (!search.trim()) return subscriptions;
    const q = search.trim().toLowerCase();
    return subscriptions.filter(
      (s) =>
        (s.shopName || '').toLowerCase().includes(q) ||
        (s.ownerName || '').toLowerCase().includes(q) ||
        (s.email || '').toLowerCase().includes(q) ||
        (s.planCode || '').toLowerCase().includes(q)
    );
  }, [subscriptions, search]);

  const openManageDialog = (sub: CustomerSubscription) => {
    setManageTarget(sub);
    setDraftOverrides({ ...(sub.moduleOverrides || {}) });
  };

  const handleSaveManage = async () => {
    if (!manageTarget) return;
    setSavingManage(true);
    try {
      await adminUpdateCustomerModuleOverrides(manageTarget.tenantId, {
        moduleOverrides: draftOverrides,
        notes: 'Updated via Developer Module Management',
      });
      showToast(`Saved module overrides for ${manageTarget.shopName}`, 'success');
      setManageTarget(null);
      await loadData();
    } catch (err: any) {
      showToast(err?.message || 'Failed to save module overrides', 'error');
    } finally {
      setSavingManage(false);
    }
  };

  const handleResetManage = async () => {
    if (!manageTarget) return;
    setSavingManage(true);
    try {
      await adminUpdateCustomerModuleOverrides(manageTarget.tenantId, {
        resetToDefaults: true,
        notes: 'Reset to Plan Defaults via Developer Module Management',
      });
      showToast(`Reset ${manageTarget.shopName} modules to ${manageTarget.planCode} defaults`, 'success');
      setManageTarget(null);
      await loadData();
    } catch (err: any) {
      showToast(err?.message || 'Failed to reset modules', 'error');
    } finally {
      setSavingManage(false);
    }
  };

  const openRoleDialog = async (sub: CustomerSubscription) => {
    setRoleTarget(sub);
    setLoadingRole(true);
    try {
      const res = await adminFetchCustomerRoleModules(sub.tenantId);
      if (res.access) setRoleConfig(res.access);
    } catch (err: any) {
      showToast(err?.message || 'Failed to load customer role access', 'error');
      setRoleConfig(DEFAULT_ROLE_MODULE_ACCESS);
    } finally {
      setLoadingRole(false);
    }
  };

  const handleSaveRoleAccess = async () => {
    if (!roleTarget) return;
    setSavingRole(true);
    try {
      await adminSaveCustomerRoleModules(roleTarget.tenantId, { access: roleConfig });
      showToast(`Updated Admin & Store Manager role toggles for ${roleTarget.shopName}`, 'success');
      setRoleTarget(null);
    } catch (err: any) {
      showToast(err?.message || 'Failed to save role access', 'error');
    } finally {
      setSavingRole(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Header */}
      <div
        style={{
          background: '#ffffff',
          border: '1px solid #e2e8f0',
          borderRadius: '14px',
          padding: '1.1rem 1.35rem',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '1rem',
          flexWrap: 'wrap',
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: '1.2rem', fontWeight: 800, color: '#0f172a' }}>Module Management</h2>
          <p style={{ margin: '4px 0 0', fontSize: '0.84rem', color: '#64748b' }}>
            Manage customer-wise feature overrides, role visibility (Super Admin &amp; Store Manager), and plan comparisons
          </p>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button type="button" className={`btn ${subTab === 'customer' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setSubTab('customer')}>
            Customer-wise Access
          </button>
          <button type="button" className={`btn ${subTab === 'plan' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setSubTab('plan')}>
            Plan Features
          </button>
          <button type="button" className={`btn ${subTab === 'comparison' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setSubTab('comparison')}>
            Feature Comparison
          </button>
          <button type="button" className="btn btn-secondary" onClick={loadData} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
      </div>

      {/* Sub-tab 1: Customer-wise Access */}
      {subTab === 'customer' && (
        <>
          <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px', padding: '0.85rem 1rem', position: 'relative' }}>
            <Search size={15} style={{ position: 'absolute', left: '24px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
            <input
              type="text"
              className="form-input"
              style={{ width: '100%', paddingLeft: '32px' }}
              placeholder="Search business, owner, email, or plan..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '14px', overflowX: 'auto' }}>
            <table className="data-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Business</th>
                  <th>Plan &amp; Status</th>
                  <th>Unlocked Features</th>
                  <th>Custom Overrides</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((sub) => {
                  const unlockedCount = Object.values(sub.effectiveFeatures || {}).filter(Boolean).length;
                  const overrideCount = Object.keys(sub.moduleOverrides || {}).length;
                  return (
                    <tr key={sub.tenantId}>
                      <td>
                        <div style={{ fontWeight: 700, color: '#0f172a' }}>{sub.shopName}</div>
                        <div style={{ fontSize: '0.74rem', color: '#64748b' }}>{sub.ownerName || sub.email || sub.tenantId}</div>
                      </td>
                      <td>
                        <span className="badge" style={{ background: '#f1f5f9', color: '#0f172a', fontWeight: 700 }}>{sub.planCode}</span>
                        <div style={{ fontSize: '0.74rem', color: '#64748b', marginTop: '3px' }}>{sub.status}</div>
                      </td>
                      <td>
                        <strong>{unlockedCount}</strong> / {featureCatalog.length} features
                      </td>
                      <td>
                        {overrideCount > 0 ? (
                          <span className="badge" style={{ background: '#f5f3ff', color: '#6d28d9', border: '1px solid #ddd6fe' }}>
                            {overrideCount} custom override{overrideCount > 1 ? 's' : ''}
                          </span>
                        ) : (
                          <span style={{ fontSize: '0.78rem', color: '#94a3b8' }}>Plan Defaults</span>
                        )}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                          <button type="button" className="btn btn-primary" style={{ padding: '4px 9px', fontSize: '0.75rem' }} onClick={() => openManageDialog(sub)}>
                            <Sliders size={13} /> Manage
                          </button>
                          <button type="button" className="btn btn-secondary" style={{ padding: '4px 9px', fontSize: '0.75rem' }} onClick={() => openRoleDialog(sub)}>
                            <Shield size={13} /> Role Access
                          </button>
                          <button type="button" className="btn btn-secondary" style={{ padding: '4px 9px', fontSize: '0.75rem' }} onClick={() => setViewTarget(sub)}>
                            <Eye size={13} /> View Modules
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* Sub-tab 2: Plan Features */}
      {subTab === 'plan' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '1rem' }}>
          {plans.map((p) => {
            const feats = normalizePlanFeatures(p.features);
            return (
              <div key={p.id} style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '14px', padding: '1.15rem' }}>
                <h3 style={{ margin: '0 0 0.25rem', fontSize: '1.02rem', fontWeight: 800 }}>{p.name} ({p.code})</h3>
                <p style={{ margin: '0 0 0.85rem', fontSize: '0.78rem', color: '#64748b' }}>{p.description}</p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                  {featureCatalog.map((f) => {
                    const on = Boolean(feats.modules[f.key]);
                    return (
                      <div key={f.key} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.78rem', padding: '4px 0', borderBottom: '1px dashed #f1f5f9' }}>
                        <span>{f.label}</span>
                        <span style={{ fontWeight: 700, color: on ? '#047857' : '#94a3b8' }}>{on ? 'Included' : '—'}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Sub-tab 3: Feature Comparison */}
      {subTab === 'comparison' && (
        <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '14px', overflowX: 'auto' }}>
          <table className="data-table" style={{ width: '100%' }}>
            <thead>
              <tr>
                <th>Feature</th>
                <th>Category</th>
                {plans.map((p) => (
                  <th key={p.id} style={{ textAlign: 'center' }}>{p.code}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {featureCatalog.map((f) => (
                <tr key={f.key}>
                  <td style={{ fontWeight: 600 }}>{f.label}</td>
                  <td><span className="badge" style={{ background: '#f1f5f9', color: '#334155' }}>{f.category}</span></td>
                  {plans.map((p) => {
                    const on = Boolean(normalizePlanFeatures(p.features).modules[f.key]);
                    return (
                      <td key={p.id} style={{ textAlign: 'center', fontWeight: 700, color: on ? '#047857' : '#cbd5e1' }}>
                        {on ? '✓' : '✕'}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Manage Subscription Modules Dialog */}
      {manageTarget && (
        <div className="modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.55)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
          <div className="modal-card" style={{ background: '#ffffff', borderRadius: '16px', width: '100%', maxWidth: '680px', maxHeight: '88vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div style={{ padding: '1rem 1.35rem', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800 }}>Manage Modules: {manageTarget.shopName}</h3>
                <div style={{ fontSize: '0.76rem', color: '#64748b' }}>Plan: {manageTarget.planCode} • Tenant-isolated overrides</div>
              </div>
              <button type="button" className="btn btn-secondary" onClick={() => setManageTarget(null)}><X size={16} /></button>
            </div>
            <div style={{ padding: '1.15rem 1.35rem', overflowY: 'auto', flex: 1 }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: '0.6rem' }}>
                {featureCatalog.map((f) => {
                  const current = typeof draftOverrides[f.key] === 'boolean' ? draftOverrides[f.key] : Boolean(manageTarget.effectiveFeatures?.[f.key]);
                  return (
                    <label key={f.key} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '0.55rem 0.75rem', fontSize: '0.8rem' }}>
                      <span>{f.label}</span>
                      <input
                        type="checkbox"
                        checked={current}
                        onChange={(e) => setDraftOverrides((prev) => ({ ...prev, [f.key]: e.target.checked }))}
                      />
                    </label>
                  );
                })}
              </div>
            </div>
            <div style={{ padding: '0.85rem 1.35rem', borderTop: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', gap: '8px', flexShrink: 0, background: '#f8fafc' }}>
              <button type="button" className="btn btn-secondary" onClick={handleResetManage} disabled={savingManage}>
                <RotateCcw size={14} /> Reset to Plan Defaults
              </button>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button type="button" className="btn btn-secondary" onClick={() => setManageTarget(null)}>Cancel</button>
                <button type="button" className="btn btn-primary" onClick={handleSaveManage} disabled={savingManage}>
                  <Save size={14} /> {savingManage ? 'Saving...' : 'Save Overrides'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Role Access Dialog (Admin/owner & Store Manager/manager; POS Billing & Cashier independent) */}
      {roleTarget && (
        <div className="modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.55)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
          <div className="modal-card" style={{ background: '#ffffff', borderRadius: '16px', width: '100%', maxWidth: '720px', maxHeight: '88vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div style={{ padding: '1rem 1.35rem', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800 }}>Role Access: {roleTarget.shopName}</h3>
                <div style={{ fontSize: '0.76rem', color: '#64748b' }}>POS Billing &amp; Cashier operations remain completely independent and unblocked.</div>
              </div>
              <button type="button" className="btn btn-secondary" onClick={() => setRoleTarget(null)}><X size={16} /></button>
            </div>
            <div style={{ padding: '1.15rem 1.35rem', overflowY: 'auto', flex: 1 }}>
              {loadingRole ? (
                <div style={{ padding: '2rem', textAlign: 'center', color: '#64748b' }}>Loading role module access...</div>
              ) : (
                <table className="data-table" style={{ width: '100%' }}>
                  <thead>
                    <tr>
                      <th>Module</th>
                      <th style={{ textAlign: 'center' }}>Admin (Owner)</th>
                      <th style={{ textAlign: 'center' }}>Store Manager</th>
                    </tr>
                  </thead>
                  <tbody>
                    {APP_MODULES.map((m) => {
                      const ownerLocked = m.key === 'settings';
                      const ownerOn = ownerLocked ? true : (roleConfig.owner?.[m.key] ?? true);
                      const mgrOn = roleConfig.manager?.[m.key] ?? true;
                      return (
                        <tr key={m.key}>
                          <td>
                            <div style={{ fontWeight: 600 }}>{m.name}</div>
                            <div style={{ fontSize: '0.72rem', color: '#64748b' }}>{m.description}</div>
                          </td>
                          <td style={{ textAlign: 'center' }}>
                            <input
                              type="checkbox"
                              checked={ownerOn}
                              disabled={ownerLocked}
                              onChange={(e) =>
                                setRoleConfig((prev) => ({
                                  ...prev,
                                  owner: { ...prev.owner, [m.key]: e.target.checked },
                                }))
                              }
                            />
                          </td>
                          <td style={{ textAlign: 'center' }}>
                            <input
                              type="checkbox"
                              checked={mgrOn}
                              onChange={(e) =>
                                setRoleConfig((prev) => ({
                                  ...prev,
                                  manager: { ...prev.manager, [m.key]: e.target.checked },
                                }))
                              }
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
            <div style={{ padding: '0.85rem 1.35rem', borderTop: '1px solid #e2e8f0', display: 'flex', justifyContent: 'flex-end', gap: '8px', flexShrink: 0, background: '#f8fafc' }}>
              <button type="button" className="btn btn-secondary" onClick={() => setRoleTarget(null)}>Cancel</button>
              <button type="button" className="btn btn-primary" onClick={handleSaveRoleAccess} disabled={savingRole || loadingRole}>
                <Check size={14} /> {savingRole ? 'Saving...' : 'Save Role Access'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* View Effective Modules Dialog */}
      {viewTarget && (
        <div className="modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.55)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
          <div className="modal-card" style={{ background: '#ffffff', borderRadius: '16px', width: '100%', maxWidth: '620px', maxHeight: '85vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div style={{ padding: '1rem 1.35rem', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0 }}>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800 }}>Effective Unlocked Modules: {viewTarget.shopName}</h3>
              <button type="button" className="btn btn-secondary" onClick={() => setViewTarget(null)}><X size={16} /></button>
            </div>
            <div style={{ padding: '1.15rem 1.35rem', overflowY: 'auto', flex: 1, display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
              {featureCatalog.map((f) => {
                const on = Boolean(viewTarget.effectiveFeatures?.[f.key]);
                return (
                  <span
                    key={f.key}
                    style={{
                      fontSize: '0.78rem',
                      padding: '5px 10px',
                      borderRadius: '999px',
                      fontWeight: 600,
                      background: on ? '#ecfdf5' : '#f8fafc',
                      color: on ? '#047857' : '#94a3b8',
                      border: `1px solid ${on ? '#a7f3d0' : '#e2e8f0'}`,
                    }}
                  >
                    {on ? '✓' : '✕'} {f.label}
                  </span>
                );
              })}
            </div>
            <div style={{ padding: '0.85rem 1.35rem', borderTop: '1px solid #e2e8f0', display: 'flex', justifyContent: 'flex-end', flexShrink: 0, background: '#f8fafc' }}>
              <button type="button" className="btn btn-secondary" onClick={() => setViewTarget(null)}>Close</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
