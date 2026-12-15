import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  adminFetchSubscriptions,
  adminFetchCustomerSubscription,
  adminUpdateCustomerSubscription,
  adminManageScheduledUpgrade,
  adminFetchPlans,
  adminCreatePlan,
  adminUpdatePlan,
  adminFetchSubscriptionHistory,
  adminFetchTenantDatabases,
  adminProvisionTenantDatabase,
  adminMigrateTenantDatabase,
  adminBackupTenantDatabase,
  adminFetchTenantBackups,
  adminFetchTenantProvisioningLogs,
  adminDeleteTenantDatabase,
  type CustomerSubscription,
  type SubscriptionPlan,
  type SubscriptionHistoryEntry,
  type PlanFeatureDef,
  type TenantDatabaseRow,
} from '../../api';
import { PLAN_FEATURES, formatTrialCountdown, normalizePlanFeatures } from '../../../../shared/plans.ts';
import {
  RefreshCw,
  Search,
  Eye,
  Sliders,
  Clock,
  Ban,
  CheckCircle2,
  Database,
  Server,
  HardDriveDownload,
  Trash2,
  Play,
  Plus,
  Edit3,
  X,
  AlertTriangle,
  Crown,
  Calendar,
} from 'lucide-react';

export type DeveloperPortalSection =
  | 'dashboard'
  | 'new_customers'
  | 'trial_customers'
  | 'active_customers'
  | 'plans'
  | 'history'
  | 'databases';

interface Props {
  activeSection: DeveloperPortalSection;
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

const SECTION_META: Record<DeveloperPortalSection, { title: string; subtitle: string }> = {
  dashboard: {
    title: 'Developer Dashboard',
    subtitle: 'Centralized SaaS control plane across all registered customer workspaces',
  },
  new_customers: {
    title: 'New Customers',
    subtitle: 'Recently registered businesses awaiting payment verification and activation',
  },
  trial_customers: {
    title: 'Trial Customers',
    subtitle: 'Customers currently evaluating the platform on active or expiring trial periods',
  },
  active_customers: {
    title: 'Active Customers',
    subtitle: 'Verified paid customer subscriptions with active feature entitlements',
  },
  plans: {
    title: 'Plan Management',
    subtitle: 'Configure STANDARD, PRO, and PREMIUM pricing, duration, and included features',
  },
  history: {
    title: 'Subscription History',
    subtitle: 'Immutable audit ledger of activations, renewals, upgrades, and payment verifications',
  },
  databases: {
    title: 'Tenant Databases (Neon Control Plane)',
    subtitle: 'Manage isolated Neon PostgreSQL databases, migrations, pools, backups, and offboarding',
  },
};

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

function toLocalDateInput(iso?: string | null, offsetDays = 0): string {
  const d = iso ? new Date(iso) : new Date(Date.now() + offsetDays * 86400_000);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function statusBadgeStyle(status: string): React.CSSProperties {
  switch (status) {
    case 'active':
    case 'paid':
      return { background: '#ecfdf5', color: '#047857', border: '1px solid #a7f3d0' };
    case 'trial':
      return { background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe' };
    case 'pending_payment':
    case 'pending':
    case 'new':
      return { background: '#fffbeb', color: '#b45309', border: '1px solid #fde68a' };
    case 'suspended':
    case 'expired':
    case 'failed':
    case 'provisioning_failed':
      return { background: '#fef2f2', color: '#b91c1c', border: '1px solid #fecaca' };
    default:
      return { background: '#f8fafc', color: '#475569', border: '1px solid #e2e8f0' };
  }
}

export const DeveloperSubscriptionPortal: React.FC<Props> = ({ activeSection, showToast }) => {
  const [loading, setLoading] = useState(true);
  const [subscriptions, setSubscriptions] = useState<CustomerSubscription[]>([]);
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [featureCatalog, setFeatureCatalog] = useState<PlanFeatureDef[]>(PLAN_FEATURES);
  const [history, setHistory] = useState<SubscriptionHistoryEntry[]>([]);
  const [tenantDbs, setTenantDbs] = useState<TenantDatabaseRow[]>([]);
  const [activePools, setActivePools] = useState<{ activeCount: number; maxActive: number; pools: any[] }>({
    activeCount: 0,
    maxActive: 100,
    pools: [],
  });
  const [neonConfigured, setNeonConfigured] = useState(false);
  const [provisionMode, setProvisionMode] = useState<'database' | 'project'>('database');

  // Filters
  const [search, setSearch] = useState('');
  const [planFilter, setPlanFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [paymentFilter, setPaymentFilter] = useState('ALL');
  const [historyActionFilter, setHistoryActionFilter] = useState('ALL');

  // View Customer Modal
  const [viewCustomer, setViewCustomer] = useState<CustomerSubscription | null>(null);
  const [loadingView, setLoadingView] = useState(false);

  // Manage Subscription Modal
  const [manageTarget, setManageTarget] = useState<CustomerSubscription | null>(null);
  const [manageMode, setManageMode] = useState<'paid' | 'trial' | 'payment'>('paid');
  const [mPlanCode, setMPlanCode] = useState('STANDARD');
  const [mProStores, setMProStores] = useState<3 | 5>(3);
  const [mBillingCycle, setMBillingCycle] = useState<'monthly' | 'yearly' | 'custom'>('monthly');
  const [mStartDate, setMStartDate] = useState('');
  const [mExpiryDate, setMExpiryDate] = useState('');
  const [mPaymentStatus, setMPaymentStatus] = useState('paid');
  const [mStatus, setMStatus] = useState('active');
  const [mAmountRupees, setMAmountRupees] = useState('0');
  const [mPaymentRef, setMPaymentRef] = useState('');
  const [mNotes, setMNotes] = useState('');
  const [savingManage, setSavingManage] = useState(false);

  // Scheduled Plans Modal
  const [scheduledModalCustomer, setScheduledModalCustomer] = useState<CustomerSubscription | null>(null);
  const [schedEdits, setSchedEdits] = useState<Record<string, { start: string; expiry: string }>>({});
  const [savingSchedId, setSavingSchedId] = useState<string | null>(null);
  const [schedError, setSchedError] = useState<string | null>(null);

  const openScheduledModal = (sub: CustomerSubscription) => {
    const initial: Record<string, { start: string; expiry: string }> = {};
    for (const su of sub.scheduledUpgrades || []) {
      initial[su.id] = {
        start: toLocalDateInput(su.scheduledStartDate),
        expiry: toLocalDateInput(su.scheduledExpiryDate),
      };
    }
    setSchedEdits(initial);
    setSchedError(null);
    setScheduledModalCustomer(sub);
  };

  const handleScheduledAction = async (
    sub: CustomerSubscription,
    scheduledId: string,
    action: 'reschedule' | 'activate_now' | 'cancel'
  ) => {
    setSavingSchedId(scheduledId);
    setSchedError(null);
    try {
      const edit = schedEdits[scheduledId];
      await adminManageScheduledUpgrade(sub.tenantId, scheduledId, {
        action,
        ...(action === 'reschedule' && edit
          ? { scheduledStartDate: edit.start, scheduledExpiryDate: edit.expiry }
          : {}),
      });
      await loadData();
      const refreshed = await adminFetchCustomerSubscription(sub.tenantId);
      if (refreshed?.subscription) {
        if ((refreshed.subscription.scheduledUpgrades?.length ?? 0) === 0) {
          setScheduledModalCustomer(null);
        } else {
          openScheduledModal(refreshed.subscription);
        }
      } else {
        setScheduledModalCustomer(null);
      }
    } catch (err: any) {
      setSchedError(err?.message || 'Failed to update scheduled plan');
    } finally {
      setSavingSchedId(null);
    }
  };

  // Configure Plan Modal
  const [planModalOpen, setPlanModalOpen] = useState(false);
  const [editingPlan, setEditingPlan] = useState<SubscriptionPlan | null>(null);
  const [pCode, setPCode] = useState('');
  const [pName, setPName] = useState('');
  const [pDesc, setPDesc] = useState('');
  const [pMonthlyRupees, setPMonthlyRupees] = useState('999');
  const [pYearlyRupees, setPYearlyRupees] = useState('9999');
  const [pDurationDays, setPDurationDays] = useState('30');
  const [pActive, setPActive] = useState(true);
  const [pModules, setPModules] = useState<Record<string, boolean>>({});
  const [savingPlan, setSavingPlan] = useState(false);

  // Tenant DB Backups / Logs Modal
  const [dbDetailTenant, setDbDetailTenant] = useState<TenantDatabaseRow | null>(null);
  const [dbDetailTab, setDbDetailTab] = useState<'backups' | 'logs'>('backups');
  const [dbBackups, setDbBackups] = useState<any[]>([]);
  const [dbLogs, setDbLogs] = useState<any[]>([]);
  const [busyTenantId, setBusyTenantId] = useState<string | null>(null);
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      if (activeSection === 'plans') {
        const res = await adminFetchPlans();
        setPlans(res.plans || []);
        if (res.featureCatalog?.length) setFeatureCatalog(res.featureCatalog);
      } else if (activeSection === 'history') {
        const res = await adminFetchSubscriptionHistory();
        setHistory(res.history || []);
      } else if (activeSection === 'databases') {
        const res = await adminFetchTenantDatabases();
        setTenantDbs(res.tenants || []);
        setActivePools(res.activePools || { activeCount: 0, maxActive: 100, pools: [] });
        setNeonConfigured(Boolean(res.neonConfigured));
        setProvisionMode(res.provisionMode || 'database');
      } else {
        const res = await adminFetchSubscriptions();
        setSubscriptions(res.subscriptions || []);
        setPlans(res.plans || []);
        if (res.featureCatalog?.length) setFeatureCatalog(res.featureCatalog);
      }
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to load Developer Portal data', 'error');
    } finally {
      setLoading(false);
    }
  }, [activeSection]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // KPI metrics across all subscriptions
  const kpis = useMemo(() => {
    const total = subscriptions.length;
    const active = subscriptions.filter((s) => s.status === 'active' && !s.isExpired).length;
    const trial = subscriptions.filter((s) => (s.status === 'trial' || s.paymentStatus === 'trial') && !s.isExpired).length;
    const newCust = subscriptions.filter((s) => s.status === 'new' || s.status === 'pending_payment').length;
    const pendingPayments = subscriptions.filter((s) => s.paymentStatus === 'pending' || s.paymentStatus === 'failed').length;
    const upgradeReqs = subscriptions.filter((s) => Boolean(s.requestedPlanId || s.requestedPlanCode)).length;
    return { total, active, trial, newCust, pendingPayments, upgradeReqs };
  }, [subscriptions]);

  const filteredSubscriptions = useMemo(() => {
    let list = [...subscriptions];
    if (activeSection === 'new_customers') {
      list = list.filter((s) => s.status === 'new' || s.status === 'pending_payment' || s.paymentStatus === 'pending');
    } else if (activeSection === 'trial_customers') {
      list = list.filter((s) => s.status === 'trial' || s.paymentStatus === 'trial');
    } else if (activeSection === 'active_customers') {
      list = list.filter((s) => s.status === 'active' && s.paymentStatus === 'paid');
    }

    if (planFilter !== 'ALL') list = list.filter((s) => s.planCode === planFilter);
    if (statusFilter !== 'ALL') list = list.filter((s) => s.status === statusFilter);
    if (paymentFilter !== 'ALL') list = list.filter((s) => s.paymentStatus === paymentFilter);

    if (search.trim()) {
      const q = search.trim().toLowerCase();
      list = list.filter(
        (s) =>
          (s.shopName || '').toLowerCase().includes(q) ||
          (s.ownerName || '').toLowerCase().includes(q) ||
          (s.phone || '').toLowerCase().includes(q) ||
          (s.email || '').toLowerCase().includes(q) ||
          (s.planCode || '').toLowerCase().includes(q)
      );
    }
    return list;
  }, [subscriptions, activeSection, planFilter, statusFilter, paymentFilter, search]);

  const filteredHistory = useMemo(() => {
    let list = [...history];
    if (historyActionFilter !== 'ALL') list = list.filter((h) => h.action === historyActionFilter);
    if (paymentFilter !== 'ALL') list = list.filter((h) => h.paymentStatus === paymentFilter);
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      list = list.filter(
        (h) =>
          (h.shopName || '').toLowerCase().includes(q) ||
          (h.ownerName || '').toLowerCase().includes(q) ||
          (h.paymentRef || '').toLowerCase().includes(q) ||
          (h.notes || '').toLowerCase().includes(q)
      );
    }
    return list;
  }, [history, historyActionFilter, paymentFilter, search]);

  const filteredDbs = useMemo(() => {
    if (!search.trim()) return tenantDbs;
    const q = search.trim().toLowerCase();
    return tenantDbs.filter(
      (t) =>
        (t.shopName || '').toLowerCase().includes(q) ||
        (t.ownerName || '').toLowerCase().includes(q) ||
        (t.email || '').toLowerCase().includes(q) ||
        (t.databaseName || '').toLowerCase().includes(q) ||
        t.id.toLowerCase().includes(q)
    );
  }, [tenantDbs, search]);

  const openViewModal = async (sub: CustomerSubscription) => {
    setViewCustomer(sub);
    setLoadingView(true);
    try {
      const res = await adminFetchCustomerSubscription(sub.tenantId);
      if (res.subscription) setViewCustomer(res.subscription);
    } catch {
      // Keep initial row data
    } finally {
      setLoadingView(false);
    }
  };

  const openManageModal = (sub: CustomerSubscription, forcedMode?: 'paid' | 'trial' | 'payment') => {
    const inferredMode: 'paid' | 'trial' | 'payment' =
      forcedMode ??
      (sub.paymentStatus === 'trial' || sub.status === 'trial'
        ? 'trial'
        : sub.paymentStatus === 'paid' || sub.paymentStatus === 'waived'
          ? 'paid'
          : 'payment');

    setManageTarget(sub);
    setManageMode(inferredMode);
    const targetPlanCode = sub.requestedPlanCode || sub.planCode || 'STANDARD';
    setMPlanCode(targetPlanCode);
    setMProStores(((sub.requestedProStoreOption ?? sub.proStoreOption) === 5 ? 5 : 3) as 3 | 5);
    const cycle = (sub.requestedBillingCycle || sub.billingCycle || 'monthly') as 'monthly' | 'yearly' | 'custom';
    setMBillingCycle(cycle);

    const startIso = sub.startDate ? toLocalDateInput(sub.startDate) : toLocalDateInput(null, 0);
    const defaultDays = inferredMode === 'trial' ? 14 : cycle === 'yearly' ? 365 : 30;
    const expDate = sub.expiryDate
      ? toLocalDateInput(sub.expiryDate)
      : toLocalDateInput(null, defaultDays);

    setMStartDate(startIso);
    setMExpiryDate(expDate);
    if (forcedMode === 'paid') {
      setMPaymentStatus('paid');
      setMStatus('active');
    } else if (forcedMode === 'trial') {
      setMPaymentStatus('trial');
      setMStatus(sub.expiryDate && sub.isExpired ? 'expired' : 'trial');
    } else {
      // Preserve customer's current billing & expiry status instead of auto-defaulting to Paid
      setMPaymentStatus(sub.paymentStatus || 'pending');
      setMStatus(sub.isExpired ? 'expired' : sub.status || 'pending_payment');
    }

    const planObj = plans.find((p) => p.code === targetPlanCode);
    const suggestedMinor = cycle === 'yearly' ? planObj?.yearlyPriceMinor : planObj?.monthlyPriceMinor;
    setMAmountRupees(
      inferredMode === 'trial'
        ? String(Math.round(((sub.paymentAmountMinor || 0) / 100) * 100) / 100)
        : String(Math.round(((sub.paymentAmountMinor || suggestedMinor || 0) / 100) * 100) / 100)
    );
    setMPaymentRef(sub.paymentRef || '');
    setMNotes('');
  };

  const handleSaveManage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manageTarget) return;
    const targetShop = manageTarget.shopName;
    const targetTenantId = manageTarget.tenantId;
    setSavingManage(true);
    try {
      const res = await adminUpdateCustomerSubscription(targetTenantId, {
        planCode: mPlanCode,
        proStoreOption: mPlanCode === 'PRO' ? mProStores : undefined,
        billingCycle: mBillingCycle,
        startDate: mStartDate ? new Date(`${mStartDate}T00:00:00`).toISOString() : undefined,
        expiryDate: mExpiryDate ? new Date(`${mExpiryDate}T23:59:59.999`).toISOString() : undefined,
        paymentStatus: mPaymentStatus,
        status: mStatus,
        paymentAmountMinor: Math.max(0, Math.round(Number(mAmountRupees || 0) * 100)),
        paymentRef: mPaymentRef.trim() || undefined,
        notes: mNotes.trim() || undefined,
      });
      if (res?.subscription) {
        setSubscriptions((prev) =>
          prev.map((s) => (s.tenantId === targetTenantId ? res.subscription : s))
        );
      }
      setManageTarget(null);
      showToastRef.current(
        mPaymentStatus === 'paid'
          ? `Activated ${targetShop} (${mPlanCode})`
          : `Updated subscription for ${targetShop}`,
        'success'
      );
      void loadData();
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to update subscription', 'error');
    } finally {
      setSavingManage(false);
    }
  };

  const handleSuspendCustomer = async (sub: CustomerSubscription) => {
    try {
      const nextStatus =
        sub.status === 'suspended'
          ? sub.isExpired
            ? 'expired'
            : sub.paymentStatus === 'trial'
              ? 'trial'
              : sub.paymentStatus === 'paid' || sub.paymentStatus === 'waived'
                ? 'active'
                : 'pending_payment'
          : 'suspended';
      await adminUpdateCustomerSubscription(sub.tenantId, {
        status: nextStatus,
        action: nextStatus === 'suspended' ? 'subscription_suspended' : 'subscription_reactivated',
        notes: nextStatus === 'suspended' ? 'Suspended from Developer Portal' : 'Reactivated from Developer Portal',
      });
      showToast(
        nextStatus === 'suspended' ? `Suspended ${sub.shopName}` : `Reactivated ${sub.shopName}`,
        'success'
      );
      await loadData();
    } catch (err: any) {
      showToast(err?.message || 'Failed to update customer status', 'error');
    }
  };

  const openPlanModal = (plan?: SubscriptionPlan) => {
    if (plan) {
      setEditingPlan(plan);
      setPCode(plan.code);
      setPName(plan.name);
      setPDesc(plan.description || '');
      setPMonthlyRupees(String(plan.monthlyPriceMinor / 100));
      setPYearlyRupees(String(plan.yearlyPriceMinor / 100));
      setPDurationDays(String(plan.durationDays || 30));
      setPActive(plan.active !== false);
      setPModules({ ...normalizePlanFeatures(plan.features).modules });
    } else {
      setEditingPlan(null);
      setPCode('');
      setPName('');
      setPDesc('');
      setPMonthlyRupees('999');
      setPYearlyRupees('9999');
      setPDurationDays('30');
      setPActive(true);
      const mods: Record<string, boolean> = {};
      for (const f of featureCatalog) mods[f.key] = false;
      setPModules(mods);
    }
    setPlanModalOpen(true);
  };

  const handleSavePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingPlan(true);
    try {
      const payload = {
        code: pCode.trim().toUpperCase(),
        name: pName.trim(),
        description: pDesc.trim(),
        monthlyPriceMinor: Math.max(0, Math.round(Number(pMonthlyRupees || 0) * 100)),
        yearlyPriceMinor: Math.max(0, Math.round(Number(pYearlyRupees || 0) * 100)),
        durationDays: Math.max(1, Number(pDurationDays || 30)),
        active: pActive,
        features: {
          modules: pModules,
          limits: editingPlan?.features?.limits || {
            maxBranches: pCode.toUpperCase() === 'PREMIUM' ? 999 : pCode.toUpperCase() === 'PRO' ? 3 : 1,
            maxCounters: pCode.toUpperCase() === 'PREMIUM' ? 999 : pCode.toUpperCase() === 'PRO' ? 15 : 3,
            maxManagers: pCode.toUpperCase() === 'PREMIUM' ? 999 : pCode.toUpperCase() === 'PRO' ? 5 : 1,
            maxCashiers: pCode.toUpperCase() === 'PREMIUM' ? 999 : pCode.toUpperCase() === 'PRO' ? 15 : 3,
            maxProducts: pCode.toUpperCase() === 'PREMIUM' ? 999999 : pCode.toUpperCase() === 'PRO' ? 25000 : 3000,
            maxUsers: pCode.toUpperCase() === 'PREMIUM' ? 999 : pCode.toUpperCase() === 'PRO' ? 25 : 5,
          },
        },
      };
      if (editingPlan) {
        await adminUpdatePlan(editingPlan.id, payload);
        showToast(`Updated plan ${payload.name}`, 'success');
      } else {
        await adminCreatePlan(payload);
        showToast(`Created plan ${payload.name}`, 'success');
      }
      setPlanModalOpen(false);
      await loadData();
    } catch (err: any) {
      showToast(err?.message || 'Failed to save plan', 'error');
    } finally {
      setSavingPlan(false);
    }
  };

  const handleProvisionDb = async (tenantId: string, forceRetry = false) => {
    setBusyTenantId(tenantId);
    try {
      const res = await adminProvisionTenantDatabase(tenantId, forceRetry);
      if (res.provisioning?.provisioningStatus === 'active') {
        showToast(`Provisioned Neon database ${res.provisioning.databaseName}`, 'success');
      } else if (res.provisioning?.provisioningStatus === 'shared') {
        showToast('Neon API not configured; tenant set to shared database mode.', 'info');
      } else {
        showToast(res.provisioning?.error || 'Provisioning failed', 'error');
      }
      await loadData();
    } catch (err: any) {
      showToast(err?.message || 'Provisioning failed', 'error');
    } finally {
      setBusyTenantId(null);
    }
  };

  const handleMigrateDb = async (tenantId: string) => {
    setBusyTenantId(tenantId);
    try {
      const res = await adminMigrateTenantDatabase(tenantId);
      showToast(
        res.applied?.length
          ? `Applied ${res.applied.length} migration(s) to ${tenantId}`
          : `Tenant ${tenantId} schema is already up to date`,
        'success'
      );
    } catch (err: any) {
      showToast(err?.message || 'Migration failed', 'error');
    } finally {
      setBusyTenantId(null);
    }
  };

  const handleBackupDb = async (tenantId: string) => {
    setBusyTenantId(tenantId);
    try {
      const res = await adminBackupTenantDatabase(tenantId);
      showToast(`Backup created (${res.backup?.totalRows ?? 0} rows)`, 'success');
      if (dbDetailTenant?.id === tenantId) {
        const b = await adminFetchTenantBackups(tenantId);
        setDbBackups(b.backups || []);
      }
    } catch (err: any) {
      showToast(err?.message || 'Backup failed', 'error');
    } finally {
      setBusyTenantId(null);
    }
  };

  const openDbDetails = async (t: TenantDatabaseRow, tab: 'backups' | 'logs') => {
    setDbDetailTenant(t);
    setDbDetailTab(tab);
    try {
      const [bRes, lRes] = await Promise.all([
        adminFetchTenantBackups(t.id),
        adminFetchTenantProvisioningLogs(t.id),
      ]);
      setDbBackups(bRes.backups || []);
      setDbLogs(lRes.logs || []);
    } catch {}
  };

  const handleDeleteDb = async (t: TenantDatabaseRow) => {
    if (!window.confirm(`Drop isolated database for "${t.shopName}"? This will remove the database connection from Master DB.`)) {
      return;
    }
    setBusyTenantId(t.id);
    try {
      await adminDeleteTenantDatabase(t.id, false);
      showToast(`Offboarded database for ${t.shopName}`, 'success');
      await loadData();
    } catch (err: any) {
      showToast(err?.message || 'Delete failed', 'error');
    } finally {
      setBusyTenantId(null);
    }
  };

  const meta = SECTION_META[activeSection];
  const isCustomerSection =
    activeSection === 'dashboard' ||
    activeSection === 'new_customers' ||
    activeSection === 'trial_customers' ||
    activeSection === 'active_customers';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Compact Hero Header */}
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
          boxShadow: '0 2px 8px rgba(15, 23, 42, 0.04)',
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: '1.2rem', fontWeight: 800, color: '#0f172a' }}>{meta.title}</h2>
          <p style={{ margin: '4px 0 0', fontSize: '0.84rem', color: '#64748b' }}>{meta.subtitle}</p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
          {activeSection === 'plans' && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => openPlanModal()}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
            >
              <Plus size={15} />
              New Plan
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            onClick={loadData}
            disabled={loading}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            <RefreshCw size={15} className={loading ? 'spin' : undefined} />
            Refresh
          </button>
        </div>
      </div>

      {/* Customer Views */}
      {isCustomerSection && (
        <>
          {/* Summary KPI Cards */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
              gap: '0.85rem',
            }}
          >
            {[
              { label: 'Total Customers', value: kpis.total, color: '#0f172a', bg: '#f8fafc' },
              { label: 'Active Subscriptions', value: kpis.active, color: '#047857', bg: '#ecfdf5' },
              { label: 'Trial Customers', value: kpis.trial, color: '#1d4ed8', bg: '#eff6ff' },
              { label: 'New / Pending Setup', value: kpis.newCust, color: '#b45309', bg: '#fffbeb' },
              { label: 'Pending Payments', value: kpis.pendingPayments, color: '#b91c1c', bg: '#fef2f2' },
              { label: 'Pending Upgrades', value: kpis.upgradeReqs, color: '#49364A', bg: '#F3EDF3' },
            ].map((k) => (
              <div
                key={k.label}
                style={{
                  background: '#ffffff',
                  border: '1px solid #e2e8f0',
                  borderRadius: '12px',
                  padding: '0.9rem 1rem',
                }}
              >
                <div style={{ fontSize: '0.75rem', fontWeight: 600, color: '#64748b' }}>{k.label}</div>
                <div style={{ fontSize: '1.45rem', fontWeight: 800, color: k.color, marginTop: '4px' }}>{k.value}</div>
              </div>
            ))}
          </div>

          {/* Search & Filters */}
          <div
            style={{
              background: '#ffffff',
              border: '1px solid #e2e8f0',
              borderRadius: '12px',
              padding: '0.85rem 1rem',
              display: 'flex',
              gap: '0.75rem',
              flexWrap: 'wrap',
              alignItems: 'center',
            }}
          >
            <div style={{ position: 'relative', flex: '1 1 240px', minWidth: '200px' }}>
              <Search size={15} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
              <input
                type="text"
                className="form-input"
                style={{ width: '100%', paddingLeft: '32px' }}
                placeholder="Search business, owner, phone, email, plan..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <select className="form-input" value={planFilter} onChange={(e) => setPlanFilter(e.target.value)} style={{ width: '150px' }}>
              <option value="ALL">All Plans</option>
              <option value="STANDARD">STANDARD</option>
              <option value="PRO">PRO</option>
              <option value="PREMIUM">PREMIUM</option>
            </select>
            <select className="form-input" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} style={{ width: '165px' }}>
              <option value="ALL">All Statuses</option>
              <option value="active">Active</option>
              <option value="trial">Trial</option>
              <option value="pending_payment">Pending Payment</option>
              <option value="suspended">Suspended</option>
              <option value="expired">Expired</option>
            </select>
            <select className="form-input" value={paymentFilter} onChange={(e) => setPaymentFilter(e.target.value)} style={{ width: '165px' }}>
              <option value="ALL">All Payments</option>
              <option value="paid">Paid</option>
              <option value="pending">Pending</option>
              <option value="trial">Trial</option>
              <option value="failed">Failed</option>
              <option value="waived">Waived</option>
            </select>
          </div>

          {/* Customer Table */}
          <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '14px', overflowX: 'auto' }}>
            <table className="data-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Business Name</th>
                  <th>Owner &amp; Contact</th>
                  <th>Selected Plan</th>
                  <th>Payment Status</th>
                  <th>Customer Status</th>
                  <th>Duration / Dates</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredSubscriptions.length === 0 ? (
                  <tr>
                    <td colSpan={7} style={{ textAlign: 'center', padding: '2rem', color: '#64748b' }}>
                      {loading ? 'Loading customer workspaces...' : 'No customers match the current filters.'}
                    </td>
                  </tr>
                ) : (
                  filteredSubscriptions.map((sub) => (
                    <tr key={sub.id}>
                      <td>
                        <div style={{ fontWeight: 700, color: '#0f172a' }}>{sub.shopName || 'Unnamed Business'}</div>
                        <div style={{ fontSize: '0.74rem', color: '#64748b' }}>
                          {sub.businessType || 'retail'} • {sub.tenantId}
                        </div>
                      </td>
                      <td>
                        <div style={{ fontWeight: 600, color: '#1e293b' }}>{sub.ownerName || '—'}</div>
                        <div style={{ fontSize: '0.76rem', color: '#475569' }}>{sub.phone || '—'}</div>
                        <div style={{ fontSize: '0.74rem', color: '#64748b', overflowWrap: 'anywhere' }}>{sub.email || '—'}</div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'flex-start' }}>
                          <span className="badge" style={{ background: '#f1f5f9', color: '#0f172a', fontWeight: 700 }}>
                            {sub.planCode}
                            {sub.planCode === 'PRO' && sub.proStoreOption ? ` (${sub.proStoreOption} Stores)` : ''}
                          </span>
                          {sub.requestedPlanCode && (
                            <span className="badge" style={{ background: '#F3EDF3', color: '#49364A', border: '1px solid #D5C3D6', fontSize: '0.7rem' }}>
                              Upgrade Req: {sub.requestedPlanCode}
                              {sub.requestedProStoreOption ? ` (${sub.requestedProStoreOption})` : ''}
                            </span>
                          )}
                          {(sub.scheduledUpgrades?.length ?? 0) > 0 && sub.scheduledUpgrades!.map((su) => (
                            <div key={su.id} style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
                              <span
                                className="badge"
                                style={{ background: '#F3EDF3', color: '#49364A', border: '1px solid #D5C3D6', fontSize: '0.7rem' }}
                                title={`Activates ${fmtDate(su.scheduledStartDate)} → ${fmtDate(su.scheduledExpiryDate)}`}
                              >
                                Scheduled: {su.planCode} ({fmtDate(su.scheduledStartDate)})
                              </span>
                              <button
                                type="button"
                                className="btn btn-secondary"
                                style={{ padding: '2px 6px', fontSize: '0.68rem', lineHeight: 1.2, borderColor: '#D5C3D6', color: '#49364A', background: '#F3EDF3' }}
                                onClick={() => openScheduledModal(sub)}
                                title="Manage Scheduled Plan"
                              >
                                Manage
                              </button>
                            </div>
                          ))}
                          {(sub.pendingAddonRequests?.length ?? 0) > 0 && (
                            <span className="badge" style={{ background: '#fef3c7', color: '#b45309', border: '1px solid #fde68a', fontSize: '0.7rem' }}>
                              Add-on Req: {sub.pendingAddonRequests!.map((a) => `${a.featureLabel} (${fmtRupees(a.amountMinor)})`).join(', ')}
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <span className="badge" style={statusBadgeStyle(sub.paymentStatus)}>
                          {sub.paymentStatus.toUpperCase()}
                        </span>
                      </td>
                      <td>
                        <span className="badge" style={statusBadgeStyle(sub.status)}>
                          {sub.status.replace(/_/g, ' ').toUpperCase()}
                        </span>
                      </td>
                      <td style={{ fontSize: '0.78rem', color: '#475569' }}>
                        <div>{sub.billingCycle.toUpperCase()}</div>
                        <div>Start: {fmtDate(sub.startDate)}</div>
                        <div>
                          Expiry: {fmtDate(sub.expiryDate)}{' '}
                          {sub.isExpired ? (
                            <span style={{ color: '#b91c1c', fontWeight: 700 }}>(Ended)</span>
                          ) : sub.status === 'trial' && formatTrialCountdown(sub.expiryDate).isWithinTwoDays ? (
                            <span style={{ color: '#d97706', fontWeight: 700 }}>
                              ({formatTrialCountdown(sub.expiryDate).shortLabel} left)
                            </span>
                          ) : (
                            <span>({sub.remainingDays}d left)</span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: '4px 8px', fontSize: '0.75rem' }}
                            onClick={() => openViewModal(sub)}
                            title="View Customer Details"
                          >
                            <Eye size={13} /> View
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary"
                            style={{ padding: '4px 8px', fontSize: '0.75rem' }}
                            onClick={() => openManageModal(sub)}
                            title="Manage Plan / Status"
                          >
                            <Sliders size={13} /> Manage
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: '4px 8px', fontSize: '0.75rem' }}
                            onClick={() => openManageModal(sub, 'trial')}
                            title="Start or Extend Trial"
                          >
                            <Clock size={13} /> Trial
                          </button>
                          {(sub.scheduledUpgrades?.length ?? 0) > 0 && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              style={{ padding: '4px 8px', fontSize: '0.75rem', borderColor: '#D5C3D6', color: '#49364A', background: '#F3EDF3' }}
                              onClick={() => openScheduledModal(sub)}
                              title="Manage Scheduled Plans"
                            >
                              <Calendar size={13} /> Scheduled ({sub.scheduledUpgrades!.length})
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: '4px 8px', fontSize: '0.75rem', color: sub.status === 'suspended' ? '#047857' : '#b91c1c' }}
                            onClick={() => handleSuspendCustomer(sub)}
                            title={sub.status === 'suspended' ? 'Reactivate Customer' : 'Suspend Customer'}
                          >
                            {sub.status === 'suspended' ? <CheckCircle2 size={13} /> : <Ban size={13} />}
                            {sub.status === 'suspended' ? 'Unsuspend' : 'Suspend'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* Plan Management View */}
      {activeSection === 'plans' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: '1rem' }}>
          {plans.map((p) => {
            const feats = normalizePlanFeatures(p.features);
            const enabledCount = Object.values(feats.modules).filter(Boolean).length;
            return (
              <div
                key={p.id}
                style={{
                  background: '#ffffff',
                  border: '1px solid #e2e8f0',
                  borderRadius: '14px',
                  padding: '1.25rem',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  gap: '1rem',
                }}
              >
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 800, fontSize: '1.05rem', color: '#0f172a' }}>
                      <Crown size={17} color="#49364A" />
                      {p.name} ({p.code})
                    </span>
                    <span className="badge" style={statusBadgeStyle(p.active ? 'active' : 'suspended')}>
                      {p.active ? 'ACTIVE' : 'INACTIVE'}
                    </span>
                  </div>
                  <p style={{ fontSize: '0.82rem', color: '#64748b', margin: '0.5rem 0' }}>{p.description}</p>
                  <div style={{ display: 'flex', gap: '1rem', marginTop: '0.75rem', fontSize: '0.85rem' }}>
                    <div>
                      <div style={{ color: '#64748b', fontSize: '0.72rem' }}>Monthly</div>
                      <strong style={{ fontSize: '1.05rem', color: '#0f172a' }}>{fmtRupees(p.monthlyPriceMinor)}</strong>
                    </div>
                    <div>
                      <div style={{ color: '#64748b', fontSize: '0.72rem' }}>Yearly</div>
                      <strong style={{ fontSize: '1.05rem', color: '#0f172a' }}>{fmtRupees(p.yearlyPriceMinor)}</strong>
                    </div>
                    <div>
                      <div style={{ color: '#64748b', fontSize: '0.72rem' }}>Default Duration</div>
                      <strong>{p.durationDays} days</strong>
                    </div>
                  </div>
                  <div style={{ marginTop: '0.75rem', fontSize: '0.78rem', color: '#475569' }}>
                    Unlocked Features: <strong>{enabledCount} / {featureCatalog.length}</strong> • Max Branches: <strong>{feats.limits.maxBranches}</strong> • Max Products: <strong>{feats.limits.maxProducts}</strong>
                  </div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => openPlanModal(p)}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                  >
                    <Edit3 size={14} /> Configure Plan
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Subscription History View */}
      {activeSection === 'history' && (
        <>
          <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px', padding: '0.85rem 1rem', display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
            <input
              type="text"
              className="form-input"
              style={{ flex: '1 1 240px' }}
              placeholder="Search business, owner, payment ref, notes..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select className="form-input" value={historyActionFilter} onChange={(e) => setHistoryActionFilter(e.target.value)} style={{ width: '210px' }}>
              <option value="ALL">All Actions</option>
              <option value="registered_pending_payment">Registered (Pending)</option>
              <option value="trial_started">Trial Started</option>
              <option value="trial_expired">Trial Ended</option>
              <option value="subscription_expired">Subscription Expired</option>
              <option value="payment_verified_activated">Payment Verified &amp; Activated</option>
              <option value="renewal_upgrade_requested">Renewal/Upgrade Requested</option>
              <option value="addon_purchase_requested">Add-on Requested</option>
              <option value="addon_purchase_approved">Add-on Approved</option>
              <option value="addon_purchase_rejected">Add-on Rejected</option>
              <option value="subscription_suspended">Suspended</option>
              <option value="module_overrides_updated">Module Overrides Updated</option>
            </select>
            <select className="form-input" value={paymentFilter} onChange={(e) => setPaymentFilter(e.target.value)} style={{ width: '160px' }}>
              <option value="ALL">All Payments</option>
              <option value="paid">Paid</option>
              <option value="pending">Pending</option>
              <option value="trial">Trial</option>
              <option value="failed">Failed</option>
            </select>
          </div>
          <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '14px', overflowX: 'auto' }}>
            <table className="data-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Business</th>
                  <th>Action</th>
                  <th>Plan Transition</th>
                  <th>Amount &amp; Payment</th>
                  <th>Ref / Notes</th>
                  <th>Performed By</th>
                </tr>
              </thead>
              <tbody>
                {filteredHistory.length === 0 ? (
                  <tr>
                    <td colSpan={7} style={{ textAlign: 'center', padding: '2rem', color: '#64748b' }}>
                      No subscription audit events recorded yet.
                    </td>
                  </tr>
                ) : (
                  filteredHistory.map((h) => (
                    <tr key={h.id}>
                      <td style={{ fontSize: '0.78rem', whiteSpace: 'nowrap' }}>{fmtDate(h.createdAt)}</td>
                      <td>
                        <div style={{ fontWeight: 600 }}>{h.shopName || h.tenantId}</div>
                        <div style={{ fontSize: '0.74rem', color: '#64748b' }}>{h.ownerName || '—'}</div>
                      </td>
                      <td><span className="badge" style={{ background: '#f1f5f9', color: '#0f172a' }}>{h.action}</span></td>
                      <td style={{ fontSize: '0.8rem' }}>
                        {h.metadata?.featureLabel
                          ? `Add-on: ${h.metadata.featureLabel}`
                          : `${h.previousPlanCode || '—'} → `}
                        {!h.metadata?.featureLabel && <strong>{h.newPlanCode || '—'}</strong>}
                      </td>
                      <td>
                        <div>{fmtRupees(h.amountMinor)}</div>
                        <span className="badge" style={statusBadgeStyle(h.paymentStatus)}>{h.paymentStatus}</span>
                      </td>
                      <td style={{ fontSize: '0.78rem', maxWidth: '240px', overflowWrap: 'anywhere' }}>
                        {h.paymentRef && <div>Ref: <code>{h.paymentRef}</code></div>}
                        {h.notes && <div style={{ color: '#64748b' }}>{h.notes}</div>}
                      </td>
                      <td style={{ fontSize: '0.78rem' }}>{h.performedByName || 'System'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* Tenant Databases (Neon Control Plane) */}
      {activeSection === 'databases' && (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.85rem' }}>
            <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px', padding: '0.9rem 1rem' }}>
              <div style={{ fontSize: '0.75rem', color: '#64748b', fontWeight: 600 }}>Neon API Status</div>
              <div style={{ fontSize: '1.05rem', fontWeight: 800, color: neonConfigured ? '#047857' : '#b45309', marginTop: '4px' }}>
                {neonConfigured ? `Configured (${provisionMode} mode)` : 'Shared Fallback Mode (No API Key)'}
              </div>
            </div>
            <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px', padding: '0.9rem 1rem' }}>
              <div style={{ fontSize: '0.75rem', color: '#64748b', fontWeight: 600 }}>Active Cached Pools</div>
              <div style={{ fontSize: '1.25rem', fontWeight: 800, color: '#0f172a', marginTop: '4px' }}>
                {activePools.activeCount} / {activePools.maxActive}
              </div>
            </div>
            <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px', padding: '0.9rem 1rem' }}>
              <div style={{ fontSize: '0.75rem', color: '#64748b', fontWeight: 600 }}>Isolated Neon DBs</div>
              <div style={{ fontSize: '1.25rem', fontWeight: 800, color: '#047857', marginTop: '4px' }}>
                {tenantDbs.filter((t) => t.provisioningStatus === 'active').length} / {tenantDbs.length}
              </div>
            </div>
          </div>

          <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px', padding: '0.85rem 1rem', display: 'flex', gap: '0.75rem' }}>
            <input
              type="text"
              className="form-input"
              style={{ width: '100%' }}
              placeholder="Search tenant ID, business name, database name..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '14px', overflowX: 'auto' }}>
            <table className="data-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Business / Tenant</th>
                  <th>Plan &amp; Billing</th>
                  <th>Provisioning Status</th>
                  <th>Database Name &amp; Host</th>
                  <th>Pool State</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredDbs.map((t) => {
                  const pool = activePools.pools.find((p) => p.tenantId === t.id);
                  const isBusy = busyTenantId === t.id;
                  return (
                    <tr key={t.id}>
                      <td>
                        <div style={{ fontWeight: 700, color: '#0f172a' }}>{t.shopName}</div>
                        <div style={{ fontSize: '0.74rem', color: '#64748b' }}>{t.id} • {t.ownerName || t.email || '—'}</div>
                      </td>
                      <td>
                        <span className="badge" style={{ background: '#f1f5f9', color: '#0f172a' }}>{t.subscriptionPlan}</span>
                        <div style={{ fontSize: '0.74rem', color: '#64748b', marginTop: '3px' }}>
                          {t.subscriptionStatus} / {t.paymentStatus}
                        </div>
                      </td>
                      <td>
                        <span className="badge" style={statusBadgeStyle(t.provisioningStatus)}>
                          {String(t.provisioningStatus || 'shared').toUpperCase()}
                        </span>
                        {t.provisioningError && (
                          <div style={{ fontSize: '0.72rem', color: '#b91c1c', marginTop: '4px', maxWidth: '220px', overflowWrap: 'anywhere' }}>
                            {t.provisioningError}
                          </div>
                        )}
                      </td>
                      <td style={{ fontSize: '0.78rem' }}>
                        <div><Database size={12} style={{ verticalAlign: '-1px', marginRight: '4px' }} />{t.databaseName || 'Shared Master DB'}</div>
                        {t.databaseHost && <div style={{ color: '#64748b', overflowWrap: 'anywhere' }}>{t.databaseHost}</div>}
                      </td>
                      <td style={{ fontSize: '0.78rem' }}>
                        {pool ? (
                          <span className="badge" style={{ background: '#ecfdf5', color: '#047857' }}>
                            ACTIVE ({Math.round(pool.idleMs / 1000)}s idle)
                          </span>
                        ) : (
                          <span style={{ color: '#94a3b8' }}>Idle / Unloaded</span>
                        )}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="btn btn-primary"
                            style={{ padding: '4px 8px', fontSize: '0.74rem' }}
                            disabled={isBusy}
                            onClick={() => handleProvisionDb(t.id, t.provisioningStatus === 'failed')}
                          >
                            <Server size={13} /> {t.provisioningStatus === 'failed' ? 'Retry' : 'Provision'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: '4px 8px', fontSize: '0.74rem' }}
                            disabled={isBusy}
                            onClick={() => handleMigrateDb(t.id)}
                          >
                            <Play size={13} /> Migrate
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: '4px 8px', fontSize: '0.74rem' }}
                            disabled={isBusy}
                            onClick={() => handleBackupDb(t.id)}
                          >
                            <HardDriveDownload size={13} /> Backup
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: '4px 8px', fontSize: '0.74rem' }}
                            onClick={() => openDbDetails(t, 'backups')}
                          >
                            Logs / Backups
                          </button>
                          {t.databaseName && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              style={{ padding: '4px 8px', fontSize: '0.74rem', color: '#b91c1c' }}
                              disabled={isBusy}
                              onClick={() => handleDeleteDb(t)}
                            >
                              <Trash2 size={13} /> Drop DB
                            </button>
                          )}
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

      {/* VIEW CUSTOMER MODAL (Fixed Header + Scrollable Body + Fixed Footer) */}
      {viewCustomer && (
        <div className="modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.55)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
          <div className="modal-card" style={{ background: '#ffffff', borderRadius: '16px', width: '100%', maxWidth: '780px', maxHeight: '88vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: '0 24px 48px rgba(15, 23, 42, 0.22)' }}>
            <div style={{ padding: '1rem 1.35rem', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 800, color: '#0f172a' }}>{viewCustomer.shopName}</h3>
                <div style={{ fontSize: '0.78rem', color: '#64748b' }}>Tenant ID: {viewCustomer.tenantId}</div>
              </div>
              <button type="button" className="btn btn-secondary" onClick={() => setViewCustomer(null)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <div style={{ padding: '1.25rem 1.35rem', overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.85rem' }}>
                <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.85rem', overflowWrap: 'anywhere' }}>
                  <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Owner &amp; Contact</div>
                  <div style={{ fontWeight: 700, marginTop: '4px' }}>{viewCustomer.ownerName || '—'}</div>
                  <div style={{ fontSize: '0.82rem', color: '#475569' }}>{viewCustomer.email || '—'}</div>
                  <div style={{ fontSize: '0.82rem', color: '#475569' }}>{viewCustomer.phone || '—'}</div>
                </div>
                <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.85rem' }}>
                  <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Subscription Period</div>
                  <div style={{ fontWeight: 700, marginTop: '4px' }}>{viewCustomer.planName} ({viewCustomer.billingCycle})</div>
                  <div style={{ fontSize: '0.82rem', color: '#475569' }}>Start: {fmtDate(viewCustomer.startDate)}</div>
                  <div style={{ fontSize: '0.82rem', color: '#475569' }}>Expiry: {fmtDate(viewCustomer.expiryDate)} ({viewCustomer.remainingDays}d left)</div>
                </div>
                <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.85rem' }}>
                  <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Business Metrics</div>
                  <div style={{ fontSize: '0.82rem', marginTop: '4px' }}>Type: <strong>{viewCustomer.businessType || 'retail'}</strong></div>
                  <div style={{ fontSize: '0.82rem' }}>GSTIN: <strong>{viewCustomer.gstin || 'Unregistered'}</strong></div>
                  <div style={{ fontSize: '0.82rem' }}>Branches: <strong>{viewCustomer.branchCount ?? 1}</strong> • Users: <strong>{viewCustomer.userCount ?? 1}</strong></div>
                </div>
              </div>

              <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.85rem' }}>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#0f172a', marginBottom: '0.5rem' }}>
                  Effective Feature Access ({Object.values(viewCustomer.effectiveFeatures || {}).filter(Boolean).length} / {featureCatalog.length} unlocked)
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {featureCatalog.map((f) => {
                    const unlocked = Boolean(viewCustomer.effectiveFeatures?.[f.key]);
                    return (
                      <span
                        key={f.key}
                        style={{
                          fontSize: '0.74rem',
                          padding: '3px 9px',
                          borderRadius: '999px',
                          fontWeight: 600,
                          background: unlocked ? '#ecfdf5' : '#f8fafc',
                          color: unlocked ? '#047857' : '#94a3b8',
                          border: `1px solid ${unlocked ? '#a7f3d0' : '#e2e8f0'}`,
                        }}
                      >
                        {unlocked ? '✓' : '✕'} {f.label}
                      </span>
                    );
                  })}
                </div>
              </div>

              <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.85rem' }}>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#0f172a', marginBottom: '0.5rem' }}>
                  Subscription History {loadingView && '(Loading...)'}
                </div>
                {(viewCustomer.history || []).length === 0 ? (
                  <div style={{ fontSize: '0.8rem', color: '#64748b' }}>No history entries available.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {(viewCustomer.history || []).map((h) => (
                      <div key={h.id} style={{ fontSize: '0.78rem', display: 'flex', justifyContent: 'space-between', borderBottom: '1px dashed #e2e8f0', paddingBottom: '4px' }}>
                        <span><strong>{h.action}</strong> ({h.newPlanCode || '—'}) — {h.notes || h.paymentStatus}</span>
                        <span style={{ color: '#64748b' }}>{fmtDate(h.createdAt)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <div style={{ padding: '0.85rem 1.35rem', borderTop: '1px solid #e2e8f0', display: 'flex', justifyContent: 'flex-end', gap: '0.6rem', flexShrink: 0, background: '#f8fafc' }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  const target = viewCustomer;
                  setViewCustomer(null);
                  openManageModal(target);
                }}
              >
                Manage / Activate
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setViewCustomer(null)}>Close</button>
            </div>
          </div>
        </div>
      )}

      {/* MANAGE SUBSCRIPTION / TRIAL / PAYMENT MODAL */}
      {manageTarget && (
        <div className="modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.55)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
          <form
            onSubmit={handleSaveManage}
            className="modal-card"
            style={{ background: '#ffffff', borderRadius: '16px', width: '100%', maxWidth: '660px', maxHeight: '90vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: '0 24px 48px rgba(15, 23, 42, 0.22)' }}
          >
            <div style={{ padding: '1rem 1.35rem', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 800, color: '#0f172a' }}>Manage Subscription: {manageTarget.shopName}</h3>
                <div style={{ fontSize: '0.78rem', color: '#64748b' }}>Current: {manageTarget.planCode} • {manageTarget.status} ({manageTarget.paymentStatus})</div>
              </div>
              <button type="button" className="btn btn-secondary" onClick={() => setManageTarget(null)} aria-label="Close"><X size={16} /></button>
            </div>

            <div style={{ padding: '1.25rem 1.35rem', overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                {[
                  { id: 'paid', label: 'Paid Plan & Activation' },
                  { id: 'trial', label: 'Trial Subscription' },
                  { id: 'payment', label: 'Payment Status' },
                ].map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    className={`btn ${manageMode === tab.id ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => {
                      const mode = tab.id as 'paid' | 'trial' | 'payment';
                      setManageMode(mode);
                      if (mode === 'paid') { setMPaymentStatus('paid'); setMStatus('active'); }
                      else if (mode === 'trial') { setMPaymentStatus('trial'); setMStatus('trial'); }
                    }}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.85rem' }}>
                <div>
                  <label className="field-label">Plan</label>
                  <select className="form-input" style={{ width: '100%' }} value={mPlanCode} onChange={(e) => setMPlanCode(e.target.value)}>
                    <option value="STANDARD">STANDARD</option>
                    <option value="PRO">PRO</option>
                    <option value="PREMIUM">PREMIUM</option>
                  </select>
                </div>
                {mPlanCode === 'PRO' && (
                  <div>
                    <label className="field-label">Pro Store Tier</label>
                    <select className="form-input" style={{ width: '100%' }} value={mProStores} onChange={(e) => setMProStores(Number(e.target.value) === 5 ? 5 : 3)}>
                      <option value={3}>3 Stores</option>
                      <option value={5}>5 Stores</option>
                    </select>
                  </div>
                )}
                <div>
                  <label className="field-label">Billing Duration</label>
                  <select className="form-input" style={{ width: '100%' }} value={mBillingCycle} onChange={(e) => setMBillingCycle(e.target.value as any)}>
                    <option value="monthly">Monthly</option>
                    <option value="yearly">Yearly</option>
                    <option value="custom">Custom</option>
                  </select>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem' }}>
                <div>
                  <label className="field-label">Start Date</label>
                  <input type="date" className="form-input" style={{ width: '100%' }} value={mStartDate} onChange={(e) => setMStartDate(e.target.value)} />
                </div>
                <div>
                  <label className="field-label">Expiry Date</label>
                  <input type="date" className="form-input" style={{ width: '100%' }} value={mExpiryDate} onChange={(e) => setMExpiryDate(e.target.value)} />
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '6px' }}>
                    {[
                      { label: 'Today', days: 0 },
                      { label: '+1 Day', days: 1 },
                      { label: '+2 Days', days: 2 },
                      { label: '+14 Days', days: 14 },
                    ].map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        className="btn btn-secondary"
                        style={{ padding: '2px 8px', fontSize: '0.72rem' }}
                        onClick={() => {
                          setMExpiryDate(toLocalDateInput(null, preset.days));
                          if (mStatus === 'expired') {
                            setMStatus(mPaymentStatus === 'trial' ? 'trial' : 'active');
                          }
                        }}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.85rem' }}>
                <div>
                  <label className="field-label">Payment Status</label>
                  <select className="form-input" style={{ width: '100%' }} value={mPaymentStatus} onChange={(e) => setMPaymentStatus(e.target.value)}>
                    <option value="paid">Paid</option>
                    <option value="pending">Pending</option>
                    <option value="trial">Trial</option>
                    <option value="failed">Failed</option>
                    <option value="waived">Waived</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">Customer Status</label>
                  <select className="form-input" style={{ width: '100%' }} value={mStatus} onChange={(e) => setMStatus(e.target.value)}>
                    <option value="active">Active</option>
                    <option value="trial">Trial</option>
                    <option value="pending_payment">Pending Payment</option>
                    <option value="suspended">Suspended</option>
                    <option value="expired">Expired</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">Payment Amount (₹)</label>
                  <input type="number" min="0" step="0.01" className="form-input" style={{ width: '100%' }} value={mAmountRupees} onChange={(e) => setMAmountRupees(e.target.value)} />
                </div>
              </div>

              <div>
                <label className="field-label">Payment Ref / TXN ID</label>
                <input type="text" className="form-input" style={{ width: '100%' }} placeholder="UPI / Razorpay / NEFT Reference" value={mPaymentRef} onChange={(e) => setMPaymentRef(e.target.value)} />
              </div>

              <div>
                <label className="field-label">Notes</label>
                <textarea className="form-input" rows={2} style={{ width: '100%' }} value={mNotes} onChange={(e) => setMNotes(e.target.value)} placeholder="Internal verification notes..." />
              </div>

              {(manageTarget.scheduledUpgrades?.length ?? 0) > 0 && (
                <div
                  style={{
                    border: '1px solid #D5C3D6',
                    background: '#F3EDF3',
                    borderRadius: '10px',
                    padding: '0.75rem 0.9rem',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.55rem',
                  }}
                >
                  <div style={{ fontSize: '0.78rem', fontWeight: 800, color: '#49364A' }}>
                    Scheduled Upgrades ({manageTarget.scheduledUpgrades!.length})
                  </div>
                  {manageTarget.scheduledUpgrades!.map((su) => (
                    <div
                      key={su.id}
                      style={{
                        background: '#ffffff',
                        border: '1px solid #D5C3D6',
                        borderRadius: '8px',
                        padding: '0.55rem 0.7rem',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: '0.5rem',
                        fontSize: '0.76rem',
                      }}
                    >
                      <div>
                        <div style={{ fontWeight: 800, color: '#0f172a' }}>
                          {su.planName || su.planCode} ({su.billingCycle.toUpperCase()}) • {fmtRupees(su.amountMinor)}
                        </div>
                        <div style={{ color: '#475569' }}>
                          {fmtDate(su.scheduledStartDate)} → {fmtDate(su.scheduledExpiryDate)}
                          {su.paymentRef ? ` • Ref: ${su.paymentRef}` : ''}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: '0.4rem' }}>
                        <button
                          type="button"
                          className="btn btn-primary"
                          style={{ padding: '4px 9px', fontSize: '0.72rem' }}
                          disabled={savingManage}
                          onClick={async () => {
                            setSavingManage(true);
                            try {
                              const res = await adminManageScheduledUpgrade(manageTarget.tenantId, su.id, { action: 'activate_now' });
                              setManageTarget(res.subscription);
                              setSubscriptions((prev) => prev.map((s) => (s.tenantId === manageTarget.tenantId ? res.subscription : s)));
                              showToast(`Activated scheduled ${su.planCode} upgrade immediately.`, 'success');
                            } catch (err: any) {
                              showToast(err?.message || 'Failed to activate scheduled upgrade', 'error');
                            } finally {
                              setSavingManage(false);
                            }
                          }}
                        >
                          Activate Now
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{ padding: '4px 9px', fontSize: '0.72rem', color: '#b91c1c' }}
                          disabled={savingManage}
                          onClick={async () => {
                            setSavingManage(true);
                            try {
                              const res = await adminManageScheduledUpgrade(manageTarget.tenantId, su.id, { action: 'cancel' });
                              setManageTarget(res.subscription);
                              setSubscriptions((prev) => prev.map((s) => (s.tenantId === manageTarget.tenantId ? res.subscription : s)));
                              showToast(`Cancelled scheduled ${su.planCode} upgrade.`, 'info');
                            } catch (err: any) {
                              showToast(err?.message || 'Failed to cancel scheduled upgrade', 'error');
                            } finally {
                              setSavingManage(false);
                            }
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div
                style={{
                  background: mPaymentStatus === 'paid' ? '#ecfdf5' : '#fffbeb',
                  border: `1px solid ${mPaymentStatus === 'paid' ? '#a7f3d0' : '#fde68a'}`,
                  color: mPaymentStatus === 'paid' ? '#065f46' : '#92400e',
                  borderRadius: '10px',
                  padding: '0.75rem 0.9rem',
                  fontSize: '0.8rem',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                }}
              >
                <AlertTriangle size={16} />
                <span>
                  {mPaymentStatus === 'paid'
                    ? 'Saving with Payment Status = Paid activates the subscription, unlocks all plan features, and automatically provisions a Neon DB if configured.'
                    : 'Non-paid status saves the plan assignment without unlocking paid subscription features.'}
                </span>
              </div>
            </div>

            <div style={{ padding: '0.85rem 1.35rem', borderTop: '1px solid #e2e8f0', display: 'flex', justifyContent: 'flex-end', gap: '0.6rem', flexShrink: 0, background: '#f8fafc' }}>
              <button type="button" className="btn btn-secondary" onClick={() => setManageTarget(null)}>Cancel</button>
              <button type="submit" className="btn btn-primary" disabled={savingManage}>
                {savingManage ? 'Saving...' : 'Save Subscription'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* MANAGE SCHEDULED PLANS MODAL */}
      {scheduledModalCustomer && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.55)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
            padding: '1rem',
          }}
        >
          <div
            style={{
              background: '#fff',
              borderRadius: '14px',
              width: '100%',
              maxWidth: '640px',
              maxHeight: '90vh',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              boxShadow: '0 20px 45px rgba(15, 23, 42, 0.25)',
            }}
          >
            <div style={{ padding: '1rem 1.35rem', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700, color: '#0f172a' }}>
                  Manage Scheduled Plans · {scheduledModalCustomer.shopName || scheduledModalCustomer.tenantId}
                </h3>
                <div style={{ fontSize: '0.78rem', color: '#64748b', marginTop: '2px' }}>
                  Current Plan: <strong>{scheduledModalCustomer.planCode}</strong> · Expiry: <strong>{fmtDate(scheduledModalCustomer.expiryDate)}</strong>
                </div>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ padding: '4px 8px' }}
                onClick={() => setScheduledModalCustomer(null)}
              >
                <X size={16} />
              </button>
            </div>

            <div style={{ padding: '1.15rem 1.35rem', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              {schedError && (
                <div style={{ padding: '0.65rem 0.85rem', borderRadius: '8px', background: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c', fontSize: '0.82rem' }}>
                  {schedError}
                </div>
              )}

              {(scheduledModalCustomer.scheduledUpgrades?.length ?? 0) === 0 ? (
                <div style={{ textAlign: 'center', color: '#64748b', padding: '1.5rem 0' }}>
                  No scheduled plans found for this customer.
                </div>
              ) : (
                scheduledModalCustomer.scheduledUpgrades!.map((su) => {
                  const edit = schedEdits[su.id] || {
                    start: toLocalDateInput(su.scheduledStartDate),
                    expiry: toLocalDateInput(su.scheduledExpiryDate),
                  };
                  const busy = savingSchedId === su.id;
                  return (
                    <div
                      key={su.id}
                      style={{
                        border: '1px solid #D5C3D6',
                        borderRadius: '10px',
                        padding: '0.95rem 1rem',
                        background: '#f8fafc',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '0.75rem',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                          <span className="badge" style={{ background: '#F3EDF3', color: '#49364A', border: '1px solid #D5C3D6' }}>
                            {su.planCode}
                          </span>
                          <span style={{ fontSize: '0.82rem', fontWeight: 600, color: '#0f172a', textTransform: 'uppercase' }}>
                            {su.billingCycle}
                          </span>
                          <span style={{ fontSize: '0.82rem', color: '#475569' }}>
                            · ₹{Math.round((su.amountMinor || 0) / 100).toLocaleString('en-IN')}
                          </span>
                        </div>
                        {su.paymentRef && (
                          <span style={{ fontSize: '0.74rem', color: '#64748b', fontFamily: 'monospace' }}>
                            Ref: {su.paymentRef}
                          </span>
                        )}
                      </div>

                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                        <div>
                          <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 600, color: '#475569', marginBottom: '4px' }}>
                            Scheduled Start Date
                          </label>
                          <input
                            type="date"
                            className="input"
                            value={edit.start}
                            disabled={busy}
                            onChange={(e) =>
                              setSchedEdits((prev) => ({
                                ...prev,
                                [su.id]: { ...edit, start: e.target.value },
                              }))
                            }
                          />
                        </div>
                        <div>
                          <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 600, color: '#475569', marginBottom: '4px' }}>
                            Scheduled Expiry Date
                          </label>
                          <input
                            type="date"
                            className="input"
                            value={edit.expiry}
                            disabled={busy}
                            onChange={(e) =>
                              setSchedEdits((prev) => ({
                                ...prev,
                                [su.id]: { ...edit, expiry: e.target.value },
                              }))
                            }
                          />
                        </div>
                      </div>

                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{ padding: '5px 10px', fontSize: '0.78rem' }}
                          disabled={busy || !edit.start || !edit.expiry}
                          onClick={() => handleScheduledAction(scheduledModalCustomer, su.id, 'reschedule')}
                        >
                          {busy ? 'Saving...' : 'Save Dates'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary"
                          style={{ padding: '5px 10px', fontSize: '0.78rem' }}
                          disabled={busy}
                          onClick={() => handleScheduledAction(scheduledModalCustomer, su.id, 'activate_now')}
                        >
                          Activate Now
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{ padding: '5px 10px', fontSize: '0.78rem', color: '#b91c1c', borderColor: '#fecaca', background: '#fef2f2' }}
                          disabled={busy}
                          onClick={() => handleScheduledAction(scheduledModalCustomer, su.id, 'cancel')}
                        >
                          Cancel Plan
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div style={{ padding: '0.85rem 1.35rem', borderTop: '1px solid #e2e8f0', display: 'flex', justifyContent: 'flex-end', background: '#f8fafc' }}>
              <button type="button" className="btn btn-secondary" onClick={() => setScheduledModalCustomer(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CONFIGURE PLAN MODAL */}
      {planModalOpen && (
        <div className="modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.55)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
          <form
            onSubmit={handleSavePlan}
            className="modal-card"
            style={{ background: '#ffffff', borderRadius: '16px', width: '100%', maxWidth: '680px', maxHeight: '90vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: '0 24px 48px rgba(15, 23, 42, 0.22)' }}
          >
            <div style={{ padding: '1rem 1.35rem', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0 }}>
              <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 800, color: '#0f172a' }}>
                {editingPlan ? `Configure Plan: ${editingPlan.name}` : 'Create Subscription Plan'}
              </h3>
              <button type="button" className="btn btn-secondary" onClick={() => setPlanModalOpen(false)}><X size={16} /></button>
            </div>
            <div style={{ padding: '1.25rem 1.35rem', overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem' }}>
                <div>
                  <label className="field-label">Plan Code</label>
                  <input type="text" className="form-input" style={{ width: '100%' }} value={pCode} onChange={(e) => setPCode(e.target.value.toUpperCase())} disabled={Boolean(editingPlan)} required />
                </div>
                <div>
                  <label className="field-label">Plan Name</label>
                  <input type="text" className="form-input" style={{ width: '100%' }} value={pName} onChange={(e) => setPName(e.target.value)} required />
                </div>
              </div>
              <div>
                <label className="field-label">Description</label>
                <input type="text" className="form-input" style={{ width: '100%' }} value={pDesc} onChange={(e) => setPDesc(e.target.value)} />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '0.85rem' }}>
                <div>
                  <label className="field-label">Monthly Price (₹)</label>
                  <input type="number" className="form-input" style={{ width: '100%' }} value={pMonthlyRupees} onChange={(e) => setPMonthlyRupees(e.target.value)} />
                </div>
                <div>
                  <label className="field-label">Yearly Price (₹)</label>
                  <input type="number" className="form-input" style={{ width: '100%' }} value={pYearlyRupees} onChange={(e) => setPYearlyRupees(e.target.value)} />
                </div>
                <div>
                  <label className="field-label">Default Days</label>
                  <input type="number" className="form-input" style={{ width: '100%' }} value={pDurationDays} onChange={(e) => setPDurationDays(e.target.value)} />
                </div>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.85rem', fontWeight: 600 }}>
                <input type="checkbox" checked={pActive} onChange={(e) => setPActive(e.target.checked)} />
                Plan is active and selectable
              </label>
              <div>
                <div style={{ fontSize: '0.82rem', fontWeight: 700, marginBottom: '0.5rem' }}>Included Plan Features</div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: '0.5rem' }}>
                  {featureCatalog.map((f) => (
                    <label key={f.key} style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 8px', border: '1px solid #e2e8f0', borderRadius: '8px', fontSize: '0.78rem' }}>
                      <input
                        type="checkbox"
                        checked={Boolean(pModules[f.key])}
                        onChange={(e) => setPModules((prev) => ({ ...prev, [f.key]: e.target.checked }))}
                      />
                      <span>{f.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>
            <div style={{ padding: '0.85rem 1.35rem', borderTop: '1px solid #e2e8f0', display: 'flex', justifyContent: 'flex-end', gap: '0.6rem', flexShrink: 0, background: '#f8fafc' }}>
              <button type="button" className="btn btn-secondary" onClick={() => setPlanModalOpen(false)}>Cancel</button>
              <button type="submit" className="btn btn-primary" disabled={savingPlan}>{savingPlan ? 'Saving...' : 'Save Plan'}</button>
            </div>
          </form>
        </div>
      )}

      {/* TENANT DB LOGS / BACKUPS MODAL */}
      {dbDetailTenant && (
        <div className="modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.55)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
          <div className="modal-card" style={{ background: '#ffffff', borderRadius: '16px', width: '100%', maxWidth: '680px', maxHeight: '88vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: '0 24px 48px rgba(15, 23, 42, 0.22)' }}>
            <div style={{ padding: '1rem 1.35rem', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800 }}>Tenant Database Details: {dbDetailTenant.shopName}</h3>
                <div style={{ fontSize: '0.76rem', color: '#64748b' }}>{dbDetailTenant.databaseName || 'Shared Master DB'}</div>
              </div>
              <button type="button" className="btn btn-secondary" onClick={() => setDbDetailTenant(null)}><X size={16} /></button>
            </div>
            <div style={{ padding: '1rem 1.35rem', overflowY: 'auto', flex: 1 }}>
              <div style={{ display: 'flex', gap: '8px', marginBottom: '1rem' }}>
                <button type="button" className={`btn ${dbDetailTab === 'backups' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setDbDetailTab('backups')}>
                  Backups ({dbBackups.length})
                </button>
                <button type="button" className={`btn ${dbDetailTab === 'logs' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setDbDetailTab('logs')}>
                  Provisioning Logs ({dbLogs.length})
                </button>
              </div>
              {dbDetailTab === 'backups' ? (
                dbBackups.length === 0 ? (
                  <p style={{ color: '#64748b', fontSize: '0.85rem' }}>No backups taken yet.</p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {dbBackups.map((b) => (
                      <div key={b.id} style={{ border: '1px solid #e2e8f0', borderRadius: '8px', padding: '0.7rem', fontSize: '0.8rem' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <strong>{b.id}</strong>
                          <span className="badge" style={statusBadgeStyle(b.status)}>{b.status}</span>
                        </div>
                        <div style={{ color: '#64748b', marginTop: '4px' }}>
                          Tables: {b.tableCount} • Rows: {b.totalRows} • {fmtDate(b.createdAt)}
                        </div>
                      </div>
                    ))}
                  </div>
                )
              ) : dbLogs.length === 0 ? (
                <p style={{ color: '#64748b', fontSize: '0.85rem' }}>No provisioning logs recorded yet.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {dbLogs.map((l) => (
                    <div key={l.id} style={{ border: '1px solid #e2e8f0', borderRadius: '8px', padding: '0.7rem', fontSize: '0.8rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <strong>Step: {l.step || l.status}</strong>
                        <span className="badge" style={statusBadgeStyle(l.status)}>{l.status}</span>
                      </div>
                      {l.errorMessage && <div style={{ color: '#b91c1c', marginTop: '4px' }}>{l.errorMessage}</div>}
                      <div style={{ color: '#64748b', marginTop: '4px' }}>{fmtDate(l.createdAt)}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div style={{ padding: '0.85rem 1.35rem', borderTop: '1px solid #e2e8f0', display: 'flex', justifyContent: 'flex-end', flexShrink: 0, background: '#f8fafc' }}>
              <button type="button" className="btn btn-secondary" onClick={() => setDbDetailTenant(null)}>Close</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
