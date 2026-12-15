// shared/plans.ts
// SaaS Subscription Plans, Feature Entitlements, Limits & Evaluation Helpers

export type SubscriptionPlanCode = 'STANDARD' | 'PRO' | 'PREMIUM';
export type SubscriptionStatus =
  | 'new'
  | 'pending_payment'
  | 'payment_verified'
  | 'provisioning'
  | 'active'
  | 'trial'
  | 'expired'
  | 'suspended'
  | 'cancelled'
  | 'provisioning_failed';

export type PaymentStatus = 'paid' | 'pending' | 'failed' | 'trial' | 'waived';
export type BillingCycle = 'monthly' | 'yearly' | 'custom';

export interface PlanFeatureDef {
  key: string;
  label: string;
  description: string;
  category: 'Core' | 'Inventory' | 'Finance & Tax' | 'Growth & Analytics' | 'Administration';
  moduleKey?: string;
}

export const CAPACITY_FEATURE_KEYS = [
  'multi_branch',
  'store_manager',
  'unlimited_products',
  'whatsapp_share',
  'sms_alerts',
] as const;

export const PLAN_FEATURES: PlanFeatureDef[] = [
  // CORE (8)
  { key: 'dashboard', label: 'Executive Dashboard', description: 'Live sales KPIs, daily charts & overview', category: 'Core', moduleKey: 'dashboard' },
  { key: 'pos', label: 'POS Counter & Retail Billing', description: 'High-speed retail checkout, barcode billing & thermal receipts', category: 'Core', moduleKey: 'pos' },
  { key: 'items', label: 'Products & Categories', description: 'Item master, HSN, pricing & categories', category: 'Core', moduleKey: 'items' },
  { key: 'phone_scanner', label: 'Phone as Scanner', description: 'Use mobile camera to stream barcodes directly to POS', category: 'Core' },
  { key: 'camera_scanner', label: 'POS Camera Scanner', description: 'Built-in webcam/device camera barcode scanner at POS', category: 'Core' },
  { key: 'customer_screen', label: 'Customer Screen', description: 'Dual-display customer facing live cart & UPI QR screen', category: 'Core' },
  { key: 'wholesale', label: 'Wholesale Billing', description: 'A4 B2B tax invoices, credit terms & wholesale parties', category: 'Core', moduleKey: 'wholesale' },
  { key: 'customers', label: 'Customer Management', description: 'Customer profiles, credit limits & history', category: 'Core', moduleKey: 'customers' },

  // INVENTORY (5)
  { key: 'barcode', label: 'Barcode Management', description: 'Internal EAN generation & thermal barcode label printing', category: 'Inventory', moduleKey: 'items' },
  { key: 'photo_to_excel', label: 'Photo to Excel (Invoice OCR)', description: 'Google Vision AI purchase bill & supplier invoice OCR', category: 'Inventory' },
  { key: 'inventory', label: 'Inventory Hub & Stock Adjustments', description: 'Real-time stock balances, adjustments & replenishment', category: 'Inventory', moduleKey: 'inventory' },
  { key: 'stock_transfer', label: 'Stock Transfer', description: 'Transfer requests, dispatch & receiving across branches', category: 'Inventory', moduleKey: 'inventory.transfers' },
  { key: 'stock_reports', label: 'Stock Report & Movement Insights', description: 'Stock movement ledger, valuation & dead-stock alerts', category: 'Inventory', moduleKey: 'inventory.reports' },

  // FINANCE & TAX (5)
  { key: 'purchases', label: 'Purchase Management', description: 'Supplier bills, stock inward & purchase ITC tracking', category: 'Finance & Tax', moduleKey: 'accounts.purchases' },
  { key: 'suppliers', label: 'Supplier Management', description: 'Vendor directory, GSTINs & supplier ledgers', category: 'Finance & Tax', moduleKey: 'suppliers' },
  { key: 'accounts', label: 'Accounts & Finance', description: 'Invoices, payments, cash drawer & returns', category: 'Finance & Tax', moduleKey: 'accounts' },
  { key: 'expenses', label: 'Expense Management', description: 'Operational expenses, categories & store petty cash', category: 'Finance & Tax', moduleKey: 'accounts.expenses' },
  { key: 'gst_filing', label: 'GST Filing & Compliance', description: 'GSTR-1, GSTR-3B, ITC Register & 2B Reconciliation', category: 'Finance & Tax', moduleKey: 'gst' },

  // GROWTH & ANALYTICS (4)
  { key: 'promotions', label: 'Discounts & Offers', description: 'Automated campaign rules, coupons & promo reporting', category: 'Growth & Analytics', moduleKey: 'promotions' },
  { key: 'loyalty', label: 'Customer Loyalty Management', description: 'Points accumulation, tier perks & loyalty redemptions', category: 'Growth & Analytics', moduleKey: 'customers' },
  { key: 'advanced_reports', label: 'Advanced Reports', description: 'Deep-dive day closing, CA export & profitability reports', category: 'Growth & Analytics', moduleKey: 'accounts.return_reports' },
  { key: 'sales_analysis', label: 'Sales Analysis & Analytics', description: 'Margin analytics, hourly traffic & category breakdown', category: 'Growth & Analytics', moduleKey: 'sales-analysis' },

  // ADMINISTRATION (1)
  { key: 'user_management', label: 'User & Branch Management', description: 'Manage staff credentials, counters & role permissions', category: 'Administration', moduleKey: 'user-management' },
];

export const DEFAULT_FEATURE_ADDON_PRICES_MINOR: Record<string, number> = {
  dashboard: 9900,
  pos: 19900,
  items: 14900,
  phone_scanner: 14900,
  camera_scanner: 14900,
  customer_screen: 19900,
  wholesale: 49900,
  customers: 19900,
  barcode: 19900,
  photo_to_excel: 39900,
  inventory: 24900,
  stock_transfer: 29900,
  stock_reports: 19900,
  purchases: 24900,
  suppliers: 14900,
  accounts: 29900,
  expenses: 14900,
  gst_filing: 49900,
  promotions: 19900,
  loyalty: 24900,
  advanced_reports: 29900,
  sales_analysis: 29900,
  user_management: 24900,
};

export interface PlanLimits {
  maxBranches: number;
  maxCounters: number;
  maxManagers: number;
  maxCashiers: number;
  maxProducts: number;
  maxUsers: number;
}

export interface PlanFeaturesPayload {
  modules: Record<string, boolean>;
  limits: PlanLimits;
  addonPrices?: Record<string, number>;
}

export interface SubscriptionPlan {
  id: string;
  code: string;
  name: string;
  description: string;
  monthlyPriceMinor: number;
  yearlyPriceMinor: number;
  durationDays: number;
  features: PlanFeaturesPayload;
  active: boolean;
  sortOrder: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface SubscriptionHistoryEntry {
  id: string;
  subscriptionId: string;
  tenantId: string;
  customerUserId?: string | null;
  action: string;
  previousPlanId?: string | null;
  newPlanId?: string | null;
  previousPlanCode?: string | null;
  newPlanCode?: string | null;
  previousStatus?: string | null;
  newStatus?: string | null;
  billingCycle?: string | null;
  amountMinor: number;
  paymentStatus: string;
  paymentRef?: string | null;
  startDate?: string | null;
  expiryDate?: string | null;
  performedBy?: string | null;
  performedByName?: string | null;
  notes?: string | null;
  metadata?: Record<string, any>;
  createdAt: string;
  shopName?: string | null;
  ownerName?: string | null;
}

export interface PendingAddonRequest {
  id: string;
  featureKey: string;
  featureLabel: string;
  amountMinor: number;
  billingCycle: string;
  paymentRef?: string | null;
  notes?: string | null;
  createdAt: string;
}

export interface FeatureAddonRequest {
  id: string;
  tenantId: string;
  subscriptionId?: string | null;
  featureKey: string;
  featureLabel: string;
  billingCycle: 'monthly' | 'yearly' | 'custom';
  amountMinor: number;
  status: string;
  paymentStatus: string;
  paymentRef?: string | null;
  paymentOrderId?: string | null;
  razorpayOrderId?: string | null;
  razorpayPaymentId?: string | null;
  startDate?: string | null;
  expiryDate?: string | null;
  notes?: string | null;
  performedBy?: string | null;
  performedByName?: string | null;
  metadata?: Record<string, any>;
  createdAt: string;
  updatedAt?: string;
}

export interface ScheduledSubscription {
  id: string;
  tenantId: string;
  subscriptionId?: string | null;
  planId: string;
  planCode: string;
  planName: string;
  proStoreOption?: number | null;
  billingCycle: BillingCycle;
  durationDays: number;
  amountMinor: number;
  paymentStatus: string;
  paymentRef?: string | null;
  orderId?: string | null;
  purchaseDate: string;
  scheduledStartDate: string;
  scheduledExpiryDate: string;
  status: 'scheduled' | 'active' | 'cancelled';
  activatedAt?: string | null;
  createdAt: string;
}

export interface CustomerSubscription {
  id: string;
  tenantId: string;
  customerUserId?: string | null;
  planId: string;
  planCode: string;
  planName: string;
  proStoreOption?: number | null;
  requestedPlanId?: string | null;
  requestedPlanCode?: string | null;
  requestedProStoreOption?: number | null;
  requestedBillingCycle?: string | null;
  billingCycle: BillingCycle;
  startDate: string;
  expiryDate: string;
  status: SubscriptionStatus;
  paymentStatus: PaymentStatus;
  paymentAmountMinor?: number;
  paymentRef?: string | null;
  moduleOverrides?: Record<string, boolean>;
  limitOverrides?: Partial<PlanLimits>;
  addonPriceOverrides?: Record<string, number>;
  effectiveFeatures: Record<string, boolean>;
  effectiveLimits: PlanLimits;
  addonPrices?: Record<string, number>;
  pendingAddonRequests?: PendingAddonRequest[];
  addonRequests?: FeatureAddonRequest[];
  scheduledUpgrades?: ScheduledSubscription[];
  isExpired: boolean;
  isAccessGranted: boolean;
  remainingDays: number;
  activatedBy?: string | null;
  activatedByName?: string | null;
  activatedAt?: string | null;
  notes?: string | null;
  createdAt?: string;
  updatedAt?: string;
  // Joined tenant fields for Developer Portal
  shopName?: string;
  ownerName?: string;
  email?: string;
  phone?: string;
  businessType?: string;
  gstin?: string | null;
  stateCode?: string;
  databaseName?: string | null;
  databaseHost?: string | null;
  provisioningStatus?: string | null;
  provisioningError?: string | null;
  provisionedAt?: string | null;
  branchCount?: number;
  userCount?: number;
  history?: SubscriptionHistoryEntry[];
}

export const DEFAULT_PLAN_DEFINITIONS: Array<{
  id: string;
  code: SubscriptionPlanCode;
  name: string;
  description: string;
  monthlyPriceMinor: number;
  yearlyPriceMinor: number;
  durationDays: number;
  sortOrder: number;
  features: PlanFeaturesPayload;
}> = [
  {
    id: 'plan_standard',
    code: 'STANDARD',
    name: 'Standard Plan',
    description: 'Single store billing, GST invoices, inventory & up to 3,000 products',
    monthlyPriceMinor: 99900,
    yearlyPriceMinor: 999900,
    durationDays: 30,
    sortOrder: 1,
    features: {
      modules: {
        dashboard: true,
        pos: true,
        items: true,
        phone_scanner: false,
        camera_scanner: false,
        customer_screen: false,
        wholesale: false,
        customers: true,
        barcode: true,
        photo_to_excel: false,
        inventory: true,
        stock_transfer: false,
        stock_reports: false,
        purchases: true,
        suppliers: true,
        accounts: true,
        expenses: false,
        gst_filing: false,
        promotions: false,
        loyalty: false,
        advanced_reports: false,
        sales_analysis: false,
        user_management: true,
        whatsapp_share: true,
        sms_alerts: false,
        multi_branch: false,
        store_manager: false,
        unlimited_products: false,
      },
      limits: {
        maxBranches: 1,
        maxCounters: 3,
        maxManagers: 1,
        maxCashiers: 3,
        maxProducts: 3000,
        maxUsers: 5,
      },
      addonPrices: { ...DEFAULT_FEATURE_ADDON_PRICES_MINOR },
    },
  },
  {
    id: 'plan_pro',
    code: 'PRO',
    name: 'Pro Plan',
    description: 'Multi-store retail (3 or 5 branches), stock transfers, wholesale & Vision OCR',
    monthlyPriceMinor: 249900,
    yearlyPriceMinor: 2499900,
    durationDays: 30,
    sortOrder: 2,
    features: {
      modules: {
        dashboard: true,
        pos: true,
        items: true,
        phone_scanner: true,
        camera_scanner: true,
        customer_screen: true,
        wholesale: true,
        customers: true,
        barcode: true,
        photo_to_excel: true,
        inventory: true,
        stock_transfer: true,
        stock_reports: true,
        purchases: true,
        suppliers: true,
        accounts: true,
        expenses: true,
        gst_filing: true,
        promotions: true,
        loyalty: true,
        advanced_reports: true,
        sales_analysis: true,
        user_management: true,
        whatsapp_share: true,
        sms_alerts: true,
        multi_branch: true,
        store_manager: true,
        unlimited_products: false,
      },
      limits: {
        maxBranches: 3,
        maxCounters: 15,
        maxManagers: 5,
        maxCashiers: 15,
        maxProducts: 25000,
        maxUsers: 25,
      },
      addonPrices: { ...DEFAULT_FEATURE_ADDON_PRICES_MINOR },
    },
  },
  {
    id: 'plan_premium',
    code: 'PREMIUM',
    name: 'Premium Enterprise',
    description: 'Unlimited branches, counters, products, AI Vision OCR & dedicated Neon DB',
    monthlyPriceMinor: 499900,
    yearlyPriceMinor: 4999900,
    durationDays: 30,
    sortOrder: 3,
    features: {
      modules: {
        dashboard: true,
        pos: true,
        items: true,
        phone_scanner: true,
        camera_scanner: true,
        customer_screen: true,
        wholesale: true,
        customers: true,
        barcode: true,
        photo_to_excel: true,
        inventory: true,
        stock_transfer: true,
        stock_reports: true,
        purchases: true,
        suppliers: true,
        accounts: true,
        expenses: true,
        gst_filing: true,
        promotions: true,
        loyalty: true,
        advanced_reports: true,
        sales_analysis: true,
        user_management: true,
        whatsapp_share: true,
        sms_alerts: true,
        multi_branch: true,
        store_manager: true,
        unlimited_products: true,
      },
      limits: {
        maxBranches: 999,
        maxCounters: 999,
        maxManagers: 999,
        maxCashiers: 999,
        maxProducts: 999999,
        maxUsers: 999,
      },
      addonPrices: {},
    },
  },
];

const LEGACY_FEATURE_ALIASES: Record<string, string[]> = {
  photo_to_excel: ['invoice_converter'],
  gst_filing: ['gst'],
  sales_analysis: ['sales-analysis'],
  multi_branch: ['branches'],
  whatsapp_share: ['sms_whatsapp'],
  sms_alerts: ['sms_whatsapp'],
  stock_transfer: ['inventory.transfers'],
  purchases: ['accounts.purchases'],
  user_management: ['user-management'],
};

export function normalizePlanFeatures(raw: any, planCodeHint?: string | null): PlanFeaturesPayload {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { obj = {}; }
  }
  obj = obj && typeof obj === 'object' ? obj : {};
  // Support both { modules, limits } and flat { pos: true, ... } shapes
  const rawModules = obj.modules && typeof obj.modules === 'object' ? obj.modules : obj;
  const rawLimits = obj.limits && typeof obj.limits === 'object' ? obj.limits : {};
  const rawAddonPrices = obj.addonPrices && typeof obj.addonPrices === 'object' ? obj.addonPrices : {};
  const isHigherTierFallback = Boolean(rawModules.photo_to_excel || rawModules.multi_branch || Number(rawLimits.maxProducts ?? 0) >= 25000);
  const stdModules = DEFAULT_PLAN_DEFINITIONS[0].features.modules;

  const modules: Record<string, boolean> = {};
  for (const f of PLAN_FEATURES) {
    if (typeof rawModules[f.key] === 'boolean') {
      modules[f.key] = rawModules[f.key];
    } else {
      const aliases = LEGACY_FEATURE_ALIASES[f.key] || [];
      const aliasHit = aliases.find((a) => typeof rawModules[a] === 'boolean');
      if (aliasHit) {
        modules[f.key] = Boolean(rawModules[aliasHit]);
      } else {
        modules[f.key] = isHigherTierFallback ? true : Boolean(stdModules[f.key]);
      }
    }
  }
  for (const ck of CAPACITY_FEATURE_KEYS) {
    if (typeof rawModules[ck] === 'boolean') {
      modules[ck] = rawModules[ck];
    } else {
      modules[ck] = ck === 'unlimited_products'
        ? Number(rawLimits.maxProducts ?? 0) >= 999999
        : isHigherTierFallback
          ? true
          : Boolean(stdModules[ck]);
    }
  }
  const limits: PlanLimits = {
    maxBranches: Number(rawLimits.maxBranches ?? 1),
    maxCounters: Number(rawLimits.maxCounters ?? 3),
    maxManagers: Number(rawLimits.maxManagers ?? 1),
    maxCashiers: Number(rawLimits.maxCashiers ?? 3),
    maxProducts: Number(rawLimits.maxProducts ?? 3000),
    maxUsers: Number(rawLimits.maxUsers ?? 5),
  };

  const upperCode = String(planCodeHint || '').toUpperCase();
  const isPremium = upperCode === 'PREMIUM';
  const addonPrices: Record<string, number> = {};
  if (!isPremium) {
    for (const f of PLAN_FEATURES) {
      const rawVal = rawAddonPrices[f.key];
      if (typeof rawVal === 'number' && Number.isFinite(rawVal) && rawVal >= 0) {
        addonPrices[f.key] = Math.round(rawVal);
      } else {
        addonPrices[f.key] = DEFAULT_FEATURE_ADDON_PRICES_MINOR[f.key] ?? 19900;
      }
    }
  }
  return { modules, limits, addonPrices };
}

export function getRemainingDays(expiryDateIso: string | null | undefined, nowMs = Date.now()): number {
  if (!expiryDateIso) return 0;
  const exp = new Date(expiryDateIso).getTime();
  if (Number.isNaN(exp)) return 0;
  return Math.max(0, Math.ceil((exp - nowMs) / (24 * 60 * 60 * 1000)));
}

export interface TrialCountdownInfo {
  totalMs: number;
  isExpired: boolean;
  isWithinTwoDays: boolean;
  days: number;
  hours: number;
  minutes: number;
  shortLabel: string;
  headlineText: string;
}

export function formatTrialCountdown(
  expiryDateIso: string | null | undefined,
  nowMs = Date.now()
): TrialCountdownInfo {
  if (!expiryDateIso) {
    return {
      totalMs: 0,
      isExpired: true,
      isWithinTwoDays: false,
      days: 0,
      hours: 0,
      minutes: 0,
      shortLabel: 'Ended',
      headlineText: 'Trial Ended',
    };
  }
  const expMs = new Date(expiryDateIso).getTime();
  if (Number.isNaN(expMs) || expMs <= nowMs) {
    return {
      totalMs: 0,
      isExpired: true,
      isWithinTwoDays: false,
      days: 0,
      hours: 0,
      minutes: 0,
      shortLabel: 'Ended',
      headlineText: 'Trial Ended',
    };
  }

  const totalMs = expMs - nowMs;
  const twoDaysMs = 48 * 60 * 60 * 1000;
  const isWithinTwoDays = totalMs > 0 && totalMs <= twoDaysMs;

  const days = Math.floor(totalMs / (24 * 60 * 60 * 1000));
  const remAfterDaysMs = totalMs % (24 * 60 * 60 * 1000);
  const hours = Math.floor(remAfterDaysMs / (60 * 60 * 1000));
  const totalHours = Math.floor(totalMs / (60 * 60 * 1000));
  const remMins = Math.floor((totalMs % (60 * 60 * 1000)) / (60 * 1000));
  const ceilMins = Math.max(1, Math.ceil(totalMs / (60 * 1000)));

  let shortLabel = '';
  if (days >= 2) {
    shortLabel = hours > 0 ? `${days} days, ${hours} hour${hours === 1 ? '' : 's'}` : `${days} days`;
  } else if (days === 1) {
    shortLabel = hours > 0 ? `1 day, ${hours} hour${hours === 1 ? '' : 's'}` : '1 day';
  } else if (totalHours >= 1) {
    shortLabel =
      remMins > 0 && totalHours < 6
        ? `${totalHours} hour${totalHours === 1 ? '' : 's'}, ${remMins} min${remMins === 1 ? '' : 's'}`
        : `${totalHours} hour${totalHours === 1 ? '' : 's'}`;
  } else {
    shortLabel = `${ceilMins} minute${ceilMins === 1 ? '' : 's'}`;
  }

  return {
    totalMs,
    isExpired: false,
    isWithinTwoDays,
    days,
    hours: totalHours,
    minutes: remMins,
    shortLabel,
    headlineText: `Trial ends in ${shortLabel}`,
  };
}

export function computeEffectiveSubscriptionState(params: {
  status: string;
  paymentStatus: string;
  expiryDate?: string | null;
  planFeatures: PlanFeaturesPayload;
  proStoreOption?: number | null;
  planCode?: string | null;
  moduleOverrides?: Record<string, boolean> | null;
  limitOverrides?: Partial<PlanLimits> | null;
  nowMs?: number;
}): {
  isExpired: boolean;
  isAccessGranted: boolean;
  remainingDays: number;
  effectiveStatus: string;
  effectiveFeatures: Record<string, boolean>;
  effectiveLimits: PlanLimits;
} {
  const nowMs = params.nowMs ?? Date.now();
  const expMs = params.expiryDate ? new Date(params.expiryDate).getTime() : 0;
  const isExpired = !expMs || Number.isNaN(expMs) || expMs < nowMs;
  const remainingDays = getRemainingDays(params.expiryDate, nowMs);

  const rawStatus = params.status || 'pending_payment';
  const effectiveStatus =
    isExpired && (rawStatus === 'trial' || rawStatus === 'active' || rawStatus === 'payment_verified' || rawStatus === 'provisioning')
      ? 'expired'
      : rawStatus;

  const statusOk =
    effectiveStatus === 'active' ||
    effectiveStatus === 'trial' ||
    effectiveStatus === 'payment_verified' ||
    effectiveStatus === 'provisioning';
  const paymentOk =
    params.paymentStatus === 'paid' ||
    params.paymentStatus === 'trial' ||
    params.paymentStatus === 'waived';

  // Paid active or active trial (not expired) grants full plan features; pending_payment/suspended/expired locks paid features
  const isAccessGranted = statusOk && paymentOk && !isExpired;

  const baseModules = { ...params.planFeatures.modules };
  if (params.moduleOverrides && typeof params.moduleOverrides === 'object') {
    for (const [k, v] of Object.entries(params.moduleOverrides)) {
      if (typeof v === 'boolean') baseModules[k] = v;
    }
  }

  const effectiveFeatures: Record<string, boolean> = {};
  for (const f of PLAN_FEATURES) {
    effectiveFeatures[f.key] = isAccessGranted ? Boolean(baseModules[f.key]) : false;
  }
  for (const ck of CAPACITY_FEATURE_KEYS) {
    effectiveFeatures[ck] = isAccessGranted ? Boolean(baseModules[ck]) : false;
  }

  const limits: PlanLimits = { ...params.planFeatures.limits };
  if (String(params.planCode || '').toUpperCase() === 'PRO' && (params.proStoreOption === 3 || params.proStoreOption === 5)) {
    limits.maxBranches = params.proStoreOption;
  }
  if (params.limitOverrides && typeof params.limitOverrides === 'object') {
    for (const key of Object.keys(limits) as Array<keyof PlanLimits>) {
      const val = params.limitOverrides[key];
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        limits[key] = val;
      }
    }
  }

  return {
    isExpired,
    isAccessGranted,
    remainingDays,
    effectiveStatus,
    effectiveFeatures,
    effectiveLimits: limits,
  };
}
