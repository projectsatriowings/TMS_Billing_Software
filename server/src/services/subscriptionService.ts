import { env } from '../env.ts';
import { j, type DB, type Queryable } from '../db/index.ts';
import { DEVELOPER_PLATFORM_TENANT_ID, syncUserToDirectory } from '../db/tenantManager.ts';
import { hashPassword, newId } from '../security.ts';
import { bad, forbidden, notFound } from '../http.ts';
import {
  computeEffectiveSubscriptionState,
  DEFAULT_PLAN_DEFINITIONS,
  normalizePlanFeatures,
  PLAN_FEATURES,
  type BillingCycle,
  type CustomerSubscription,
  type FeatureAddonRequest,
  type PaymentStatus,
  type PendingAddonRequest,
  type PlanLimits,
  type ScheduledSubscription,
  type SubscriptionHistoryEntry,
  type SubscriptionPlan,
  type SubscriptionStatus,
} from '../../../shared/plans.ts';
import { isNeonProvisioningConfigured } from './neonService.ts';
import { provisionTenantDatabase } from './tenantProvisioningService.ts';

const subCache = new Map<string, { sub: CustomerSubscription; ts: number }>();
const SUB_CACHE_TTL_MS = 15_000;

export function invalidateSubscriptionCache(tenantId: string) {
  subCache.delete(tenantId);
}

function formatPlanRow(r: any): SubscriptionPlan {
  const code = String(r.code || '').toUpperCase();
  return {
    id: r.id,
    code,
    name: r.name,
    description: r.description ?? '',
    monthlyPriceMinor: Number(r.monthlyPriceMinor ?? r.monthly_price_minor ?? 0),
    yearlyPriceMinor: Number(r.yearlyPriceMinor ?? r.yearly_price_minor ?? 0),
    durationDays: Number(r.durationDays ?? r.duration_days ?? 30),
    features: normalizePlanFeatures(r.features, code),
    active: r.active !== false,
    sortOrder: Number(r.sortOrder ?? r.sort_order ?? 0),
    createdAt: r.createdAt ?? r.created_at,
    updatedAt: r.updatedAt ?? r.updated_at,
  };
}

function parseJsonObj(val: any): Record<string, any> {
  if (!val) return {};
  if (typeof val === 'string') {
    try { return JSON.parse(val); } catch { return {}; }
  }
  return typeof val === 'object' ? val : {};
}

function formatHistoryRow(r: any): SubscriptionHistoryEntry {
  return {
    id: r.id,
    subscriptionId: r.subscriptionId ?? r.subscription_id,
    tenantId: r.tenantId ?? r.tenant_id,
    customerUserId: r.customerUserId ?? r.customer_user_id ?? null,
    action: r.action,
    previousPlanId: r.previousPlanId ?? r.previous_plan_id ?? null,
    newPlanId: r.newPlanId ?? r.new_plan_id ?? null,
    previousPlanCode: r.previousPlanCode ?? r.previous_plan_code ?? null,
    newPlanCode: r.newPlanCode ?? r.new_plan_code ?? null,
    previousStatus: r.previousStatus ?? r.previous_status ?? null,
    newStatus: r.newStatus ?? r.new_status ?? null,
    billingCycle: r.billingCycle ?? r.billing_cycle ?? null,
    amountMinor: Number(r.amountMinor ?? r.amount_minor ?? 0),
    paymentStatus: r.paymentStatus ?? r.payment_status ?? 'paid',
    paymentRef: r.paymentRef ?? r.payment_ref ?? null,
    startDate: r.startDate ?? r.start_date ?? null,
    expiryDate: r.expiryDate ?? r.expiry_date ?? null,
    performedBy: r.performedBy ?? r.performed_by ?? null,
    performedByName: r.performedByName ?? r.performed_by_name ?? null,
    notes: r.notes ?? null,
    metadata: parseJsonObj(r.metadata),
    createdAt: r.createdAt ?? r.created_at,
    shopName: r.shopName ?? r.shop_name ?? null,
    ownerName: r.ownerName ?? r.owner_name ?? null,
  };
}

function formatPendingAddonRow(r: any): PendingAddonRequest {
  const meta = parseJsonObj(r.metadata);
  const featureKey = String(r.featureKey ?? r.feature_key ?? meta.featureKey ?? '');
  const def = PLAN_FEATURES.find((f) => f.key === featureKey);
  return {
    id: r.id,
    featureKey,
    featureLabel: String(r.featureLabel ?? r.feature_label ?? meta.featureLabel ?? def?.label ?? featureKey),
    amountMinor: Number(r.amountMinor ?? r.amount_minor ?? 0),
    billingCycle: String(r.billingCycle ?? r.billing_cycle ?? meta.billingCycle ?? 'monthly'),
    paymentRef: r.paymentRef ?? r.payment_ref ?? null,
    notes: r.notes ?? null,
    createdAt: r.createdAt ?? r.created_at,
  };
}

function formatAddonRequestRow(r: any): FeatureAddonRequest {
  const featureKey = String(r.featureKey ?? r.feature_key ?? '');
  const def = PLAN_FEATURES.find((f) => f.key === featureKey);
  const rawCycle = String(r.billingCycle ?? r.billing_cycle ?? 'monthly').toLowerCase();
  const billingCycle: 'monthly' | 'yearly' | 'custom' =
    rawCycle === 'yearly' ? 'yearly' : rawCycle === 'custom' ? 'custom' : 'monthly';
  return {
    id: r.id,
    tenantId: r.tenantId ?? r.tenant_id,
    subscriptionId: r.subscriptionId ?? r.subscription_id ?? null,
    featureKey,
    featureLabel: String(r.featureLabel ?? r.feature_label ?? def?.label ?? featureKey),
    billingCycle,
    amountMinor: Number(r.amountMinor ?? r.amount_minor ?? 0),
    status: String(r.status || 'pending'),
    paymentStatus: String(r.paymentStatus ?? r.payment_status ?? 'pending'),
    paymentRef: r.paymentRef ?? r.payment_ref ?? null,
    paymentOrderId: r.paymentOrderId ?? r.payment_order_id ?? null,
    razorpayOrderId: r.razorpayOrderId ?? r.razorpay_order_id ?? null,
    razorpayPaymentId: r.razorpayPaymentId ?? r.razorpay_payment_id ?? null,
    startDate: r.startDate ?? r.start_date ?? null,
    expiryDate: r.expiryDate ?? r.expiry_date ?? null,
    notes: r.notes ?? null,
    performedBy: r.performedBy ?? r.performed_by ?? null,
    performedByName: r.performedByName ?? r.performed_by_name ?? null,
    metadata: parseJsonObj(r.metadata),
    createdAt: r.createdAt ?? r.created_at,
    updatedAt: r.updatedAt ?? r.updated_at,
  };
}

function formatScheduledSubscriptionRow(r: any): ScheduledSubscription {
  return {
    id: r.id,
    tenantId: r.tenantId ?? r.tenant_id,
    subscriptionId: r.subscriptionId ?? r.subscription_id ?? null,
    planId: r.planId ?? r.plan_id,
    planCode: String(r.planCode ?? r.plan_code ?? 'STANDARD').toUpperCase(),
    planName: String(r.planName ?? r.plan_name ?? r.planCode ?? r.plan_code ?? 'STANDARD'),
    proStoreOption:
      r.proStoreOption !== undefined && r.proStoreOption !== null
        ? Number(r.proStoreOption)
        : r.pro_store_option !== undefined && r.pro_store_option !== null
          ? Number(r.pro_store_option)
          : null,
    billingCycle: (r.billingCycle ?? r.billing_cycle ?? 'monthly') as BillingCycle,
    durationDays: Number(r.durationDays ?? r.duration_days ?? 30),
    amountMinor: Number(r.amountMinor ?? r.amount_minor ?? 0),
    paymentStatus: String(r.paymentStatus ?? r.payment_status ?? 'paid'),
    paymentRef: r.paymentRef ?? r.payment_ref ?? null,
    orderId: r.orderId ?? r.order_id ?? null,
    purchaseDate: r.purchaseDate ?? r.purchase_date ?? r.createdAt ?? r.created_at,
    scheduledStartDate: r.scheduledStartDate ?? r.scheduled_start_date,
    scheduledExpiryDate: r.scheduledExpiryDate ?? r.scheduled_expiry_date,
    status: (r.status || 'scheduled') as 'scheduled' | 'active' | 'cancelled',
    activatedAt: r.activatedAt ?? r.activated_at ?? null,
    createdAt: r.createdAt ?? r.created_at,
  };
}

export function buildSubscriptionView(
  r: any,
  history?: SubscriptionHistoryEntry[],
  pendingAddonRequests?: PendingAddonRequest[],
  addonRequests?: FeatureAddonRequest[],
  nowMs = Date.now(),
  scheduledUpgrades?: ScheduledSubscription[]
): CustomerSubscription {
  const planCode = String(r.planCode ?? r.plan_code ?? r.subscriptionPlan ?? r.subscription_plan ?? 'STANDARD').toUpperCase();
  const planFeatures = normalizePlanFeatures(r.planFeatures ?? r.plan_features ?? r.features, planCode);
  const moduleOverrides = parseJsonObj(r.moduleOverrides ?? r.module_overrides);
  const limitOverrides = parseJsonObj(r.limitOverrides ?? r.limit_overrides) as Partial<PlanLimits>;
  const rawPriceOv = parseJsonObj(r.addonPriceOverrides ?? r.addon_price_overrides);
  const addonPriceOverrides: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawPriceOv)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      addonPriceOverrides[k] = Math.round(v);
    }
  }
  const proStoreOption = r.proStoreOption ?? r.pro_store_option ?? null;
  const startDate = r.startDate ?? r.start_date ?? new Date().toISOString();
  const expiryDate = r.expiryDate ?? r.expiry_date ?? new Date(Date.now() + 30 * 86400_000).toISOString();
  const status = (r.status || 'active') as SubscriptionStatus;
  const paymentStatus = (r.paymentStatus ?? r.payment_status ?? 'paid') as PaymentStatus;

  const computed = computeEffectiveSubscriptionState({
    status,
    paymentStatus,
    expiryDate,
    planFeatures,
    proStoreOption: proStoreOption ? Number(proStoreOption) : null,
    planCode,
    moduleOverrides,
    limitOverrides,
    nowMs,
  });

  // Group approved rows in subscription_addon_requests by featureKey:
  // grant effectiveFeatures[featureKey] = true ONLY if at least one approved row has !expiryDate || expiryDate > now
  const allAddons = addonRequests ?? [];
  const approvedByFeature = new Map<string, FeatureAddonRequest[]>();
  for (const req of allAddons) {
    if (req.status === 'approved' && req.featureKey) {
      const list = approvedByFeature.get(req.featureKey) || [];
      list.push(req);
      approvedByFeature.set(req.featureKey, list);
    }
  }
  for (const [featureKey, rows] of approvedByFeature.entries()) {
    const hasActiveGrant = rows.some((row) => {
      if (!row.expiryDate) return true;
      const exp = new Date(row.expiryDate).getTime();
      return !Number.isNaN(exp) && exp > nowMs;
    });
    if (computed.isAccessGranted && hasActiveGrant) {
      computed.effectiveFeatures[featureKey] = true;
    }
  }

  // Merge pending rows from subscription_addon_requests and legacy history pending rows
  const pendingFromTable: PendingAddonRequest[] = allAddons
    .filter((a) => a.status === 'pending')
    .map((a) => ({
      id: a.id,
      featureKey: a.featureKey,
      featureLabel: a.featureLabel,
      amountMinor: a.amountMinor,
      billingCycle: a.billingCycle,
      paymentRef: a.paymentRef ?? null,
      notes: a.notes ?? null,
      createdAt: a.createdAt,
    }));
  const seenPendingIds = new Set(pendingFromTable.map((p) => p.id));
  const mergedPending = [...pendingFromTable];
  for (const p of pendingAddonRequests ?? []) {
    if (!seenPendingIds.has(p.id)) {
      mergedPending.push(p);
    }
  }

  const effectiveAddonPrices: Record<string, number> =
    planCode === 'PREMIUM'
      ? {}
      : { ...(planFeatures.addonPrices || {}), ...addonPriceOverrides };

  return {
    id: r.id,
    tenantId: r.tenantId ?? r.tenant_id,
    customerUserId: r.customerUserId ?? r.customer_user_id ?? null,
    planId: r.planId ?? r.plan_id,
    planCode,
    planName: r.planName ?? r.plan_name ?? planCode,
    proStoreOption: proStoreOption ? Number(proStoreOption) : null,
    requestedPlanId: r.requestedPlanId ?? r.requested_plan_id ?? null,
    requestedPlanCode: r.requestedPlanCode ?? r.requested_plan_code ?? null,
    requestedProStoreOption: r.requestedProStoreOption ?? r.requested_pro_store_option ?? null,
    requestedBillingCycle: r.requestedBillingCycle ?? r.requested_billing_cycle ?? null,
    billingCycle: (r.billingCycle ?? r.billing_cycle ?? 'monthly') as BillingCycle,
    startDate,
    expiryDate,
    status,
    paymentStatus,
    paymentAmountMinor: Number(r.paymentAmountMinor ?? r.payment_amount_minor ?? 0),
    paymentRef: r.paymentRef ?? r.payment_ref ?? null,
    moduleOverrides,
    limitOverrides,
    addonPriceOverrides,
    effectiveFeatures: computed.effectiveFeatures,
    effectiveLimits: computed.effectiveLimits,
    addonPrices: effectiveAddonPrices,
    pendingAddonRequests: mergedPending,
    addonRequests: allAddons,
    scheduledUpgrades: scheduledUpgrades ?? [],
    isExpired: computed.isExpired,
    isAccessGranted: computed.isAccessGranted,
    remainingDays: computed.remainingDays,
    activatedBy: r.activatedBy ?? r.activated_by ?? null,
    activatedByName: r.activatedByName ?? r.activated_by_name ?? null,
    activatedAt: r.activatedAt ?? r.activated_at ?? null,
    notes: r.notes ?? null,
    createdAt: r.createdAt ?? r.created_at,
    updatedAt: r.updatedAt ?? r.updated_at,
    shopName: r.shopName ?? r.shop_name ?? r.tenantName ?? r.tenant_name ?? undefined,
    ownerName: r.ownerName ?? r.owner_name ?? undefined,
    email: r.email ?? r.ownerEmail ?? r.owner_email ?? undefined,
    phone: r.phone ?? r.mobileNumber ?? r.mobile_number ?? undefined,
    businessType: r.businessType ?? r.business_type ?? undefined,
    gstin: r.gstin ?? null,
    stateCode: r.stateCode ?? r.state_code ?? undefined,
    databaseName: r.databaseName ?? r.database_name ?? null,
    databaseHost: r.databaseHost ?? r.database_host ?? null,
    provisioningStatus: r.provisioningStatus ?? r.provisioning_status ?? null,
    provisioningError: r.provisioningError ?? r.provisioning_error ?? null,
    provisionedAt: r.provisionedAt ?? r.provisioned_at ?? null,
    branchCount: r.branchCount !== undefined ? Number(r.branchCount) : undefined,
    userCount: r.userCount !== undefined ? Number(r.userCount) : undefined,
    history,
  };
}

const formatSubscriptionRow = buildSubscriptionView;

export async function ensureDefaultPlans(db: Queryable): Promise<void> {
  for (const p of DEFAULT_PLAN_DEFINITIONS) {
    await db.exec(
      `INSERT INTO subscription_plans
        (id, code, name, description, monthly_price_minor, yearly_price_minor, duration_days, features, active, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?::jsonb, TRUE, ?)
       ON CONFLICT (code) DO NOTHING`,
      [p.id, p.code, p.name, p.description, p.monthlyPriceMinor, p.yearlyPriceMinor, p.durationDays, j(p.features), p.sortOrder]
    );
    // Upgrade legacy flat-shape plans (missing .modules / .limits) to structured DEFAULT_PLAN_DEFINITIONS
    const existing = await db.one<{ id: string; features: any }>(
      `SELECT id, features FROM subscription_plans WHERE upper(code) = upper(?) LIMIT 1`,
      [p.code]
    );
    if (existing) {
      const f = parseJsonObj(existing.features);
      if (!f.modules || !f.limits || typeof f.modules.dashboard !== 'boolean') {
        const mergedFeatures = {
          modules: { ...p.features.modules },
          limits: f.limits ? { ...p.features.limits, ...f.limits } : p.features.limits,
        };
        await db.exec(
          `UPDATE subscription_plans SET features = ?::jsonb, updated_at = now() WHERE id = ?`,
          [j(mergedFeatures), existing.id]
        );
      }
    }
  }
}

export async function ensureDeveloperPlatformAccount(db: DB): Promise<void> {
  const devEmail = String(env.developerEmail || 'developer@billing.local').trim().toLowerCase();
  const devPassword = String(env.developerPassword || 'Password123!');

  await db.exec(
    `INSERT INTO tenants (id, name, shop_name, owner_name, email, owner_email, business_type, subscription_plan, subscription_status, payment_status, provisioning_status)
     VALUES (?, 'A2Z Billing SaaS', 'Developer Portal', 'Developer Admin', ?, ?, 'retail', 'PREMIUM', 'active', 'waived', 'master')
     ON CONFLICT (id) DO NOTHING`,
    [DEVELOPER_PLATFORM_TENANT_ID, devEmail, devEmail]
  ).catch(() => {});

  let existingDev = await db.one<{ id: string; email: string; username: string | null }>(
    "SELECT id, email, username FROM users WHERE role = 'developer' OR lower(email) = ? LIMIT 1",
    [devEmail]
  );

  if (!existingDev) {
    const pwHash = hashPassword(devPassword);
    await db.exec(
      `INSERT INTO users (id, tenant_id, name, email, username, password_hash, role, active, status)
       VALUES ('u_platform_developer', ?, 'Developer Admin', ?, 'developer', ?, 'developer', TRUE, 'ACTIVE')
       ON CONFLICT (id) DO NOTHING`,
      [DEVELOPER_PLATFORM_TENANT_ID, devEmail, pwHash]
    );
    existingDev = { id: 'u_platform_developer', email: devEmail, username: 'developer' };
  }

  await syncUserToDirectory(db, {
    tenantId: DEVELOPER_PLATFORM_TENANT_ID,
    userId: existingDev.id,
    email: existingDev.email,
    username: existingDev.username || 'developer',
    employeeCode: existingDev.id,
    role: 'developer',
    active: true,
  });
}

async function resolvePlan(db: Queryable, planIdOrCode?: string | null): Promise<any> {
  await ensureDefaultPlans(db);
  const key = String(planIdOrCode || 'STANDARD').trim();
  const row = await db.one(
    `SELECT * FROM subscription_plans WHERE id = ? OR upper(code) = upper(?) LIMIT 1`,
    [key, key]
  );
  if (row) return row;
  return db.one(`SELECT * FROM subscription_plans ORDER BY sort_order ASC LIMIT 1`);
}

export async function ensureTenantSubscriptionRow(
  db: Queryable,
  tenantId: string,
  opts: {
    customerUserId?: string | null;
    activatedBy?: string | null;
    activatedByName?: string | null;
    defaultPlanCode?: string;
    proStoreOption?: number | null;
    status?: SubscriptionStatus;
    paymentStatus?: PaymentStatus;
    billingCycle?: BillingCycle;
    days?: number;
    amountMinor?: number;
    paymentRef?: string | null;
    notes?: string | null;
  } = {}
): Promise<any> {
  const existing = await db.one(`SELECT * FROM customer_subscriptions WHERE tenant_id = ? LIMIT 1`, [tenantId]);
  if (existing) return existing;

  const plan = await resolvePlan(db, opts.defaultPlanCode || 'STANDARD');
  const subId = newId('sub');
  const days = opts.days ?? Number(plan.durationDays ?? plan.duration_days ?? 30);
  const start = new Date();
  const expiry = new Date(start.getTime() + days * 86400_000);
  const status = opts.status || 'pending_payment';
  const paymentStatus =
    opts.paymentStatus ||
    (status === 'trial'
      ? 'trial'
      : status === 'active'
        ? 'paid'
        : 'pending');
  const billingCycle = opts.billingCycle || 'monthly';
  const proStoreOption = String(plan.code).toUpperCase() === 'PRO' ? (opts.proStoreOption === 5 ? 5 : 3) : null;

  await db.exec(
    `INSERT INTO customer_subscriptions
      (id, tenant_id, customer_user_id, plan_id, pro_store_option, billing_cycle, start_date, expiry_date, status, payment_status, payment_amount_minor, payment_ref, activated_by, activated_by_name, activated_at, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      subId,
      tenantId,
      opts.customerUserId ?? null,
      plan.id,
      proStoreOption,
      billingCycle,
      start.toISOString(),
      expiry.toISOString(),
      status,
      paymentStatus,
      opts.amountMinor ?? 0,
      opts.paymentRef ?? null,
      opts.activatedBy ?? null,
      opts.activatedByName ?? null,
      paymentStatus === 'paid' ? start.toISOString() : null,
      opts.notes ?? null,
    ]
  );

  await db.exec(
    `INSERT INTO subscription_history
      (id, subscription_id, tenant_id, customer_user_id, action, new_plan_id, new_status, billing_cycle, amount_minor, payment_status, payment_ref, start_date, expiry_date, performed_by, performed_by_name, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      newId('subh'),
      subId,
      tenantId,
      opts.customerUserId ?? null,
      status === 'trial' ? 'trial_started' : status === 'pending_payment' ? 'registered_pending_payment' : 'subscription_created',
      plan.id,
      status,
      billingCycle,
      opts.amountMinor ?? 0,
      paymentStatus,
      opts.paymentRef ?? null,
      start.toISOString(),
      expiry.toISOString(),
      opts.activatedBy ?? null,
      opts.activatedByName ?? null,
      opts.notes ?? null,
    ]
  );

  return db.one(`SELECT * FROM customer_subscriptions WHERE id = ?`, [subId]);
}

export async function listPlans(db: DB, includeInactive = false): Promise<SubscriptionPlan[]> {
  await ensureDefaultPlans(db);
  const rows = await db.query(
    `SELECT * FROM subscription_plans ${includeInactive ? '' : 'WHERE active = TRUE'} ORDER BY sort_order ASC, created_at ASC`
  );
  return rows.map(formatPlanRow);
}

export async function createPlan(db: DB, _ctx: any, body: any): Promise<SubscriptionPlan> {
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  if (!code || !name) throw bad('Plan code and name are required.', 'VALIDATION');
  const features = normalizePlanFeatures(body.features, code);
  const id = body.id ? String(body.id) : `plan_${code.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`;
  await db.exec(
    `INSERT INTO subscription_plans
      (id, code, name, description, monthly_price_minor, yearly_price_minor, duration_days, features, active, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?)`,
    [
      id,
      code,
      name,
      String(body.description || ''),
      Math.max(0, Number(body.monthlyPriceMinor ?? 0)),
      Math.max(0, Number(body.yearlyPriceMinor ?? 0)),
      Math.max(1, Number(body.durationDays ?? 30)),
      j(features),
      body.active !== false,
      Number(body.sortOrder ?? 10),
    ]
  );
  subCache.clear();
  const created = await db.one(`SELECT * FROM subscription_plans WHERE id = ?`, [id]);
  return formatPlanRow(created);
}

export async function updatePlan(db: DB, _ctx: any, idOrCode: string, body: any): Promise<SubscriptionPlan> {
  const existing = await db.one(
    `SELECT * FROM subscription_plans WHERE id = ? OR upper(code) = upper(?) LIMIT 1`,
    [idOrCode, idOrCode]
  );
  if (!existing) throw notFound('Subscription plan');

  const planCode = String(existing.code || '').toUpperCase();
  const currentFeatures = normalizePlanFeatures(existing.features, planCode);
  const mergedRawFeatures = body.features
    ? {
        ...body.features,
        addonPrices: body.features.addonPrices !== undefined ? body.features.addonPrices : currentFeatures.addonPrices,
      }
    : null;
  const nextFeatures = mergedRawFeatures ? normalizePlanFeatures(mergedRawFeatures, planCode) : currentFeatures;
  const nextName = body.name !== undefined ? String(body.name).trim() : existing.name;
  const nextDesc = body.description !== undefined ? String(body.description) : existing.description;
  const nextMonthly = body.monthlyPriceMinor !== undefined ? Math.max(0, Number(body.monthlyPriceMinor)) : Number(existing.monthlyPriceMinor ?? existing.monthly_price_minor ?? 0);
  const nextYearly = body.yearlyPriceMinor !== undefined ? Math.max(0, Number(body.yearlyPriceMinor)) : Number(existing.yearlyPriceMinor ?? existing.yearly_price_minor ?? 0);
  const nextDuration = body.durationDays !== undefined ? Math.max(1, Number(body.durationDays)) : Number(existing.durationDays ?? existing.duration_days ?? 30);
  const nextActive = body.active !== undefined ? Boolean(body.active) : existing.active !== false;
  const nextSort = body.sortOrder !== undefined ? Number(body.sortOrder) : Number(existing.sortOrder ?? existing.sort_order ?? 0);

  await db.exec(
    `UPDATE subscription_plans
     SET name = ?, description = ?, monthly_price_minor = ?, yearly_price_minor = ?,
         duration_days = ?, features = ?::jsonb, active = ?, sort_order = ?, updated_at = now()
     WHERE id = ?`,
    [nextName, nextDesc, nextMonthly, nextYearly, nextDuration, j(nextFeatures), nextActive, nextSort, existing.id]
  );
  subCache.clear();
  const updated = await db.one(`SELECT * FROM subscription_plans WHERE id = ?`, [existing.id]);
  return formatPlanRow(updated);
}

async function syncExpiredSubscriptions(masterDb: DB, tenantId?: string): Promise<void> {
  const candidates = await masterDb.query<any>(
    `SELECT id, tenant_id, customer_user_id, plan_id, status, payment_status, billing_cycle,
            payment_amount_minor, payment_ref, start_date, expiry_date
     FROM customer_subscriptions
     WHERE (? = '' OR tenant_id = ?)
       AND status IN ('trial', 'active', 'payment_verified', 'provisioning')
       AND expiry_date IS NOT NULL
       AND expiry_date < now()`,
    [tenantId || '', tenantId || '']
  );

  for (const row of candidates) {
    const tId = String(row.tenantId ?? row.tenant_id);
    const prevStatus = String(row.status);
    const payStatus = String(row.paymentStatus ?? row.payment_status ?? 'pending');
    const isTrial = prevStatus === 'trial' || payStatus === 'trial';

    await masterDb.tx(async (q) => {
      const updated = await q.one<{ id: string }>(
        `UPDATE customer_subscriptions
         SET status = 'expired', updated_at = now()
         WHERE id = ?
           AND status IN ('trial', 'active', 'payment_verified', 'provisioning')
         RETURNING id`,
        [row.id]
      );
      if (!updated) return;

      // Preserve payment_status as-is (e.g. 'trial' remains 'trial', never auto-changed to 'paid')
      await q.exec(
        `UPDATE tenants
         SET subscription_status = 'expired', updated_at = now()
         WHERE id = ?`,
        [tId]
      );

      await q.exec(
        `INSERT INTO subscription_history
          (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id,
           previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref,
           start_date, expiry_date, performed_by_name, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'expired', ?, ?, ?, ?, ?, ?, 'System', ?)`,
        [
          newId('subh'),
          row.id,
          tId,
          row.customerUserId ?? row.customer_user_id ?? null,
          isTrial ? 'trial_expired' : 'subscription_expired',
          row.planId ?? row.plan_id,
          row.planId ?? row.plan_id,
          prevStatus,
          row.billingCycle ?? row.billing_cycle ?? 'monthly',
          Number(row.paymentAmountMinor ?? row.payment_amount_minor ?? 0),
          payStatus,
          row.paymentRef ?? row.payment_ref ?? null,
          row.startDate ?? row.start_date ?? null,
          row.expiryDate ?? row.expiry_date ?? null,
          isTrial
            ? 'Trial period ended automatically without paid activation'
            : 'Subscription period expired automatically',
        ]
      );

      // Automatically activate the next scheduled upgrade if one is queued
      const nextScheduled = await q.one<any>(
        `SELECT * FROM scheduled_subscriptions
         WHERE tenant_id = ? AND status = 'scheduled'
         ORDER BY scheduled_start_date ASC
         LIMIT 1 FOR UPDATE`,
        [tId]
      ).catch(() => undefined);

      if (nextScheduled) {
        const now = new Date();
        const durationDays = Math.max(1, Number(nextScheduled.durationDays ?? nextScheduled.duration_days ?? 30));
        const actStart = now;
        const actExpiry = new Date(now.getTime() + durationDays * 86_400_000);
        const nextPlanId = nextScheduled.planId ?? nextScheduled.plan_id;
        const nextPlanCode = String(nextScheduled.planCode ?? nextScheduled.plan_code ?? 'STANDARD').toUpperCase();
        const nextProOpt = nextScheduled.proStoreOption ?? nextScheduled.pro_store_option ?? null;
        const nextCycle = String(nextScheduled.billingCycle ?? nextScheduled.billing_cycle ?? 'monthly');
        const nextAmt = Number(nextScheduled.amountMinor ?? nextScheduled.amount_minor ?? 0);
        const nextPayRef = nextScheduled.paymentRef ?? nextScheduled.payment_ref ?? null;

        await q.exec(
          `UPDATE customer_subscriptions
           SET plan_id = ?,
               pro_store_option = ?,
               billing_cycle = ?,
               start_date = ?,
               expiry_date = ?,
               status = 'active',
               payment_status = 'paid',
               payment_amount_minor = ?,
               payment_ref = ?,
               activated_at = now(),
               updated_at = now()
           WHERE id = ?`,
          [
            nextPlanId,
            nextProOpt,
            nextCycle,
            actStart.toISOString(),
            actExpiry.toISOString(),
            nextAmt,
            nextPayRef,
            row.id,
          ]
        );

        await q.exec(
          `UPDATE tenants
           SET plan = ?,
               subscription_plan = ?,
               pro_store_option = ?,
               subscription_status = 'active',
               payment_status = 'paid',
               updated_at = now()
           WHERE id = ?`,
          [nextPlanCode.toLowerCase(), nextPlanCode, nextProOpt, tId]
        );

        await q.exec(
          `UPDATE scheduled_subscriptions
           SET status = 'active', activated_at = now(), updated_at = now()
           WHERE id = ?`,
          [nextScheduled.id]
        );

        await q.exec(
          `INSERT INTO subscription_history
            (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id,
             previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref,
             start_date, expiry_date, performed_by_name, notes, metadata)
           VALUES (?, ?, ?, ?, 'scheduled_upgrade_activated', ?, ?, 'expired', 'active', ?, ?, 'paid', ?, ?, ?, 'System', ?, ?::jsonb)`,
          [
            newId('subh'),
            row.id,
            tId,
            row.customerUserId ?? row.customer_user_id ?? null,
            row.planId ?? row.plan_id,
            nextPlanId,
            nextCycle,
            nextAmt,
            nextPayRef,
            actStart.toISOString(),
            actExpiry.toISOString(),
            `Automatically activated scheduled ${nextPlanCode} upgrade upon previous plan expiry`,
            j({ scheduledSubscriptionId: nextScheduled.id, planCode: nextPlanCode, proStoreOption: nextProOpt }),
          ]
        );
      }
    });

    subCache.delete(tId);
  }

  // Also activate any due scheduled upgrade for subscriptions already marked 'expired'
  const dueScheduled = await masterDb.query<any>(
    `SELECT ss.*, cs.id AS cs_id, cs.customer_user_id AS cs_customer_user_id, cs.plan_id AS cs_prev_plan_id
     FROM scheduled_subscriptions ss
     JOIN customer_subscriptions cs ON cs.tenant_id = ss.tenant_id
     WHERE (? = '' OR ss.tenant_id = ?)
       AND ss.status = 'scheduled'
       AND cs.status = 'expired'
       AND (
         ss.scheduled_start_date <= now()
         OR (ss.scheduled_start_date AT TIME ZONE 'Asia/Kolkata')::date <= (now() AT TIME ZONE 'Asia/Kolkata')::date
       )
     ORDER BY ss.scheduled_start_date ASC`,
    [tenantId || '', tenantId || '']
  ).catch(() => [] as any[]);

  for (const sched of dueScheduled) {
    const tId = String(sched.tenantId ?? sched.tenant_id);
    await masterDb.tx(async (q) => {
      const locked = await q.one<any>(
        `SELECT * FROM scheduled_subscriptions WHERE id = ? AND status = 'scheduled' FOR UPDATE`,
        [sched.id]
      );
      if (!locked) return;
      const cs = await q.one<any>(
        `SELECT id, status, plan_id, customer_user_id FROM customer_subscriptions WHERE tenant_id = ? FOR UPDATE`,
        [tId]
      );
      if (!cs || cs.status !== 'expired') return;

      const now = new Date();
      const durationDays = Math.max(1, Number(locked.durationDays ?? locked.duration_days ?? 30));
      const actStart = now;
      const actExpiry = new Date(now.getTime() + durationDays * 86_400_000);
      const nextPlanId = locked.planId ?? locked.plan_id;
      const nextPlanCode = String(locked.planCode ?? locked.plan_code ?? 'STANDARD').toUpperCase();
      const nextProOpt = locked.proStoreOption ?? locked.pro_store_option ?? null;
      const nextCycle = String(locked.billingCycle ?? locked.billing_cycle ?? 'monthly');
      const nextAmt = Number(locked.amountMinor ?? locked.amount_minor ?? 0);
      const nextPayRef = locked.paymentRef ?? locked.payment_ref ?? null;

      await q.exec(
        `UPDATE customer_subscriptions
         SET plan_id = ?, pro_store_option = ?, billing_cycle = ?, start_date = ?, expiry_date = ?,
             status = 'active', payment_status = 'paid', payment_amount_minor = ?, payment_ref = ?,
             activated_at = now(), updated_at = now()
         WHERE id = ?`,
        [nextPlanId, nextProOpt, nextCycle, actStart.toISOString(), actExpiry.toISOString(), nextAmt, nextPayRef, cs.id]
      );
      await q.exec(
        `UPDATE tenants
         SET plan = ?, subscription_plan = ?, pro_store_option = ?, subscription_status = 'active', payment_status = 'paid', updated_at = now()
         WHERE id = ?`,
        [nextPlanCode.toLowerCase(), nextPlanCode, nextProOpt, tId]
      );
      await q.exec(
        `UPDATE scheduled_subscriptions SET status = 'active', activated_at = now(), updated_at = now() WHERE id = ?`,
        [locked.id]
      );
      await q.exec(
        `INSERT INTO subscription_history
          (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id,
           previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref,
           start_date, expiry_date, performed_by_name, notes, metadata)
         VALUES (?, ?, ?, ?, 'scheduled_upgrade_activated', ?, ?, 'expired', 'active', ?, ?, 'paid', ?, ?, ?, 'System', ?, ?::jsonb)`,
        [
          newId('subh'),
          cs.id,
          tId,
          cs.customerUserId ?? cs.customer_user_id ?? null,
          cs.planId ?? cs.plan_id,
          nextPlanId,
          nextCycle,
          nextAmt,
          nextPayRef,
          actStart.toISOString(),
          actExpiry.toISOString(),
          `Automatically activated scheduled ${nextPlanCode} upgrade upon previous plan expiry`,
          j({ scheduledSubscriptionId: locked.id, planCode: nextPlanCode, proStoreOption: nextProOpt }),
        ]
      );
    });
    subCache.delete(tId);
  }
}

export async function getTenantSubscription(
  masterDb: DB,
  tenantId: string,
  opts: { skipCache?: boolean; includeHistory?: boolean } = {}
): Promise<CustomerSubscription> {
  if (!opts.skipCache && !opts.includeHistory) {
    const cached = subCache.get(tenantId);
    if (cached && Date.now() - cached.ts < SUB_CACHE_TTL_MS) {
      const expMs = cached.sub.expiryDate ? new Date(cached.sub.expiryDate).getTime() : 0;
      const shouldExpireNow =
        expMs > 0 &&
        expMs < Date.now() &&
        (cached.sub.status === 'trial' ||
          cached.sub.status === 'active' ||
          cached.sub.status === 'payment_verified' ||
          cached.sub.status === 'provisioning');
      const hasDueScheduled =
        cached.sub.status === 'expired' &&
        (cached.sub.scheduledUpgrades?.some((su) => {
          const s = new Date(su.scheduledStartDate);
          const now = new Date();
          return (
            s.getTime() <= now.getTime() ||
            s.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) <=
              now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
          );
        }) ??
          false);
      if (!shouldExpireNow && !hasDueScheduled) {
        return cached.sub;
      }
      subCache.delete(tenantId);
    }
  }

  await ensureDefaultPlans(masterDb);
  await syncExpiredSubscriptions(masterDb, tenantId);

  const querySql = `
    SELECT cs.*,
           sp.code AS plan_code, sp.name AS plan_name, sp.features AS plan_features,
           rp.code AS requested_plan_code,
           t.name AS tenant_name, t.shop_name, t.owner_name, COALESCE(t.email, t.owner_email) AS email,
           COALESCE(t.mobile_number, t.phone) AS phone, t.business_type, t.gstin, t.state_code,
           t.database_name, t.database_host, t.provisioning_status, t.provisioning_error, t.provisioned_at
    FROM customer_subscriptions cs
    JOIN subscription_plans sp ON sp.id = cs.plan_id
    LEFT JOIN subscription_plans rp ON rp.id = cs.requested_plan_id
    JOIN tenants t ON t.id = cs.tenant_id
    WHERE cs.tenant_id = ?
    LIMIT 1`;

  let row = await masterDb.one(querySql, [tenantId]);
  if (!row) {
    const tenant = await masterDb.one(`SELECT * FROM tenants WHERE id = ?`, [tenantId]);
    if (!tenant) throw notFound('Tenant');
    await ensureTenantSubscriptionRow(masterDb, tenantId, {
      defaultPlanCode: tenant.subscriptionPlan ?? tenant.subscription_plan ?? 'STANDARD',
      proStoreOption: tenant.proStoreOption ?? tenant.pro_store_option ?? null,
      status: (tenant.subscriptionStatus ?? tenant.subscription_status ?? 'active') as SubscriptionStatus,
      paymentStatus: (tenant.paymentStatus ?? tenant.payment_status ?? 'paid') as PaymentStatus,
    });
    row = await masterDb.one(querySql, [tenantId]);
  }

  let history: SubscriptionHistoryEntry[] | undefined;
  if (opts.includeHistory) {
    const hRows = await masterDb.query(
      `SELECT sh.*, p1.code AS previous_plan_code, p2.code AS new_plan_code
       FROM subscription_history sh
       LEFT JOIN subscription_plans p1 ON p1.id = sh.previous_plan_id
       LEFT JOIN subscription_plans p2 ON p2.id = sh.new_plan_id
       WHERE sh.tenant_id = ?
       ORDER BY sh.created_at DESC
       LIMIT 50`,
      [tenantId]
    );
    history = hRows.map(formatHistoryRow);
  }

  const addonRows = await masterDb.query<any>(
    `SELECT * FROM subscription_addon_requests
     WHERE tenant_id = ?
     ORDER BY created_at DESC`,
    [tenantId]
  ).catch(() => [] as any[]);
  const addonRequests = addonRows.map(formatAddonRequestRow);

  const scheduledRows = await masterDb.query<any>(
    `SELECT * FROM scheduled_subscriptions
     WHERE tenant_id = ? AND status = 'scheduled'
     ORDER BY scheduled_start_date ASC`,
    [tenantId]
  ).catch(() => [] as any[]);
  const scheduledUpgrades = scheduledRows.map(formatScheduledSubscriptionRow);

  const pendingRows = await masterDb.query<any>(
    `SELECT id, tenant_id, billing_cycle, amount_minor, payment_ref, notes, metadata, created_at
     FROM subscription_history
     WHERE tenant_id = ? AND action = 'addon_purchase_requested' AND payment_status = 'pending'
     ORDER BY created_at DESC`,
    [tenantId]
  );
  const pendingAddons = pendingRows
    .map(formatPendingAddonRow)
    .filter((a) => Boolean(a.featureKey));

  const formatted = formatSubscriptionRow(row, history, pendingAddons, addonRequests, Date.now(), scheduledUpgrades);
  if (!opts.includeHistory) {
    subCache.set(tenantId, { sub: formatted, ts: Date.now() });
  }
  return formatted;
}

export async function listAllCustomerSubscriptions(
  masterDb: DB,
  filters: { search?: string; plan?: string; status?: string; paymentStatus?: string } = {}
): Promise<CustomerSubscription[]> {
  await ensureDefaultPlans(masterDb);
  await syncExpiredSubscriptions(masterDb);

  // Ensure every non-developer tenant has a subscription row
  const missingTenants = await masterDb.query<any>(
    `SELECT t.id, t.subscription_plan, t.pro_store_option, t.subscription_status, t.payment_status
     FROM tenants t
     LEFT JOIN customer_subscriptions cs ON cs.tenant_id = t.id
     WHERE t.id <> ? AND cs.id IS NULL`,
    [DEVELOPER_PLATFORM_TENANT_ID]
  );
  for (const mt of missingTenants) {
    await ensureTenantSubscriptionRow(masterDb, mt.id, {
      defaultPlanCode: mt.subscriptionPlan ?? mt.subscription_plan ?? 'STANDARD',
      proStoreOption: mt.proStoreOption ?? mt.pro_store_option ?? null,
      status: (mt.subscriptionStatus ?? mt.subscription_status ?? 'active') as SubscriptionStatus,
      paymentStatus: (mt.paymentStatus ?? mt.payment_status ?? 'paid') as PaymentStatus,
    });
  }

  const rows = await masterDb.query(
    `SELECT cs.*,
            sp.code AS plan_code, sp.name AS plan_name, sp.features AS plan_features,
            rp.code AS requested_plan_code,
            t.name AS tenant_name, t.shop_name, t.owner_name, COALESCE(t.email, t.owner_email) AS email,
            COALESCE(t.mobile_number, t.phone) AS phone, t.business_type, t.gstin, t.state_code,
            t.database_name, t.database_host, t.provisioning_status, t.provisioning_error, t.provisioned_at,
            (SELECT COUNT(*)::int FROM branches b WHERE b.tenant_id = t.id) AS branch_count,
            (SELECT COUNT(*)::int FROM users u WHERE u.tenant_id = t.id AND u.deleted_at IS NULL) AS user_count
     FROM customer_subscriptions cs
     JOIN subscription_plans sp ON sp.id = cs.plan_id
     LEFT JOIN subscription_plans rp ON rp.id = cs.requested_plan_id
     JOIN tenants t ON t.id = cs.tenant_id
     WHERE t.id <> ?
     ORDER BY cs.created_at DESC`,
    [DEVELOPER_PLATFORM_TENANT_ID]
  );

  // Load ALL subscription_addon_requests rows (active, expiring, expired, pending)
  const allAddonRows = await masterDb.query<any>(
    `SELECT * FROM subscription_addon_requests ORDER BY created_at DESC`
  ).catch(() => [] as any[]);
  const addonsByTenant = new Map<string, FeatureAddonRequest[]>();
  for (const ar of allAddonRows) {
    const tId = String(ar.tenantId ?? ar.tenant_id ?? '');
    if (!tId) continue;
    const item = formatAddonRequestRow(ar);
    const arr = addonsByTenant.get(tId) || [];
    arr.push(item);
    addonsByTenant.set(tId, arr);
  }

  const allScheduledRows = await masterDb.query<any>(
    `SELECT * FROM scheduled_subscriptions
     WHERE status = 'scheduled'
     ORDER BY scheduled_start_date ASC`
  ).catch(() => [] as any[]);
  const scheduledByTenant = new Map<string, ScheduledSubscription[]>();
  for (const sr of allScheduledRows) {
    const tId = String(sr.tenantId ?? sr.tenant_id ?? '');
    if (!tId) continue;
    const item = formatScheduledSubscriptionRow(sr);
    const arr = scheduledByTenant.get(tId) || [];
    arr.push(item);
    scheduledByTenant.set(tId, arr);
  }

  const pendingRows = await masterDb.query<any>(
    `SELECT id, tenant_id, billing_cycle, amount_minor, payment_ref, notes, metadata, created_at
     FROM subscription_history
     WHERE action = 'addon_purchase_requested' AND payment_status = 'pending'
     ORDER BY created_at DESC`
  );
  const pendingByTenant = new Map<string, PendingAddonRequest[]>();
  for (const pr of pendingRows) {
    const tId = String(pr.tenantId ?? pr.tenant_id ?? '');
    if (!tId) continue;
    const item = formatPendingAddonRow(pr);
    if (!item.featureKey) continue;
    const arr = pendingByTenant.get(tId) || [];
    arr.push(item);
    pendingByTenant.set(tId, arr);
  }

  let items = rows.map((r) => {
    const tId = String(r.tenantId ?? r.tenant_id);
    return formatSubscriptionRow(
      r,
      undefined,
      pendingByTenant.get(tId) || [],
      addonsByTenant.get(tId) || [],
      Date.now(),
      scheduledByTenant.get(tId) || []
    );
  });

  if (filters.plan && filters.plan !== 'ALL') {
    const p = filters.plan.toUpperCase();
    items = items.filter((i) => i.planCode === p);
  }
  if (filters.status && filters.status !== 'ALL') {
    const s = filters.status.toLowerCase();
    items = items.filter((i) => i.status === s);
  }
  if (filters.paymentStatus && filters.paymentStatus !== 'ALL') {
    const ps = filters.paymentStatus.toLowerCase();
    items = items.filter((i) => i.paymentStatus === ps);
  }
  if (filters.search && filters.search.trim()) {
    const q = filters.search.trim().toLowerCase();
    items = items.filter(
      (i) =>
        (i.shopName || '').toLowerCase().includes(q) ||
        (i.ownerName || '').toLowerCase().includes(q) ||
        (i.email || '').toLowerCase().includes(q) ||
        (i.phone || '').toLowerCase().includes(q) ||
        (i.planCode || '').toLowerCase().includes(q) ||
        (i.tenantId || '').toLowerCase().includes(q)
    );
  }

  return items;
}

export async function listSubscriptionHistory(
  masterDb: DB,
  filters: { tenantId?: string; search?: string; action?: string; paymentStatus?: string } = {}
): Promise<SubscriptionHistoryEntry[]> {
  const rows = await masterDb.query(
    `SELECT sh.*,
            p1.code AS previous_plan_code, p2.code AS new_plan_code,
            COALESCE(t.shop_name, t.name) AS shop_name, t.owner_name
     FROM subscription_history sh
     LEFT JOIN subscription_plans p1 ON p1.id = sh.previous_plan_id
     LEFT JOIN subscription_plans p2 ON p2.id = sh.new_plan_id
     LEFT JOIN tenants t ON t.id = sh.tenant_id
     WHERE (? = '' OR sh.tenant_id = ?)
     ORDER BY sh.created_at DESC
     LIMIT 250`,
    [filters.tenantId || '', filters.tenantId || '']
  );

  let list = rows.map(formatHistoryRow);
  if (filters.action && filters.action !== 'ALL') {
    list = list.filter((h) => h.action === filters.action);
  }
  if (filters.paymentStatus && filters.paymentStatus !== 'ALL') {
    list = list.filter((h) => h.paymentStatus === filters.paymentStatus);
  }
  if (filters.search && filters.search.trim()) {
    const q = filters.search.trim().toLowerCase();
    list = list.filter(
      (h) =>
        (h.shopName || '').toLowerCase().includes(q) ||
        (h.ownerName || '').toLowerCase().includes(q) ||
        (h.paymentRef || '').toLowerCase().includes(q) ||
        (h.notes || '').toLowerCase().includes(q) ||
        (h.action || '').toLowerCase().includes(q)
    );
  }
  return list;
}

export async function manageCustomerSubscription(
  masterDb: DB,
  ctx: any,
  tenantId: string,
  body: any
): Promise<CustomerSubscription> {
  const existing = await getTenantSubscription(masterDb, tenantId, { skipCache: true });
  const plan = body.planId || body.planCode ? await resolvePlan(masterDb, body.planId || body.planCode) : await resolvePlan(masterDb, existing.planId);
  const planCode = String(plan.code).toUpperCase();
  const proStoreOption =
    planCode === 'PRO'
      ? Number(body.proStoreOption ?? existing.proStoreOption ?? 3) === 5
        ? 5
        : 3
      : null;

  const billingCycle = (body.billingCycle || existing.billingCycle || 'monthly') as BillingCycle;
  const startDate = body.startDate ? new Date(body.startDate).toISOString() : existing.startDate;
  const defaultDays = billingCycle === 'yearly' ? 365 : Number(plan.durationDays ?? plan.duration_days ?? 30);
  const expiryDate = body.expiryDate
    ? new Date(body.expiryDate).toISOString()
    : new Date(new Date(startDate).getTime() + defaultDays * 86400_000).toISOString();

  const nextPaymentStatus = (body.paymentStatus || existing.paymentStatus || 'pending') as PaymentStatus;
  let nextStatus = (body.status || existing.status) as SubscriptionStatus;
  const expiryMs = new Date(expiryDate).getTime();
  const isExpiryPast = Number.isFinite(expiryMs) && expiryMs < Date.now();

  if (!body.status) {
    if (nextPaymentStatus === 'paid' || nextPaymentStatus === 'waived') {
      nextStatus = isExpiryPast ? 'expired' : 'active';
    } else if (nextPaymentStatus === 'trial') {
      nextStatus = isExpiryPast ? 'expired' : 'trial';
    } else if (nextPaymentStatus === 'failed') {
      nextStatus = 'pending_payment';
    } else {
      nextStatus = 'pending_payment';
    }
  } else if (isExpiryPast && (nextStatus === 'trial' || nextStatus === 'active')) {
    nextStatus = 'expired';
  }

  const amountMinor = body.paymentAmountMinor !== undefined ? Math.max(0, Number(body.paymentAmountMinor)) : Number(existing.paymentAmountMinor ?? 0);
  const paymentRef = body.paymentRef !== undefined ? (body.paymentRef ? String(body.paymentRef).trim() : null) : existing.paymentRef ?? null;
  const notes = body.notes !== undefined ? (body.notes ? String(body.notes).trim() : null) : existing.notes ?? null;
  const actorId = ctx?.user?.id ?? null;
  const actorName = ctx?.user?.name ?? 'Developer';

  const action =
    body.action ||
    (nextStatus === 'suspended'
      ? 'subscription_suspended'
      : nextStatus === 'expired'
        ? nextPaymentStatus === 'trial'
          ? 'trial_expired'
          : 'subscription_expired'
        : nextStatus === 'trial'
          ? 'trial_updated'
          : nextPaymentStatus === 'paid'
            ? 'payment_verified_activated'
            : 'subscription_updated');

  const clearRequested = nextPaymentStatus === 'paid' || nextPaymentStatus === 'waived' || nextStatus === 'active';

  await masterDb.tx(async (q) => {
    await q.exec(
      `UPDATE customer_subscriptions
       SET plan_id = ?, pro_store_option = ?, billing_cycle = ?, start_date = ?, expiry_date = ?,
           status = ?, payment_status = ?, payment_amount_minor = ?, payment_ref = ?,
           requested_plan_id = CASE WHEN ? THEN NULL ELSE requested_plan_id END,
           requested_pro_store_option = CASE WHEN ? THEN NULL ELSE requested_pro_store_option END,
           requested_billing_cycle = CASE WHEN ? THEN NULL ELSE requested_billing_cycle END,
           activated_by = CASE WHEN ? THEN ? ELSE activated_by END,
           activated_by_name = CASE WHEN ? THEN ? ELSE activated_by_name END,
           activated_at = CASE WHEN ? THEN now() ELSE activated_at END,
           notes = ?, updated_at = now()
       WHERE tenant_id = ?`,
      [
        plan.id,
        proStoreOption,
        billingCycle,
        startDate,
        expiryDate,
        nextStatus,
        nextPaymentStatus,
        amountMinor,
        paymentRef,
        clearRequested,
        clearRequested,
        clearRequested,
        nextPaymentStatus === 'paid',
        actorId,
        nextPaymentStatus === 'paid',
        actorName,
        nextPaymentStatus === 'paid',
        notes,
        tenantId,
      ]
    );

    await q.exec(
      `UPDATE tenants
       SET plan = ?, subscription_plan = ?, pro_store_option = ?,
           subscription_status = ?, payment_status = ?, updated_at = now()
       WHERE id = ?`,
      [planCode.toLowerCase(), planCode, proStoreOption, nextStatus, nextPaymentStatus, tenantId]
    );

    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref, start_date, expiry_date, performed_by, performed_by_name, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newId('subh'),
        existing.id,
        tenantId,
        existing.customerUserId ?? null,
        action,
        existing.planId,
        plan.id,
        existing.status,
        nextStatus,
        billingCycle,
        amountMinor,
        nextPaymentStatus,
        paymentRef,
        startDate,
        expiryDate,
        actorId,
        actorName,
        notes,
      ]
    );

    // Keep any queued scheduled upgrades aligned with updated expiryDate
    const queuedUpgrades = await q.query<any>(
      `SELECT id, duration_days FROM scheduled_subscriptions
       WHERE tenant_id = ? AND status = 'scheduled'
       ORDER BY scheduled_start_date ASC FOR UPDATE`,
      [tenantId]
    ).catch(() => [] as any[]);
    if (queuedUpgrades.length > 0) {
      let anchorMs = new Date(expiryDate).getTime();
      if (Number.isNaN(anchorMs)) anchorMs = Date.now();
      for (const qu of queuedUpgrades) {
        const days = Math.max(1, Number(qu.durationDays ?? qu.duration_days ?? 30));
        const nextStart = new Date(anchorMs + 86_400_000);
        const nextEnd = new Date(nextStart.getTime() + days * 86_400_000);
        await q.exec(
          `UPDATE scheduled_subscriptions
           SET scheduled_start_date = ?::timestamptz, scheduled_expiry_date = ?::timestamptz, updated_at = now()
           WHERE id = ?`,
          [nextStart.toISOString(), nextEnd.toISOString(), qu.id]
        );
        anchorMs = nextEnd.getTime();
      }
    }
  });

  // Trigger automated Neon DB provisioning in background when payment is verified/paid so API responds promptly
  if (nextPaymentStatus === 'paid' && isNeonProvisioningConfigured()) {
    void provisionTenantDatabase(masterDb, tenantId, {
      actorId: actorId ?? undefined,
      actorName,
    })
      .then(() => invalidateSubscriptionCache(tenantId))
      .catch((err) => {
        console.error('[Provisioning] Auto-provision on activation failed:', err?.message);
      });
  }

  invalidateSubscriptionCache(tenantId);
  return getTenantSubscription(masterDb, tenantId, { skipCache: true, includeHistory: true });
}

export async function manageScheduledUpgrade(
  masterDb: DB,
  ctx: any,
  tenantId: string,
  scheduledId: string,
  body: {
    action: 'activate_now' | 'cancel' | 'reschedule';
    scheduledStartDate?: string;
    scheduledExpiryDate?: string;
  }
): Promise<CustomerSubscription> {
  const existing = await getTenantSubscription(masterDb, tenantId, { skipCache: true });
  const sched = await masterDb.one<any>(
    `SELECT * FROM scheduled_subscriptions WHERE id = ? AND tenant_id = ? LIMIT 1`,
    [scheduledId, tenantId]
  );
  if (!sched) throw notFound('Scheduled upgrade');

  const action = body?.action || 'activate_now';
  const actorId = ctx?.user?.id ?? null;
  const actorName = ctx?.user?.name ?? 'Developer';

  await masterDb.tx(async (q) => {
    if (action === 'cancel') {
      await q.exec(
        `UPDATE scheduled_subscriptions SET status = 'cancelled', updated_at = now() WHERE id = ?`,
        [scheduledId]
      );
      await q.exec(
        `INSERT INTO subscription_history
          (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id,
           previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref,
           start_date, expiry_date, performed_by, performed_by_name, notes, metadata)
         VALUES (?, ?, ?, ?, 'scheduled_upgrade_cancelled', ?, ?, 'scheduled', 'cancelled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb)`,
        [
          newId('subh'),
          existing.id,
          tenantId,
          existing.customerUserId ?? null,
          existing.planId,
          sched.planId ?? sched.plan_id,
          sched.billingCycle ?? sched.billing_cycle ?? 'monthly',
          Number(sched.amountMinor ?? sched.amount_minor ?? 0),
          sched.paymentStatus ?? sched.payment_status ?? 'paid',
          sched.paymentRef ?? sched.payment_ref ?? null,
          sched.scheduledStartDate ?? sched.scheduled_start_date,
          sched.scheduledExpiryDate ?? sched.scheduled_expiry_date,
          actorId,
          actorName,
          `Scheduled ${sched.planCode ?? sched.plan_code} upgrade cancelled by Developer`,
          j({ scheduledSubscriptionId: scheduledId }),
        ]
      );
      return;
    }

    if (action === 'reschedule') {
      const startIso = body.scheduledStartDate ? new Date(body.scheduledStartDate).toISOString() : (sched.scheduledStartDate ?? sched.scheduled_start_date);
      const expIso = body.scheduledExpiryDate ? new Date(body.scheduledExpiryDate).toISOString() : (sched.scheduledExpiryDate ?? sched.scheduled_expiry_date);
      await q.exec(
        `UPDATE scheduled_subscriptions
         SET scheduled_start_date = ?::timestamptz, scheduled_expiry_date = ?::timestamptz, updated_at = now()
         WHERE id = ?`,
        [startIso, expIso, scheduledId]
      );
      return;
    }

    // activate_now
    const now = new Date();
    const durationDays = Math.max(1, Number(sched.durationDays ?? sched.duration_days ?? 30));
    const actStart = now;
    const actExpiry = new Date(now.getTime() + durationDays * 86_400_000);
    const nextPlanId = sched.planId ?? sched.plan_id;
    const nextPlanCode = String(sched.planCode ?? sched.plan_code ?? 'STANDARD').toUpperCase();
    const nextProOpt = sched.proStoreOption ?? sched.pro_store_option ?? null;
    const nextCycle = String(sched.billingCycle ?? sched.billing_cycle ?? 'monthly');
    const nextAmt = Number(sched.amountMinor ?? sched.amount_minor ?? 0);
    const nextPayRef = sched.paymentRef ?? sched.payment_ref ?? null;

    await q.exec(
      `UPDATE customer_subscriptions
       SET plan_id = ?, pro_store_option = ?, billing_cycle = ?, start_date = ?, expiry_date = ?,
           status = 'active', payment_status = 'paid', payment_amount_minor = ?, payment_ref = ?,
           activated_by = COALESCE(?, activated_by), activated_by_name = COALESCE(?, activated_by_name),
           activated_at = now(), updated_at = now()
       WHERE tenant_id = ?`,
      [nextPlanId, nextProOpt, nextCycle, actStart.toISOString(), actExpiry.toISOString(), nextAmt, nextPayRef, actorId, actorName, tenantId]
    );
    await q.exec(
      `UPDATE tenants
       SET plan = ?, subscription_plan = ?, pro_store_option = ?, subscription_status = 'active', payment_status = 'paid', updated_at = now()
       WHERE id = ?`,
      [nextPlanCode.toLowerCase(), nextPlanCode, nextProOpt, tenantId]
    );
    await q.exec(
      `UPDATE scheduled_subscriptions SET status = 'active', activated_at = now(), updated_at = now() WHERE id = ?`,
      [scheduledId]
    );
    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id,
         previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref,
         start_date, expiry_date, performed_by, performed_by_name, notes, metadata)
       VALUES (?, ?, ?, ?, 'scheduled_upgrade_activated', ?, ?, ?, 'active', ?, ?, 'paid', ?, ?, ?, ?, ?, ?, ?::jsonb)`,
      [
        newId('subh'),
        existing.id,
        tenantId,
        existing.customerUserId ?? null,
        existing.planId,
        nextPlanId,
        existing.status,
        nextCycle,
        nextAmt,
        nextPayRef,
        actStart.toISOString(),
        actExpiry.toISOString(),
        actorId,
        actorName,
        `Scheduled ${nextPlanCode} upgrade activated immediately by Developer`,
        j({ scheduledSubscriptionId: scheduledId, planCode: nextPlanCode, proStoreOption: nextProOpt }),
      ]
    );
  });

  invalidateSubscriptionCache(tenantId);
  return getTenantSubscription(masterDb, tenantId, { skipCache: true, includeHistory: true });
}

export async function updateCustomerModuleOverrides(
  masterDb: DB,
  ctx: any,
  tenantId: string,
  body: any
): Promise<CustomerSubscription> {
  const existing = await getTenantSubscription(masterDb, tenantId, { skipCache: true });

  const moduleOverrides: Record<string, boolean> = body.resetToDefaults
    ? {}
    : body.moduleOverrides && typeof body.moduleOverrides === 'object'
      ? body.moduleOverrides
      : existing.moduleOverrides || {};

  const limitOverrides: Partial<PlanLimits> = body.resetToDefaults
    ? {}
    : body.limitOverrides && typeof body.limitOverrides === 'object'
      ? body.limitOverrides
      : existing.limitOverrides || {};

  const addonPriceOverrides: Record<string, number> = {};
  if (!body.resetToDefaults) {
    const srcPrices =
      body.addonPriceOverrides && typeof body.addonPriceOverrides === 'object'
        ? body.addonPriceOverrides
        : existing.addonPriceOverrides || {};
    for (const [k, v] of Object.entries(srcPrices)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        addonPriceOverrides[k] = Math.round(v);
      }
    }
  }

  await masterDb.tx(async (q) => {
    await q.exec(
      `UPDATE customer_subscriptions
       SET module_overrides = ?::jsonb, limit_overrides = ?::jsonb, addon_price_overrides = ?::jsonb, updated_at = now()
       WHERE tenant_id = ?`,
      [j(moduleOverrides), j(limitOverrides), j(addonPriceOverrides), tenantId]
    );

    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, action, previous_plan_id, new_plan_id, previous_status, new_status, payment_status, performed_by, performed_by_name, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newId('subh'),
        existing.id,
        tenantId,
        body.resetToDefaults ? 'module_overrides_reset' : 'module_overrides_updated',
        existing.planId,
        existing.planId,
        existing.status,
        existing.status,
        existing.paymentStatus,
        ctx?.user?.id ?? null,
        ctx?.user?.name ?? 'Developer',
        body.notes ? String(body.notes) : 'Updated per-customer feature overrides',
      ]
    );

    // Clear any matching pending add-on requests when Developer directly enables them via toggles
    for (const [k, v] of Object.entries(moduleOverrides)) {
      if (v === true) {
        await q.exec(
          `UPDATE subscription_history
           SET payment_status = 'paid'
           WHERE tenant_id = ?
             AND action = 'addon_purchase_requested'
             AND payment_status = 'pending'
             AND metadata->>'featureKey' = ?`,
          [tenantId, k]
        );
      }
    }
  });

  invalidateSubscriptionCache(tenantId);
  return getTenantSubscription(masterDb, tenantId, { skipCache: true, includeHistory: true });
}





export async function resolveCustomerAddonRequest(
  masterDb: DB,
  ctx: any,
  tenantId: string,
  requestId: string,
  decision: 'approve' | 'reject'
): Promise<CustomerSubscription> {
  const existing = await getTenantSubscription(masterDb, tenantId, { skipCache: true });

  const tableReq = await masterDb.one<any>(
    `SELECT * FROM subscription_addon_requests WHERE id = ? AND tenant_id = ? LIMIT 1`,
    [requestId, tenantId]
  ).catch(() => undefined);

  const histReq = !tableReq
    ? await masterDb.one<any>(
        `SELECT * FROM subscription_history
         WHERE id = ? AND tenant_id = ? AND action = 'addon_purchase_requested'
         LIMIT 1`,
        [requestId, tenantId]
      )
    : null;

  const reqRow = tableReq || histReq;
  if (!reqRow) throw notFound('Add-on request');

  const meta = parseJsonObj(reqRow.metadata);
  const featureKey = String(reqRow.featureKey ?? reqRow.feature_key ?? meta.featureKey ?? '').trim();
  const featureDef = PLAN_FEATURES.find((f) => f.key === featureKey);
  const featureLabel = String(reqRow.featureLabel ?? reqRow.feature_label ?? meta.featureLabel ?? featureDef?.label ?? featureKey);
  const amountMinor = Number(reqRow.amountMinor ?? reqRow.amount_minor ?? 0);
  const cycle = String(reqRow.billingCycle ?? reqRow.billing_cycle ?? 'monthly');
  const paymentRef = reqRow.paymentRef ?? reqRow.payment_ref ?? null;

  const now = new Date();
  const durationDays = cycle === 'yearly' ? 365 : 30;
  const startDate = now.toISOString();
  const expiryDate = new Date(now.getTime() + durationDays * 86_400_000).toISOString();

  await masterDb.tx(async (q) => {
    // Do NOT store paid time-limited add-ons in module_overrides: remove [featureKey] so expiry_date governs access
    if (featureKey) {
      const nextOverrides: Record<string, boolean> = { ...(existing.moduleOverrides || {}) };
      if (featureKey in nextOverrides) {
        delete nextOverrides[featureKey];
        await q.exec(
          `UPDATE customer_subscriptions
           SET module_overrides = ?::jsonb, updated_at = now()
           WHERE tenant_id = ?`,
          [j(nextOverrides), tenantId]
        );
      }
    }

    if (tableReq) {
      await q.exec(
        `UPDATE subscription_addon_requests
         SET status = ?,
             payment_status = ?,
             start_date = CASE WHEN ? = 'approve' THEN COALESCE(start_date, ?::timestamptz) ELSE start_date END,
             expiry_date = CASE WHEN ? = 'approve' THEN COALESCE(expiry_date, ?::timestamptz) ELSE expiry_date END,
             performed_by = ?,
             performed_by_name = ?,
             updated_at = now()
         WHERE id = ? AND tenant_id = ?`,
        [
          decision === 'approve' ? 'approved' : 'rejected',
          decision === 'approve' ? 'paid' : 'failed',
          decision,
          startDate,
          decision,
          expiryDate,
          ctx?.user?.id ?? null,
          ctx?.user?.name ?? 'Developer',
          requestId,
          tenantId,
        ]
      );
    } else {
      await q.exec(
        `UPDATE subscription_history
         SET payment_status = ?
         WHERE id = ?`,
        [decision === 'approve' ? 'paid' : 'failed', requestId]
      );
      if (decision === 'approve' && featureKey) {
        await q.exec(
          `INSERT INTO subscription_addon_requests
            (id, tenant_id, subscription_id, feature_key, feature_label, billing_cycle, amount_minor,
             status, payment_status, payment_ref, start_date, expiry_date, performed_by, performed_by_name, notes, metadata)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'approved', 'paid', ?, ?::timestamptz, ?::timestamptz, ?, ?, ?, ?::jsonb)`,
          [
            requestId,
            tenantId,
            existing.id,
            featureKey,
            featureLabel,
            cycle === 'yearly' ? 'yearly' : 'monthly',
            amountMinor,
            paymentRef,
            startDate,
            expiryDate,
            ctx?.user?.id ?? null,
            ctx?.user?.name ?? 'Developer',
            `Approved & enabled add-on: ${featureLabel}`,
            j({ ...meta, featureKey, featureLabel, requestId }),
          ]
        );
      }
    }

    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id,
         previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref,
         start_date, expiry_date, performed_by, performed_by_name, notes, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::timestamptz, ?::timestamptz, ?, ?, ?, ?::jsonb)`,
      [
        newId('subh'),
        existing.id,
        tenantId,
        existing.customerUserId ?? null,
        decision === 'approve' ? 'addon_purchase_approved' : 'addon_purchase_rejected',
        existing.planId,
        existing.planId,
        existing.status,
        existing.status,
        cycle,
        amountMinor,
        decision === 'approve' ? 'paid' : 'failed',
        paymentRef,
        decision === 'approve' ? startDate : null,
        decision === 'approve' ? expiryDate : null,
        ctx?.user?.id ?? null,
        ctx?.user?.name ?? 'Developer',
        decision === 'approve'
          ? `Approved & enabled add-on: ${featureLabel}`
          : `Rejected add-on request: ${featureLabel}`,
        j({ ...meta, featureKey, featureLabel, requestId }),
      ]
    );
  });

  invalidateSubscriptionCache(tenantId);
  return getTenantSubscription(masterDb, tenantId, { skipCache: true, includeHistory: true });
}





export async function rechargeFeatureAddonByAdmin(
  masterDb: DB,
  ctx: any,
  tenantId: string,
  body: {
    requestId?: string;
    featureKey: string;
    billingCycle?: 'monthly' | 'yearly' | 'custom' | string;
    startDate?: string | null;
    expiryDate?: string | null;
    paymentStatus?: 'paid' | 'pending' | 'failed' | 'trial' | 'waived' | 'expired' | string;
    amountMinor?: number;
    paymentRef?: string | null;
    notes?: string | null;
  }
): Promise<CustomerSubscription> {
  const featureKey = String(body.featureKey || '').trim();
  const featureDef = PLAN_FEATURES.find((f) => f.key === featureKey);
  if (!featureDef) throw bad('Invalid add-on feature key.', 'VALIDATION');

  const existing = await getTenantSubscription(masterDb, tenantId, { skipCache: true });

  const rawCycle = String(body.billingCycle || 'monthly').toLowerCase();
  const billingCycle: 'monthly' | 'yearly' | 'custom' =
    rawCycle === 'yearly' ? 'yearly' : rawCycle === 'custom' ? 'custom' : 'monthly';

  const rawPaymentStatus = String(body.paymentStatus || 'paid').toLowerCase();
  const paymentStatus = ['paid', 'pending', 'failed', 'trial', 'waived', 'expired'].includes(rawPaymentStatus)
    ? rawPaymentStatus
    : 'paid';

  const now = new Date();
  const startDt = body.startDate ? new Date(body.startDate) : now;
  const validStart = Number.isNaN(startDt.getTime()) ? now : startDt;

  let expiryDt: Date;
  if (body.expiryDate) {
    const parsedExp = new Date(body.expiryDate);
    expiryDt = Number.isNaN(parsedExp.getTime())
      ? new Date(validStart.getTime() + (billingCycle === 'yearly' ? 365 : 30) * 86_400_000)
      : parsedExp;
  } else {
    expiryDt = new Date(validStart.getTime() + (billingCycle === 'yearly' ? 365 : 30) * 86_400_000);
  }

  const isExpiringOrDisabling =
    paymentStatus === 'expired' ||
    paymentStatus === 'failed' ||
    expiryDt.getTime() <= Date.now();

  const rowStatus =
    paymentStatus === 'expired'
      ? 'expired'
      : paymentStatus === 'failed'
        ? 'rejected'
        : paymentStatus === 'pending'
          ? 'pending'
          : 'approved';

  const unitMonthlyMinor = Math.max(0, Number(existing.addonPrices?.[featureKey] ?? 0));
  const defaultAmount =
    paymentStatus === 'trial' || paymentStatus === 'waived' || paymentStatus === 'expired'
      ? 0
      : billingCycle === 'yearly'
        ? unitMonthlyMinor * 12
        : unitMonthlyMinor;
  const amountMinor =
    body.amountMinor !== undefined && Number.isFinite(Number(body.amountMinor))
      ? Math.max(0, Math.round(Number(body.amountMinor)))
      : defaultAmount;

  const paymentRef = body.paymentRef ? String(body.paymentRef).trim() : null;
  const notes = body.notes
    ? String(body.notes).trim()
    : isExpiringOrDisabling
      ? `Add-on ${paymentStatus === 'failed' ? 'disabled' : 'expired'}: ${featureDef.label}`
      : `Add-on ${paymentStatus === 'trial' ? 'trial granted' : 'recharged'}: ${featureDef.label} (${billingCycle})`;

  const actorId = ctx?.user?.id ?? null;
  const actorName = ctx?.user?.name ?? 'Developer';

  await masterDb.tx(async (q) => {
    const startIso = validStart.toISOString();
    const expiryIso = expiryDt.toISOString();

    if (body.requestId) {
      const existingReq = await q.one<any>(
        `SELECT id FROM subscription_addon_requests WHERE id = ? AND tenant_id = ? LIMIT 1`,
        [body.requestId, tenantId]
      );
      if (existingReq) {
        await q.exec(
          `UPDATE subscription_addon_requests
           SET feature_key = ?,
               feature_label = ?,
               billing_cycle = ?,
               amount_minor = ?,
               status = ?,
               payment_status = ?,
               payment_ref = COALESCE(?, payment_ref),
               start_date = ?::timestamptz,
               expiry_date = ?::timestamptz,
               notes = ?,
               performed_by = ?,
               performed_by_name = ?,
               updated_at = now()
           WHERE id = ? AND tenant_id = ?`,
          [
            featureKey,
            featureDef.label,
            billingCycle,
            amountMinor,
            rowStatus,
            paymentStatus,
            paymentRef,
            startIso,
            expiryIso,
            notes,
            actorId,
            actorName,
            body.requestId,
            tenantId,
          ]
        );
      } else {
        await q.exec(
          `INSERT INTO subscription_addon_requests
            (id, tenant_id, subscription_id, feature_key, feature_label, billing_cycle, amount_minor,
             status, payment_status, payment_ref, start_date, expiry_date, notes, performed_by, performed_by_name, metadata)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::timestamptz, ?::timestamptz, ?, ?, ?, ?::jsonb)`,
          [
            body.requestId,
            tenantId,
            existing.id,
            featureKey,
            featureDef.label,
            billingCycle,
            amountMinor,
            rowStatus,
            paymentStatus,
            paymentRef,
            startIso,
            expiryIso,
            notes,
            actorId,
            actorName,
            j({ featureKey, featureLabel: featureDef.label, billingCycle, source: 'admin_recharge' }),
          ]
        );
      }
    } else {
      await q.exec(
        `INSERT INTO subscription_addon_requests
          (id, tenant_id, subscription_id, feature_key, feature_label, billing_cycle, amount_minor,
           status, payment_status, payment_ref, start_date, expiry_date, notes, performed_by, performed_by_name, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::timestamptz, ?::timestamptz, ?, ?, ?, ?::jsonb)`,
        [
          newId('adr'),
          tenantId,
          existing.id,
          featureKey,
          featureDef.label,
          billingCycle,
          amountMinor,
          rowStatus,
          paymentStatus,
          paymentRef,
          startIso,
          expiryIso,
          notes,
          actorId,
          actorName,
          j({ featureKey, featureLabel: featureDef.label, billingCycle, source: 'admin_recharge' }),
        ]
      );
    }

    // Clamp any overlapping active rows for (tenantId, featureKey) when expiring/disabling
    if (isExpiringOrDisabling) {
      await q.exec(
        `UPDATE subscription_addon_requests
         SET expiry_date = CASE WHEN expiry_date IS NULL OR expiry_date > ?::timestamptz THEN ?::timestamptz ELSE expiry_date END,
             status = CASE WHEN id = COALESCE(?, '') THEN status ELSE 'expired' END,
             updated_at = now()
         WHERE tenant_id = ? AND feature_key = ? AND status = 'approved'
           AND (expiry_date IS NULL OR expiry_date > ?::timestamptz)`,
        [expiryIso, expiryIso, body.requestId ?? null, tenantId, featureKey, expiryIso]
      );
    }

    // Remove [featureKey] from module_overrides so access is strictly governed by subscription_addon_requests.expiry_date > now()
    const nextOverrides: Record<string, boolean> = { ...(existing.moduleOverrides || {}) };
    if (featureKey in nextOverrides) {
      delete nextOverrides[featureKey];
      await q.exec(
        `UPDATE customer_subscriptions
         SET module_overrides = ?::jsonb, updated_at = now()
         WHERE tenant_id = ?`,
        [j(nextOverrides), tenantId]
      );
    }

    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id,
         previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref,
         start_date, expiry_date, performed_by, performed_by_name, notes, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::timestamptz, ?::timestamptz, ?, ?, ?, ?::jsonb)`,
      [
        newId('subh'),
        existing.id,
        tenantId,
        existing.customerUserId ?? null,
        isExpiringOrDisabling ? 'addon_expired' : 'addon_purchase_approved',
        existing.planId,
        existing.planId,
        existing.status,
        existing.status,
        billingCycle,
        amountMinor,
        paymentStatus,
        paymentRef,
        startIso,
        expiryIso,
        actorId,
        actorName,
        notes,
        j({
          featureKey,
          featureLabel: featureDef.label,
          requestId: body.requestId ?? null,
          source: 'admin_recharge',
        }),
      ]
    );
  });

  invalidateSubscriptionCache(tenantId);
  return getTenantSubscription(masterDb, tenantId, { skipCache: true, includeHistory: true });
}





export async function requestCustomerPlanChange(
  masterDb: DB,
  ctx: any,
  tenantId: string,
  body: any
): Promise<CustomerSubscription> {
  const existing = await getTenantSubscription(masterDb, tenantId, { skipCache: true });
  const requestedPlan = await resolvePlan(masterDb, body.planId || body.planCode || existing.planId);
  const reqCode = String(requestedPlan.code).toUpperCase();
  const reqProStores = reqCode === 'PRO' ? (Number(body.proStoreOption) === 5 ? 5 : 3) : null;
  const reqCycle = (body.billingCycle || 'monthly') as BillingCycle;
  const paymentRef = body.paymentRef ? String(body.paymentRef).trim() : null;
  const notes = body.notes ? String(body.notes).trim() : `Customer requested ${reqCode} (${reqCycle}) renewal/upgrade`;

  // Preserve current live access while recording pending upgrade/renewal request
  await masterDb.tx(async (q) => {
    await q.exec(
      `UPDATE customer_subscriptions
       SET requested_plan_id = ?, requested_pro_store_option = ?, requested_billing_cycle = ?,
           payment_ref = COALESCE(?, payment_ref), updated_at = now()
       WHERE tenant_id = ?`,
      [requestedPlan.id, reqProStores, reqCycle, paymentRef, tenantId]
    );

    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id, previous_status, new_status, billing_cycle, payment_status, payment_ref, performed_by, performed_by_name, notes)
       VALUES (?, ?, ?, ?, 'renewal_upgrade_requested', ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      [
        newId('subh'),
        existing.id,
        tenantId,
        ctx?.user?.id ?? null,
        existing.planId,
        requestedPlan.id,
        existing.status,
        existing.status,
        reqCycle,
        paymentRef,
        ctx?.user?.id ?? null,
        ctx?.user?.name ?? 'Customer Owner',
        notes,
      ]
    );
  });

  invalidateSubscriptionCache(tenantId);
  return getTenantSubscription(masterDb, tenantId, { skipCache: true, includeHistory: true });
}





export async function requestCustomerAddonPurchase(
  masterDb: DB,
  ctx: any,
  tenantId: string,
  body: any
): Promise<CustomerSubscription> {
  const featureKey = String(body.featureKey || '').trim();
  const featureDef = PLAN_FEATURES.find((f) => f.key === featureKey);
  if (!featureDef) throw bad('Invalid add-on feature key.', 'VALIDATION');

  const existing = await getTenantSubscription(masterDb, tenantId, { skipCache: true });
  if (existing.planCode === 'PREMIUM') {
    throw bad('All modules and features are already included free on the Premium plan.', 'VALIDATION');
  }
  if (existing.effectiveFeatures?.[featureKey]) {
    throw bad(`${featureDef.label} is already active on your plan.`, 'VALIDATION');
  }

  const cycle = body.billingCycle === 'yearly' ? 'yearly' : 'monthly';
  const unitPriceMinor = Math.max(0, Number(existing.addonPrices?.[featureKey] ?? 0));
  const amountMinor = cycle === 'yearly' ? unitPriceMinor * 12 : unitPriceMinor;
  const paymentRef = body.paymentRef ? String(body.paymentRef).trim() : null;
  const notes = body.notes
    ? String(body.notes).trim()
    : `Add-on purchase request: ${featureDef.label} (${cycle})`;

  const reqId = newId('adr');
  await masterDb.tx(async (q) => {
    await q.exec(
      `INSERT INTO subscription_addon_requests
        (id, tenant_id, subscription_id, feature_key, feature_label, billing_cycle, amount_minor,
         status, payment_status, payment_ref, notes, performed_by, performed_by_name, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?, ?, ?, ?, ?::jsonb)`,
      [
        reqId,
        tenantId,
        existing.id,
        featureKey,
        featureDef.label,
        cycle,
        amountMinor,
        paymentRef,
        notes,
        ctx?.user?.id ?? null,
        ctx?.user?.name ?? 'Customer Owner',
        j({
          featureKey,
          featureLabel: featureDef.label,
          unitPriceMinor,
          billingCycle: cycle,
          planCode: existing.planCode,
        }),
      ]
    );

    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id,
         previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref,
         performed_by, performed_by_name, notes, metadata)
       VALUES (?, ?, ?, ?, 'addon_purchase_requested', ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?::jsonb)`,
      [
        reqId,
        existing.id,
        tenantId,
        ctx?.user?.id ?? null,
        existing.planId,
        existing.planId,
        existing.status,
        existing.status,
        cycle,
        amountMinor,
        paymentRef,
        ctx?.user?.id ?? null,
        ctx?.user?.name ?? 'Customer Owner',
        notes,
        j({
          featureKey,
          featureLabel: featureDef.label,
          unitPriceMinor,
          billingCycle: cycle,
          planCode: existing.planCode,
        }),
      ]
    );
  });

  invalidateSubscriptionCache(tenantId);
  return getTenantSubscription(masterDb, tenantId, { skipCache: true, includeHistory: true });
}





export type TenantCapacityKind = 'branch' | 'manager' | 'cashier' | 'counter' | 'product';

export async function assertTenantCapacity(
  masterDb: DB,
  tenantDb: DB,
  tenantId: string,
  kind: TenantCapacityKind,
  opts: { branchId?: string | null; branchCode?: string | null; increment?: number } = {}
): Promise<void> {
  if (!tenantId || tenantId === DEVELOPER_PLATFORM_TENANT_ID) return;
  const sub = await getTenantSubscription(masterDb, tenantId);
  const inc = Math.max(1, opts.increment ?? 1);

  if (!sub.isAccessGranted) {
    throw forbidden(
      sub.isExpired
        ? 'Your plan or trial has expired. Please upgrade or renew your subscription.'
        : 'Your subscription is awaiting activation. Please check My Subscription.',
      'SUBSCRIPTION_REQUIRED'
    );
  }

  if (kind === 'branch') {
    const countRow = await tenantDb.one<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM branches WHERE tenant_id = ? AND deleted_at IS NULL`,
      [tenantId]
    );
    const current = Number(countRow?.c ?? 0);
    if (!sub.effectiveFeatures.multi_branch && current >= 1) {
      throw forbidden(
        'Multi-Branch Access is not enabled on your plan. Upgrade Plan to create additional branches.',
        'PLAN_UPGRADE_REQUIRED'
      );
    }
    const maxBranches = Number(sub.effectiveLimits.maxBranches ?? 1);
    if (maxBranches < 999 && current + inc > maxBranches) {
      throw forbidden(
        `Branch limit reached (${current}/${maxBranches}). Upgrade Plan to add more branches.`,
        'PLAN_LIMIT_REACHED'
      );
    }
    return;
  }

  if (kind === 'manager') {
    if (!sub.effectiveFeatures.multi_branch) {
      throw forbidden(
        'Multi-Branch Access is required to create Store Managers. Upgrade Plan to unlock Store Managers.',
        'PLAN_UPGRADE_REQUIRED'
      );
    }
    const maxManagers = Number(sub.effectiveLimits.maxManagers ?? 1);
    if (maxManagers < 999) {
      const countRow = await tenantDb.one<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM users WHERE tenant_id = ? AND role = 'manager' AND deleted_at IS NULL`,
        [tenantId]
      );
      const current = Number(countRow?.c ?? 0);
      if (current + inc > maxManagers) {
        throw forbidden(
          `Store Manager limit reached (${current}/${maxManagers}). Upgrade Plan to add more managers.`,
          'PLAN_LIMIT_REACHED'
        );
      }
    }
    return;
  }

  if (kind === 'cashier') {
    const maxCashiers = Number(sub.effectiveLimits.maxCashiers ?? 3);
    if (maxCashiers < 999) {
      let current = 0;
      if (opts.branchId || opts.branchCode) {
        const countRow = await tenantDb.one<{ c: number }>(
          `SELECT COUNT(*)::int AS c
           FROM users
           WHERE tenant_id = ? AND role = 'cashier' AND deleted_at IS NULL
             AND (branch_id = ? OR upper(assigned_location) = upper(?))`,
          [tenantId, opts.branchId || '', opts.branchCode || '']
        );
        current = Number(countRow?.c ?? 0);
      } else {
        const countRow = await tenantDb.one<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM users WHERE tenant_id = ? AND role = 'cashier' AND deleted_at IS NULL`,
          [tenantId]
        );
        current = Number(countRow?.c ?? 0);
      }
      if (current + inc > maxCashiers) {
        throw forbidden(
          `Cashier limit reached (${current}/${maxCashiers}). Upgrade Plan to add more cashiers.`,
          'PLAN_LIMIT_REACHED'
        );
      }
    }
    return;
  }

  if (kind === 'counter') {
    const maxCounters = Number(sub.effectiveLimits.maxCounters ?? 3);
    if (maxCounters < 999) {
      const countRow = opts.branchId
        ? await tenantDb.one<{ c: number }>(
            `SELECT COUNT(*)::int AS c
             FROM counters
             WHERE tenant_id = ? AND branch_id = ?
               AND upper(code) <> 'ADMIN-POS' AND upper(code) NOT LIKE '%-MGR'`,
            [tenantId, opts.branchId]
          )
        : await tenantDb.one<{ c: number }>(
            `SELECT COUNT(*)::int AS c
             FROM counters
             WHERE tenant_id = ?
               AND upper(code) <> 'ADMIN-POS' AND upper(code) NOT LIKE '%-MGR'`,
            [tenantId]
          );
      const current = Number(countRow?.c ?? 0);
      if (current + inc > maxCounters) {
        throw forbidden(
          `Counter limit reached (${current}/${maxCounters}). Upgrade Plan to add more counters.`,
          'PLAN_LIMIT_REACHED'
        );
      }
    }
    return;
  }

  if (kind === 'product') {
    if (!sub.effectiveFeatures.unlimited_products) {
      const maxProducts = Number(sub.effectiveLimits.maxProducts ?? 3000);
      if (maxProducts < 999999) {
        const countRow = await tenantDb.one<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM items WHERE tenant_id = ? AND active = true`,
          [tenantId]
        );
        const current = Number(countRow?.c ?? 0);
        if (current + inc > maxProducts) {
          throw forbidden(
            `Product DB limit reached (${current}/${maxProducts}). Upgrade Plan for Unlimited Products DB.`,
            'PLAN_LIMIT_REACHED'
          );
        }
      }
    }
  }
}
