import {
  DEFAULT_FEATURE_ADDON_PRICES_MINOR,
  PLAN_FEATURES,
} from '../../../shared/plans.ts';
import { requireUser } from '../auth.ts';
import { j, type DB, type Queryable } from '../db/index.ts';
import { DEVELOPER_PLATFORM_TENANT_ID, getActiveTenantPoolStats } from '../db/tenantManager.ts';
import { env } from '../env.ts';
import { bad, forbidden, HttpError, notFound, rateLimit, type Router } from '../http.ts';
import { newId, verifyWebhookSignature } from '../security.ts';
import { isNeonProvisioningConfigured } from '../services/neonService.ts';
import {
  createRazorpayGatewayOrder,
  fetchRazorpayOrderPayments,
} from '../services/platformRazorpayService.ts';
import {
  ensureDefaultPlans,
  ensureTenantSubscriptionRow,
  getTenantSubscription,
  invalidateSubscriptionCache,
  listPlans,
} from '../services/subscriptionService.ts';
import {
  backupCustomerDatabase,
  deleteTenantDatabase,
  listTenantBackups,
  listTenantProvisioningLogs,
  migrateSingleTenantDatabase,
  provisionTenantDatabase,
  type ProvisionResult,
} from '../services/tenantProvisioningService.ts';
import { assertDeveloper } from './subscriptions.ts';

function assertTenantOwnerOrDeveloper(
  user: { role: string; tenantId: string } | null,
  tenantId: string,
  message = 'Only the business owner can manage subscription billing for this tenant.'
) {
  if (!user) throw forbidden('Authentication required.');
  if (user.role === 'developer') return;
  if (user.role === 'owner' && user.tenantId === tenantId) return;
  throw forbidden(message, 'FORBIDDEN');
}

function assertCustomerOwnerOrDeveloper(user: { role: string; tenantId: string } | null) {
  if (!user) throw forbidden('Authentication required.');
  if (user.role === 'developer' || user.role === 'owner') return;
  throw forbidden('Only the business owner can manage subscription payments.', 'OWNER_REQUIRED');
}

function parseJsonObj(val: unknown): Record<string, any> {
  if (!val) return {};
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof val === 'object' ? (val as Record<string, any>) : {};
}

async function resolveAuthoritativeOrderPricing(
  db: DB,
  tenantId: string,
  input: {
    planCode?: unknown;
    billingCycle?: unknown;
    proStoreOption?: unknown;
    featureKey?: unknown;
  }
): Promise<{
  purchaseType: 'plan' | 'addon';
  planId: string;
  planCode: string;
  planName: string;
  proStoreOption: number | null;
  billingCycle: 'monthly' | 'yearly';
  amountMinor: number;
  durationDays: number;
  featureKey?: string;
  featureLabel?: string;
}> {
  await ensureDefaultPlans(db);
  const billingCycle: 'monthly' | 'yearly' =
    String(input.billingCycle || '').toLowerCase() === 'yearly' ? 'yearly' : 'monthly';

  const currentSub = await getTenantSubscription(db, tenantId, { skipCache: true }).catch(() => null);

  // Branch A: Add-on feature purchase
  const rawFeatureKey = typeof input.featureKey === 'string' ? input.featureKey.trim() : '';
  if (rawFeatureKey) {
    const featureDef = PLAN_FEATURES.find((f) => f.key === rawFeatureKey);
    if (!featureDef) {
      throw bad('Invalid add-on feature key.', 'INVALID_FEATURE_KEY');
    }
    if (currentSub && String(currentSub.planCode).toUpperCase() === 'PREMIUM') {
      throw bad('Premium Enterprise plan already includes all features.', 'ALREADY_INCLUDED');
    }
    if (currentSub && currentSub.isAccessGranted && currentSub.effectiveFeatures?.[rawFeatureKey]) {
      throw bad(`${featureDef.label} is already unlocked on your subscription.`, 'ALREADY_UNLOCKED');
    }

    const planRow = currentSub
      ? await db.one<any>(`SELECT * FROM subscription_plans WHERE id = ? OR code = ?`, [currentSub.planId, currentSub.planCode])
      : await db.one<any>(`SELECT * FROM subscription_plans WHERE code = 'STANDARD'`);
    if (!planRow) throw notFound('Subscription plan');

    const dbFeaturePrice = await db.one<{ monthlyPriceInr: number }>(
      `SELECT monthly_price_inr FROM platform_feature_prices WHERE feature_key = ?`,
      [rawFeatureKey]
    ).catch(() => undefined);

    const overrideMinor = currentSub?.addonPriceOverrides?.[rawFeatureKey];
    const planAddonMinor = currentSub?.addonPrices?.[rawFeatureKey];
    const monthlyMinor =
      typeof overrideMinor === 'number' && overrideMinor > 0
        ? Math.round(overrideMinor)
        : dbFeaturePrice?.monthlyPriceInr && dbFeaturePrice.monthlyPriceInr > 0
          ? Math.round(dbFeaturePrice.monthlyPriceInr * 100)
          : typeof planAddonMinor === 'number' && planAddonMinor > 0
            ? Math.round(planAddonMinor)
            : DEFAULT_FEATURE_ADDON_PRICES_MINOR[rawFeatureKey] ?? 19900;

    if (monthlyMinor <= 0) {
      throw bad('This add-on feature is not available for online purchase.', 'INVALID_ADDON_PRICE');
    }

    const amountMinor = billingCycle === 'yearly' ? monthlyMinor * 12 : monthlyMinor;

    return {
      purchaseType: 'addon',
      planId: planRow.id,
      planCode: String(planRow.code || 'STANDARD').toUpperCase(),
      planName: planRow.name || 'Standard Plan',
      proStoreOption: currentSub?.proStoreOption ?? null,
      billingCycle,
      amountMinor,
      durationDays: billingCycle === 'yearly' ? 365 : Number(planRow.durationDays ?? planRow.duration_days ?? 30),
      featureKey: featureDef.key,
      featureLabel: featureDef.label,
    };
  }

  // Branch B: Plan subscription / renewal / upgrade
  const requestedCode = String(input.planCode || currentSub?.planCode || 'STANDARD').trim().toUpperCase();
  const planRow = await db.one<any>(
    `SELECT * FROM subscription_plans WHERE upper(code) = ? AND active = TRUE`,
    [requestedCode]
  );
  if (!planRow) {
    throw bad(`Subscription plan '${requestedCode}' is not available.`, 'INVALID_PLAN');
  }

  const proStoreOption =
    requestedCode === 'PRO'
      ? Number(input.proStoreOption) === 5
        ? 5
        : 3
      : null;

  const monthlyMinor = Number(planRow.monthlyPriceMinor ?? planRow.monthly_price_minor ?? 0);
  const yearlyMinor = Number(planRow.yearlyPriceMinor ?? planRow.yearly_price_minor ?? 0);
  const amountMinor = billingCycle === 'yearly' ? yearlyMinor : monthlyMinor;
  if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
    throw bad('Selected plan billing cycle has no valid price configured.', 'INVALID_PLAN_PRICE');
  }

  return {
    purchaseType: 'plan',
    planId: planRow.id,
    planCode: requestedCode,
    planName: planRow.name,
    proStoreOption,
    billingCycle,
    amountMinor,
    durationDays: billingCycle === 'yearly' ? 365 : Number(planRow.durationDays ?? planRow.duration_days ?? 30),
  };
}

async function raceProvisioning(
  masterDb: DB,
  tenantId: string,
  actor?: { actorId?: string | null; actorName?: string | null }
): Promise<ProvisionResult | { tenantId: string; provisioningStatus: 'provisioning' }> {
  const provPromise = provisionTenantDatabase(masterDb, tenantId, {
    actorId: actor?.actorId ?? undefined,
    actorName: actor?.actorName ?? undefined,
  }).catch((err: any): ProvisionResult => ({
    tenantId,
    provisioningStatus: 'failed',
    databaseName: null,
    databaseHost: null,
    appliedMigrations: [],
    reusedExisting: false,
    error: err?.message || 'Provisioning failed',
  }));

  const timeoutPromise = new Promise<{ tenantId: string; provisioningStatus: 'provisioning' }>((resolve) => {
    setTimeout(() => resolve({ tenantId, provisioningStatus: 'provisioning' }), 400);
  });

  return Promise.race([provPromise, timeoutPromise]);
}

export async function markTenantPaymentVerifiedAndProvision(
  masterDb: DB,
  params: {
    orderId?: string;
    gatewayOrderId?: string;
    gatewayPaymentId: string;
    actorId?: string | null;
    actorName?: string | null;
    source: 'verify' | 'webhook' | 'reconcile';
    webhookEvent?: {
      eventId: string;
      eventType: string;
      payload: unknown;
    };
  }
) {
  const txResult = await masterDb.tx(async (q: Queryable) => {
    let order: any = null;
    if (params.gatewayOrderId) {
      order = await q.one<any>(
        `SELECT * FROM platform_payment_orders WHERE gateway_order_id = ? FOR UPDATE`,
        [params.gatewayOrderId]
      );
    }
    if (!order && params.orderId) {
      order = await q.one<any>(
        `SELECT * FROM platform_payment_orders WHERE (id = ? OR gateway_order_id = ?) FOR UPDATE`,
        [params.orderId, params.orderId]
      );
    }
    if (!order) {
      throw notFound('Payment order');
    }

    const tenantId = String(order.tenantId ?? order.tenant_id);

    if (params.webhookEvent) {
      const insertedEvt = await q.one<{ id: string }>(
        `INSERT INTO platform_payment_webhook_events (id, event_id, gateway, event_type, tenant_id, payload)
         VALUES (?, ?, 'razorpay', ?, ?, ?::jsonb)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING id`,
        [newId('pwe'), params.webhookEvent.eventId, params.webhookEvent.eventType, tenantId, j(params.webhookEvent.payload)]
      );
      if (!insertedEvt) {
        return { alreadyProcessed: true, deduplicated: true, tenantId, order };
      }
    }

    const orderStatus = String(order.status || 'created').toLowerCase();

    if (orderStatus === 'paid') {
      return { alreadyProcessed: true, deduplicated: false, tenantId, order };
    }

    let sub = await q.one<any>(
      `SELECT * FROM customer_subscriptions WHERE tenant_id = ? FOR UPDATE`,
      [tenantId]
    );
    if (!sub) {
      await ensureTenantSubscriptionRow(q, tenantId, {
        customerUserId: params.actorId ?? null,
        activatedBy: params.actorId ?? null,
        activatedByName: params.actorName ?? null,
        defaultPlanCode: String(order.planCode ?? order.plan_code ?? 'STANDARD'),
        proStoreOption: order.proStoreOption ?? order.pro_store_option ?? null,
        status: 'pending_payment',
        paymentStatus: 'pending',
        billingCycle: (order.billingCycle ?? order.billing_cycle ?? 'monthly') as any,
      });
      sub = await q.one<any>(
        `SELECT * FROM customer_subscriptions WHERE tenant_id = ? FOR UPDATE`,
        [tenantId]
      );
    }

    const meta = parseJsonObj(order.metadata);
    const amountMinor = Number(order.amountMinor ?? order.amount_minor ?? 0);
    const billingCycle = String(order.billingCycle ?? order.billing_cycle ?? 'monthly');
    const gatewayOrderId = String(order.gatewayOrderId ?? order.gateway_order_id ?? params.gatewayOrderId ?? '');

    if (meta.purchaseType === 'addon' && meta.featureKey) {
      const featureKey = String(meta.featureKey);
      const featureDef = PLAN_FEATURES.find((f) => f.key === featureKey);
      const featureLabel = String(meta.featureLabel || featureDef?.label || featureKey);

      const now = new Date();
      const durationDays = billingCycle === 'yearly' ? 365 : 30;
      const startIso = now.toISOString();
      const expiryIso = new Date(now.getTime() + durationDays * 86_400_000).toISOString();

      // Do NOT store paid time-limited add-ons in module_overrides: remove [featureKey] so expiry_date governs access
      const existingOverrides = parseJsonObj(sub.moduleOverrides ?? sub.module_overrides);
      if (featureKey in existingOverrides) {
        const nextOverrides = { ...existingOverrides };
        delete nextOverrides[featureKey];
        await q.exec(
          `UPDATE customer_subscriptions
           SET module_overrides = ?::jsonb,
               updated_at = now()
           WHERE tenant_id = ?`,
          [j(nextOverrides), tenantId]
        );
      }

      const updatedAddonReq = await q.one<{ id: string }>(
        `UPDATE subscription_addon_requests
         SET status = 'approved',
             payment_status = 'paid',
             payment_ref = ?,
             razorpay_order_id = COALESCE(?, razorpay_order_id),
             razorpay_payment_id = ?,
             start_date = COALESCE(start_date, ?::timestamptz),
             expiry_date = COALESCE(expiry_date, ?::timestamptz),
             performed_by = ?,
             performed_by_name = ?,
             updated_at = now()
         WHERE payment_order_id = ? AND tenant_id = ?
         RETURNING id`,
        [
          params.gatewayPaymentId,
          gatewayOrderId || null,
          params.gatewayPaymentId,
          startIso,
          expiryIso,
          params.actorId ?? null,
          params.actorName ?? 'Razorpay',
          order.id,
          tenantId,
        ]
      ).catch(() => undefined);

      if (!updatedAddonReq) {
        await q.exec(
          `INSERT INTO subscription_addon_requests
            (id, tenant_id, subscription_id, feature_key, feature_label, billing_cycle, amount_minor,
             status, payment_status, payment_ref, payment_order_id, razorpay_order_id, razorpay_payment_id,
             start_date, expiry_date, performed_by, performed_by_name, notes, metadata)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'approved', 'paid', ?, ?, ?, ?, ?::timestamptz, ?::timestamptz, ?, ?, ?, ?::jsonb)`,
          [
            newId('adr'),
            tenantId,
            sub.id,
            featureKey,
            featureLabel,
            billingCycle === 'yearly' ? 'yearly' : 'monthly',
            amountMinor,
            params.gatewayPaymentId,
            order.id,
            gatewayOrderId || null,
            params.gatewayPaymentId,
            startIso,
            expiryIso,
            params.actorId ?? null,
            params.actorName ?? 'Razorpay',
            `Add-on unlocked via Razorpay (${featureLabel})`,
            j({ featureKey, featureLabel, orderId: order.id, gatewayOrderId, gatewayPaymentId: params.gatewayPaymentId }),
          ]
        );
      }

      await q.exec(
        `UPDATE addon_requests
         SET status = 'approved', payment_ref = ?, updated_at = now()
         WHERE payment_order_id = ? AND tenant_id = ?`,
        [params.gatewayPaymentId, order.id, tenantId]
      );

      await q.exec(
        `UPDATE platform_payment_orders
         SET status = 'paid',
             gateway_payment_id = ?,
             payment_ref = ?,
             failure_reason = NULL,
             verified_at = now(),
             updated_at = now()
         WHERE id = ?`,
        [params.gatewayPaymentId, params.gatewayPaymentId, order.id]
      );

      await q.exec(
        `INSERT INTO subscription_history
          (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id,
           previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref,
           start_date, expiry_date, performed_by, performed_by_name, notes, metadata)
         VALUES (?, ?, ?, ?, 'addon_purchased', ?, ?, ?, ?, ?, ?, 'paid', ?, ?::timestamptz, ?::timestamptz, ?, ?, ?, ?::jsonb)`,
        [
          newId('sh'),
          sub.id,
          tenantId,
          sub.customerUserId ?? sub.customer_user_id ?? null,
          sub.planId ?? sub.plan_id,
          sub.planId ?? sub.plan_id,
          sub.status,
          sub.status,
          billingCycle,
          amountMinor,
          params.gatewayPaymentId,
          startIso,
          expiryIso,
          params.actorId ?? null,
          params.actorName ?? 'Razorpay',
          `Add-on unlocked via Razorpay (${featureLabel})`,
          j({
            featureKey,
            featureLabel,
            orderId: order.id,
            gatewayOrderId,
            gatewayPaymentId: params.gatewayPaymentId,
            source: params.source,
          }),
        ]
      );

      return { alreadyProcessed: false, deduplicated: false, tenantId, order };
    }

    // Plan subscription payment (registration, trial conversion, renewal, upgrade, reactivation)
    const planId = order.planId ?? order.plan_id;
    const planCode = String(order.planCode ?? order.plan_code ?? 'STANDARD').toUpperCase();
    const plan = await q.one<any>(
      `SELECT * FROM subscription_plans WHERE id = ? OR upper(code) = ?`,
      [planId || '', planCode]
    );
    if (!plan) throw notFound('Subscription plan');

    const proStoreOption =
      String(plan.code).toUpperCase() === 'PRO'
        ? Number(order.proStoreOption ?? order.pro_store_option) === 5
          ? 5
          : 3
        : null;

    const now = new Date();
    const durationDays =
      billingCycle === 'yearly' ? 365 : Math.max(1, Number(plan.durationDays ?? plan.duration_days ?? 30));

    const prevPlanId = sub.planId ?? sub.plan_id;
    const prevProOpt = sub.proStoreOption ?? sub.pro_store_option ?? null;
    const prevExpiryRaw = sub.expiryDate ?? sub.expiry_date;
    const prevExpiry = prevExpiryRaw ? new Date(prevExpiryRaw) : null;
    const isSamePlan =
      String(prevPlanId) === String(plan.id) &&
      (String(plan.code).toUpperCase() !== 'PRO' || Number(prevProOpt || 3) === Number(proStoreOption || 3));
    const isCurrentlyActivePaid =
      sub.status === 'active' &&
      (sub.paymentStatus ?? sub.payment_status) === 'paid' &&
      prevExpiry &&
      !Number.isNaN(prevExpiry.getTime()) &&
      prevExpiry.getTime() > now.getTime();

    if (!isSamePlan && isCurrentlyActivePaid && prevExpiry) {
      // Plan Upgrade while active subscription exists: preserve existing active plan & schedule upgrade
      const lastScheduled = await q.one<any>(
        `SELECT scheduled_expiry_date FROM scheduled_subscriptions
         WHERE tenant_id = ? AND status = 'scheduled'
         ORDER BY scheduled_expiry_date DESC
         LIMIT 1 FOR UPDATE`,
        [tenantId]
      );

      const anchorExpiryRaw = lastScheduled?.scheduledExpiryDate ?? lastScheduled?.scheduled_expiry_date;
      const anchorExpiry = anchorExpiryRaw ? new Date(anchorExpiryRaw) : prevExpiry;
      const validAnchor = Number.isNaN(anchorExpiry.getTime()) ? prevExpiry : anchorExpiry;

      const scheduledStart = new Date(validAnchor.getTime() + 86_400_000);
      const scheduledExpiry = new Date(scheduledStart.getTime() + durationDays * 86_400_000);
      const schedId = newId('ss');

      await q.exec(
        `INSERT INTO scheduled_subscriptions
          (id, tenant_id, subscription_id, plan_id, plan_code, plan_name, pro_store_option,
           billing_cycle, duration_days, amount_minor, payment_status, payment_ref, order_id,
           purchase_date, scheduled_start_date, scheduled_expiry_date, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?, ?::timestamptz, ?::timestamptz, ?::timestamptz, 'scheduled')`,
        [
          schedId,
          tenantId,
          sub.id,
          plan.id,
          String(plan.code).toUpperCase(),
          plan.name,
          proStoreOption,
          billingCycle,
          durationDays,
          amountMinor,
          params.gatewayPaymentId,
          order.id,
          now.toISOString(),
          scheduledStart.toISOString(),
          scheduledExpiry.toISOString(),
        ]
      );

      await q.exec(
        `UPDATE platform_payment_orders
         SET status = 'paid',
             gateway_payment_id = ?,
             payment_ref = ?,
             failure_reason = NULL,
             verified_at = now(),
             updated_at = now()
         WHERE id = ?`,
        [params.gatewayPaymentId, params.gatewayPaymentId, order.id]
      );

      await q.exec(
        `INSERT INTO subscription_history
          (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id,
           previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref,
           start_date, expiry_date, performed_by, performed_by_name, notes, metadata)
         VALUES (?, ?, ?, ?, 'upgrade_scheduled', ?, ?, ?, 'scheduled', ?, ?, 'paid', ?, ?::timestamptz, ?::timestamptz, ?, ?, ?, ?::jsonb)`,
        [
          newId('sh'),
          sub.id,
          tenantId,
          sub.customerUserId ?? sub.customer_user_id ?? null,
          prevPlanId,
          plan.id,
          sub.status,
          billingCycle,
          amountMinor,
          params.gatewayPaymentId,
          scheduledStart.toISOString(),
          scheduledExpiry.toISOString(),
          params.actorId ?? null,
          params.actorName ?? 'Razorpay',
          `Upgrade to ${String(plan.code).toUpperCase()} scheduled to activate after current plan expires`,
          j({
            scheduledSubscriptionId: schedId,
            orderId: order.id,
            gatewayOrderId,
            gatewayPaymentId: params.gatewayPaymentId,
            source: params.source,
            proStoreOption,
          }),
        ]
      );

      return { alreadyProcessed: false, deduplicated: false, tenantId, order };
    }

    let startDate: Date;
    let expiryDate: Date;
    let historyAction: string;

    if (isSamePlan && isCurrentlyActivePaid && prevExpiry) {
      startDate = new Date(sub.startDate ?? sub.start_date ?? now.toISOString());
      expiryDate = new Date(prevExpiry.getTime() + durationDays * 86_400_000);
      historyAction = 'renewed';

      // Shift any queued scheduled upgrades forward so no days are lost and no periods overlap
      const shiftMs = durationDays * 86_400_000;
      const queuedUpgrades = await q.query<any>(
        `SELECT id, scheduled_start_date, scheduled_expiry_date FROM scheduled_subscriptions
         WHERE tenant_id = ? AND status = 'scheduled'
         ORDER BY scheduled_start_date ASC FOR UPDATE`,
        [tenantId]
      ).catch(() => [] as any[]);
      for (const qu of queuedUpgrades) {
        const qs = new Date(new Date(qu.scheduledStartDate ?? qu.scheduled_start_date).getTime() + shiftMs);
        const qe = new Date(new Date(qu.scheduledExpiryDate ?? qu.scheduled_expiry_date).getTime() + shiftMs);
        await q.exec(
          `UPDATE scheduled_subscriptions
           SET scheduled_start_date = ?::timestamptz, scheduled_expiry_date = ?::timestamptz, updated_at = now()
           WHERE id = ?`,
          [qs.toISOString(), qe.toISOString(), qu.id]
        );
      }
    } else {
      startDate = now;
      expiryDate = new Date(now.getTime() + durationDays * 86_400_000);
      historyAction =
        sub.status === 'trial'
          ? 'trial_converted'
          : String(prevPlanId) !== String(plan.id)
            ? 'upgraded'
            : 'payment_verified';
    }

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
           requested_plan_id = NULL,
           requested_pro_store_option = NULL,
           requested_billing_cycle = NULL,
           activated_by = COALESCE(?, activated_by),
           activated_by_name = COALESCE(?, activated_by_name),
           activated_at = now(),
           updated_at = now()
       WHERE tenant_id = ?`,
      [
        plan.id,
        proStoreOption,
        billingCycle,
        startDate.toISOString(),
        expiryDate.toISOString(),
        amountMinor,
        params.gatewayPaymentId,
        params.actorId ?? null,
        params.actorName ?? null,
        tenantId,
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
      [String(plan.code).toLowerCase(), String(plan.code).toUpperCase(), proStoreOption, tenantId]
    );

    await q.exec(
      `UPDATE platform_payment_orders
       SET status = 'paid',
           gateway_payment_id = ?,
           payment_ref = ?,
           failure_reason = NULL,
           verified_at = now(),
           updated_at = now()
       WHERE id = ?`,
      [params.gatewayPaymentId, params.gatewayPaymentId, order.id]
    );

    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id,
         previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref,
         start_date, expiry_date, performed_by, performed_by_name, notes, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, 'paid', ?, ?, ?, ?, ?, ?, ?::jsonb)`,
      [
        newId('sh'),
        sub.id,
        tenantId,
        sub.customerUserId ?? sub.customer_user_id ?? null,
        historyAction,
        prevPlanId,
        plan.id,
        sub.status,
        billingCycle,
        amountMinor,
        params.gatewayPaymentId,
        startDate.toISOString(),
        expiryDate.toISOString(),
        params.actorId ?? null,
        params.actorName ?? 'Razorpay',
        `Verified via Razorpay (${params.source})`,
        j({
          orderId: order.id,
          gatewayOrderId,
          gatewayPaymentId: params.gatewayPaymentId,
          source: params.source,
          proStoreOption,
        }),
      ]
    );

    return { alreadyProcessed: false, deduplicated: false, tenantId, order };
  });

  if (txResult.deduplicated) {
    return {
      alreadyProcessed: true,
      deduplicated: true,
      provisioning: null,
      subscription: null,
    };
  }

  invalidateSubscriptionCache(txResult.tenantId);

  const provisioning = await raceProvisioning(masterDb, txResult.tenantId, {
    actorId: params.actorId,
    actorName: params.actorName,
  });

  const subscription = await getTenantSubscription(masterDb, txResult.tenantId, {
    skipCache: true,
    includeHistory: true,
  });

  return {
    alreadyProcessed: txResult.alreadyProcessed,
    deduplicated: false,
    provisioning,
    subscription,
  };
}

export function registerTenantBilling(r: Router) {
  // Public plans catalog (alias matching reusable architecture contract)
  r.get('/api/plans/public', async (ctx) => ({
    success: true,
    plans: await listPlans(ctx.masterDb, false),
  }));

  // 1. Create Razorpay Order (Server-authoritative pricing)
  r.post('/api/billing/subscription/create-order', requireUser, async (ctx) => {
    assertCustomerOwnerOrDeveloper(ctx.user);
    const tenantId = ctx.user!.tenantId;
    rateLimit(`rzp-order:${tenantId}`, 30, 15 * 60_000);

    const body = ctx.body ?? {};

    const pricing = await resolveAuthoritativeOrderPricing(ctx.masterDb, tenantId, {
      planCode: body.planCode,
      billingCycle: body.billingCycle,
      proStoreOption: body.proStoreOption,
      featureKey: body.featureKey,
    });

    const internalOrderId = newId('po');
    const receipt = `${internalOrderId}`.slice(0, 40);
    const gwOrder = await createRazorpayGatewayOrder({
      amountMinor: pricing.amountMinor,
      currency: 'INR',
      receipt,
      notes: {
        tenantId,
        internalOrderId,
        planCode: pricing.planCode,
        billingCycle: pricing.billingCycle,
        purchaseType: pricing.purchaseType,
        ...(pricing.featureKey ? { featureKey: pricing.featureKey } : {}),
      },
    });

    const sub = await ctx.masterDb.one<{ id: string }>(
      `SELECT id FROM customer_subscriptions WHERE tenant_id = ?`,
      [tenantId]
    );

    const metadata = {
      purchaseType: pricing.purchaseType,
      ...(pricing.featureKey ? { featureKey: pricing.featureKey, featureLabel: pricing.featureLabel } : {}),
    };

    await ctx.masterDb.exec(
      `INSERT INTO platform_payment_orders
        (id, tenant_id, subscription_id, plan_id, plan_code, pro_store_option, billing_cycle,
         amount_minor, currency, status, provider, gateway, gateway_order_id, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'INR', 'created', 'razorpay', 'razorpay', ?, ?::jsonb)`,
      [
        internalOrderId,
        tenantId,
        sub?.id ?? null,
        pricing.planId,
        pricing.planCode,
        pricing.proStoreOption,
        pricing.billingCycle,
        pricing.amountMinor,
        gwOrder.id,
        j(metadata),
      ]
    );

    if (pricing.purchaseType === 'addon' && pricing.featureKey) {
      await ctx.masterDb.exec(
        `INSERT INTO subscription_addon_requests
          (id, tenant_id, subscription_id, feature_key, feature_label, billing_cycle, amount_minor,
           status, payment_status, payment_order_id, razorpay_order_id, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?, ?, ?::jsonb)`,
        [
          newId('adr'),
          tenantId,
          sub?.id ?? null,
          pricing.featureKey,
          pricing.featureLabel ?? pricing.featureKey,
          pricing.billingCycle,
          pricing.amountMinor,
          internalOrderId,
          gwOrder.id,
          j(metadata),
        ]
      );
      await ctx.masterDb.exec(
        `INSERT INTO addon_requests (id, tenant_id, feature_key, billing_cycle, amount_minor, status, payment_order_id)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
        [newId('adr'), tenantId, pricing.featureKey, pricing.billingCycle, pricing.amountMinor, internalOrderId]
      );
    }

    return {
      success: true,
      orderId: internalOrderId,
      gatewayOrderId: gwOrder.id,
      gateway: 'razorpay',
      keyId: env.platformRazorpayKeyId,
      amountMinor: pricing.amountMinor,
      currency: 'INR',
      planCode: pricing.planCode,
      proStoreOption: pricing.proStoreOption,
      billingCycle: pricing.billingCycle,
      ...(pricing.featureKey ? { featureKey: pricing.featureKey, featureLabel: pricing.featureLabel } : {}),
    };
  });

  // 2. Verify Checkout Signature & Activate Subscription
  r.post('/api/billing/subscription/verify-payment', requireUser, async (ctx) => {
    assertCustomerOwnerOrDeveloper(ctx.user);
    const body = ctx.body ?? {};
    const razorpayOrderId = String(body.razorpay_order_id || '').trim();
    const razorpayPaymentId = String(body.razorpay_payment_id || '').trim();
    const razorpaySignature = String(body.razorpay_signature || '').trim();
    const orderId = body.orderId ? String(body.orderId).trim() : undefined;

    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      throw bad('Missing Razorpay payment verification parameters.', 'MISSING_PAYMENT_PARAMS');
    }

    if (!env.platformRazorpayKeySecret) {
      throw new HttpError(503, 'PAYMENT_GATEWAY_NOT_CONFIGURED', 'Platform Razorpay secret is not configured.');
    }

    const orderRow = await ctx.masterDb.one<any>(
      `SELECT id, tenant_id, gateway_order_id FROM platform_payment_orders WHERE gateway_order_id = ? OR id = ?`,
      [razorpayOrderId, orderId || razorpayOrderId]
    );
    if (!orderRow) throw notFound('Payment order');
    assertTenantOwnerOrDeveloper(ctx.user, String(orderRow.tenantId ?? orderRow.tenant_id));

    const expectedPayload = `${razorpayOrderId}|${razorpayPaymentId}`;
    const isValid = verifyWebhookSignature(expectedPayload, razorpaySignature, env.platformRazorpayKeySecret);
    if (!isValid) {
      throw forbidden('Invalid payment signature.', 'INVALID_PAYMENT_SIGNATURE');
    }

    const result = await markTenantPaymentVerifiedAndProvision(ctx.masterDb, {
      orderId: orderRow.id,
      gatewayOrderId: razorpayOrderId,
      gatewayPaymentId: razorpayPaymentId,
      actorId: ctx.user!.id,
      actorName: ctx.user!.name,
      source: 'verify',
    });

    return {
      success: true,
      alreadyProcessed: result.alreadyProcessed,
      provisioning: result.provisioning,
      subscription: result.subscription,
    };
  });

  // 3. Get Order Status + Self-Healing Razorpay Reconciliation
  r.get('/api/billing/subscription/order/:orderId', requireUser, async (ctx) => {
    assertCustomerOwnerOrDeveloper(ctx.user);
    const orderIdParam = String(ctx.params.orderId || '').trim();
    if (!orderIdParam) throw bad('Order ID is required.');

    let order = await ctx.masterDb.one<any>(
      `SELECT * FROM platform_payment_orders WHERE id = ? OR gateway_order_id = ?`,
      [orderIdParam, orderIdParam]
    );
    if (!order) throw notFound('Payment order');

    const tenantId = String(order.tenantId ?? order.tenant_id);
    assertTenantOwnerOrDeveloper(ctx.user, tenantId);

    const gatewayOrderId = order.gatewayOrderId ?? order.gateway_order_id ?? null;
    let currentStatus = String(order.status || 'created').toLowerCase();

    // Self-heal: if still created/pending/failed, check Razorpay Orders->Payments API for captured payment
    if (currentStatus !== 'paid' && gatewayOrderId && env.platformRazorpayKeyId && env.platformRazorpayKeySecret) {
      try {
        const payments = await fetchRazorpayOrderPayments(gatewayOrderId);
        const captured = payments.find((p) => p.status === 'captured');
        if (captured) {
          const reconciled = await markTenantPaymentVerifiedAndProvision(ctx.masterDb, {
            orderId: order.id,
            gatewayOrderId,
            gatewayPaymentId: captured.id,
            actorId: ctx.user!.id,
            actorName: ctx.user!.name,
            source: 'reconcile',
          });
          const tenantRow = await ctx.masterDb.one<any>(
            `SELECT provisioning_status FROM tenants WHERE id = ?`,
            [tenantId]
          );
          order = await ctx.masterDb.one<any>(`SELECT * FROM platform_payment_orders WHERE id = ?`, [order.id]);
          return {
            success: true,
            orderId: order.id,
            gatewayOrderId,
            gateway: order.gateway || 'razorpay',
            status: 'paid',
            planCode: order.planCode ?? order.plan_code,
            proStoreOption: order.proStoreOption ?? order.pro_store_option ?? null,
            billingCycle: order.billingCycle ?? order.billing_cycle,
            amountMinor: Number(order.amountMinor ?? order.amount_minor ?? 0),
            currency: order.currency || 'INR',
            paymentVerified: true,
            failureReason: null,
            verifiedAt: order.verifiedAt ?? order.verified_at ?? new Date().toISOString(),
            createdAt: order.createdAt ?? order.created_at,
            provisioningStatus: tenantRow?.provisioningStatus ?? tenantRow?.provisioning_status ?? 'shared',
            subscription: reconciled.subscription,
          };
        }

        const latestFailed = payments.find((p) => p.status === 'failed');
        if (latestFailed && currentStatus !== 'failed') {
          const reason = latestFailed.error_description || latestFailed.error_reason || 'Payment failed';
          await ctx.masterDb.exec(
            `UPDATE platform_payment_orders
             SET failure_reason = ?, updated_at = now()
             WHERE id = ? AND status <> 'paid'`,
            [reason, order.id]
          );
          order.failure_reason = reason;
        }
      } catch {
        // Non-fatal reconciliation error: return current DB state
      }
    }

    const tenantRow = await ctx.masterDb.one<any>(
      `SELECT provisioning_status FROM tenants WHERE id = ?`,
      [tenantId]
    );
    const subscription =
      currentStatus === 'paid'
        ? await getTenantSubscription(ctx.masterDb, tenantId, { skipCache: true }).catch(() => null)
        : undefined;

    return {
      success: true,
      orderId: order.id,
      gatewayOrderId,
      gateway: order.gateway || 'razorpay',
      status: currentStatus,
      planCode: order.planCode ?? order.plan_code,
      proStoreOption: order.proStoreOption ?? order.pro_store_option ?? null,
      billingCycle: order.billingCycle ?? order.billing_cycle,
      amountMinor: Number(order.amountMinor ?? order.amount_minor ?? 0),
      currency: order.currency || 'INR',
      paymentVerified: currentStatus === 'paid',
      failureReason: order.failureReason ?? order.failure_reason ?? null,
      verifiedAt: order.verifiedAt ?? order.verified_at ?? null,
      createdAt: order.createdAt ?? order.created_at,
      provisioningStatus: tenantRow?.provisioningStatus ?? tenantRow?.provisioning_status ?? 'shared',
      ...(subscription ? { subscription } : {}),
    };
  });

  // 4. Provisioning Status & Retry Without Recharging
  r.get('/api/billing/subscription/provisioning-status', requireUser, async (ctx) => {
    assertCustomerOwnerOrDeveloper(ctx.user);
    const tenantId = ctx.user!.tenantId;
    const tenantRow = await ctx.masterDb.one<any>(
      `SELECT provisioning_status, provisioning_error, provisioned_at FROM tenants WHERE id = ?`,
      [tenantId]
    );
    const subscription = await getTenantSubscription(ctx.masterDb, tenantId, { skipCache: true }).catch(() => null);
    return {
      success: true,
      provisioningStatus: tenantRow?.provisioningStatus ?? tenantRow?.provisioning_status ?? 'shared',
      provisioningError: tenantRow?.provisioningError ?? tenantRow?.provisioning_error ?? null,
      provisionedAt: tenantRow?.provisionedAt ?? tenantRow?.provisioned_at ?? null,
      subscription,
    };
  });

  r.post('/api/billing/subscription/retry-provisioning', requireUser, async (ctx) => {
    assertCustomerOwnerOrDeveloper(ctx.user);
    const tenantId = ctx.user!.tenantId;
    const sub = await ctx.masterDb.one<any>(
      `SELECT status, payment_status FROM customer_subscriptions WHERE tenant_id = ?`,
      [tenantId]
    );
    const paidOrTrial =
      sub &&
      ((sub.paymentStatus ?? sub.payment_status) === 'paid' ||
        (sub.paymentStatus ?? sub.payment_status) === 'waived' ||
        sub.status === 'active' ||
        sub.status === 'payment_verified' ||
        sub.status === 'provisioning' ||
        sub.status === 'provisioning_failed');
    if (!paidOrTrial) {
      throw forbidden('Provisioning retry is only available after payment verification.', 'PAYMENT_REQUIRED');
    }

    const provisioning = await provisionTenantDatabase(ctx.masterDb, tenantId, {
      forceRetry: true,
      actorId: ctx.user!.id,
      actorName: ctx.user!.name,
    });
    invalidateSubscriptionCache(tenantId);
    const subscription = await getTenantSubscription(ctx.masterDb, tenantId, {
      skipCache: true,
      includeHistory: true,
    });
    return {
      success: provisioning.provisioningStatus === 'active' || provisioning.provisioningStatus === 'shared',
      provisioning,
      subscription,
    };
  });

  // 5. Platform Razorpay Webhook Receiver (Raw body signature + Event deduplication)
  r.post('/api/webhooks/platform/razorpay', async (ctx) => {
    if (!env.platformRazorpayWebhookSecret) {
      throw new HttpError(
        503,
        'WEBHOOK_NOT_CONFIGURED',
        'Platform Razorpay webhook secret is not configured.'
      );
    }

    const signature = ctx.req.headers['x-razorpay-signature'] as string | undefined;
    const rawBody = ctx.raw;
    if (!rawBody || !verifyWebhookSignature(rawBody, signature, env.platformRazorpayWebhookSecret)) {
      throw forbidden('Invalid Razorpay webhook signature.', 'INVALID_WEBHOOK_SIGNATURE');
    }

    const event = ctx.body ?? {};
    const eventType = String(event.event || 'unknown');
    const headerEventId = ctx.req.headers['x-razorpay-event-id'];
    const rawEventId =
      (typeof headerEventId === 'string' && headerEventId.trim()) ||
      event.id ||
      event.event_id ||
      `${eventType}:${event?.payload?.payment?.entity?.id || event?.payload?.order?.entity?.id || event?.payload?.refund?.entity?.id || Date.now()}`;
    const eventId = String(rawEventId);

    const existingEvent = await ctx.masterDb.one<{ id: string }>(
      `SELECT id FROM platform_payment_webhook_events WHERE event_id = ?`,
      [eventId]
    );
    if (existingEvent) {
      return { status: 'ok', deduplicated: true };
    }

    const paymentEntity = event?.payload?.payment?.entity;
    const orderEntity = event?.payload?.order?.entity;
    const refundEntity = event?.payload?.refund?.entity;

    const gatewayOrderId =
      paymentEntity?.order_id ||
      orderEntity?.id ||
      refundEntity?.notes?.order_id ||
      null;
    const gatewayPaymentId =
      paymentEntity?.id ||
      refundEntity?.payment_id ||
      null;

    if (eventType === 'payment.captured' || eventType === 'order.paid') {
      if (!gatewayOrderId) {
        return { status: 'ok', ignored: true };
      }
      const order = await ctx.masterDb.one<any>(
        `SELECT id, tenant_id FROM platform_payment_orders WHERE gateway_order_id = ?`,
        [gatewayOrderId]
      );
      if (!order) {
        return { status: 'ok', ignored: true };
      }

      const res = await markTenantPaymentVerifiedAndProvision(ctx.masterDb, {
        orderId: order.id,
        gatewayOrderId,
        gatewayPaymentId: String(gatewayPaymentId || gatewayOrderId),
        actorName: 'Razorpay Webhook',
        source: 'webhook',
        webhookEvent: { eventId, eventType, payload: event },
      });
      if (res.deduplicated) {
        return { status: 'ok', deduplicated: true };
      }
      return { status: 'ok', processed: !res.alreadyProcessed, alreadyProcessed: res.alreadyProcessed };
    }

    if (eventType === 'payment.failed') {
      if (!gatewayOrderId) return { status: 'ok', ignored: true };
      const txOut = await ctx.masterDb.tx(async (q: Queryable) => {
        const order = await q.one<any>(
          `SELECT id, tenant_id, status, amount_minor, billing_cycle FROM platform_payment_orders WHERE gateway_order_id = ? FOR UPDATE`,
          [gatewayOrderId]
        );
        if (!order) return { ignored: true };

        const tenantId = String(order.tenantId ?? order.tenant_id);
        const insertedEvt = await q.one<{ id: string }>(
          `INSERT INTO platform_payment_webhook_events (id, event_id, gateway, event_type, tenant_id, payload)
           VALUES (?, ?, 'razorpay', ?, ?, ?::jsonb)
           ON CONFLICT (event_id) DO NOTHING
           RETURNING id`,
          [newId('pwe'), eventId, eventType, tenantId, j(event)]
        );
        if (!insertedEvt) return { deduplicated: true };

        if (String(order.status).toLowerCase() !== 'paid') {
          const reason =
            paymentEntity?.error_description ||
            paymentEntity?.error_reason ||
            'Payment failed at gateway';
          await q.exec(
            `UPDATE platform_payment_orders
             SET status = 'failed', failure_reason = ?, gateway_payment_id = COALESCE(?, gateway_payment_id), updated_at = now()
             WHERE id = ? AND status <> 'paid'`,
            [reason, gatewayPaymentId, order.id]
          );
          const sub = await q.one<any>(
            `SELECT id, plan_id, status, start_date, expiry_date FROM customer_subscriptions WHERE tenant_id = ?`,
            [tenantId]
          );
          if (sub) {
            await q.exec(
              `INSERT INTO subscription_history
                (id, subscription_id, tenant_id, action, previous_plan_id, new_plan_id,
                 previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref,
                 start_date, expiry_date, performed_by_name, notes, metadata)
               VALUES (?, ?, ?, 'payment_failed', ?, ?, ?, ?, ?, ?, 'failed', ?, ?, ?, 'Razorpay Webhook', ?, ?::jsonb)`,
              [
                newId('sh'),
                sub.id,
                tenantId,
                sub.planId ?? sub.plan_id,
                sub.planId ?? sub.plan_id,
                sub.status,
                sub.status,
                order.billingCycle ?? order.billing_cycle ?? 'monthly',
                Number(order.amountMinor ?? order.amount_minor ?? 0),
                gatewayPaymentId,
                sub.startDate ?? sub.start_date,
                sub.expiryDate ?? sub.expiry_date,
                reason,
                j({ orderId: order.id, gatewayOrderId, gatewayPaymentId, eventId }),
              ]
            );
          }
        }
        return { processed: true };
      });
      if (txOut.ignored) return { status: 'ok', ignored: true };
      if (txOut.deduplicated) return { status: 'ok', deduplicated: true };
      return { status: 'ok', processed: true };
    }

    if (eventType === 'refund.processed' || eventType === 'refund.created') {
      // Never delete tenant business data or activate/mark unpaid orders paid on refund; record audit event for review.
      const txOut = await ctx.masterDb.tx(async (q: Queryable) => {
        let order: any = null;
        if (gatewayPaymentId) {
          order = await q.one<any>(
            `SELECT id, tenant_id, billing_cycle FROM platform_payment_orders WHERE gateway_payment_id = ? OR payment_ref = ?`,
            [gatewayPaymentId, gatewayPaymentId]
          );
        }
        if (!order && gatewayOrderId) {
          order = await q.one<any>(
            `SELECT id, tenant_id, billing_cycle FROM platform_payment_orders WHERE gateway_order_id = ?`,
            [gatewayOrderId]
          );
        }
        if (!order) return { ignored: true };

        const tenantId = String(order.tenantId ?? order.tenant_id);
        const insertedEvt = await q.one<{ id: string }>(
          `INSERT INTO platform_payment_webhook_events (id, event_id, gateway, event_type, tenant_id, payload)
           VALUES (?, ?, 'razorpay', ?, ?, ?::jsonb)
           ON CONFLICT (event_id) DO NOTHING
           RETURNING id`,
          [newId('pwe'), eventId, eventType, tenantId, j(event)]
        );
        if (!insertedEvt) return { deduplicated: true };

        const sub = await q.one<any>(
          `SELECT id, plan_id, status, start_date, expiry_date FROM customer_subscriptions WHERE tenant_id = ?`,
          [tenantId]
        );
        if (sub) {
          await q.exec(
            `INSERT INTO subscription_history
              (id, subscription_id, tenant_id, action, previous_plan_id, new_plan_id,
               previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref,
               start_date, expiry_date, performed_by_name, notes, metadata)
             VALUES (?, ?, ?, 'refund_recorded', ?, ?, ?, ?, ?, ?, 'paid', ?, ?, ?, 'Razorpay Webhook', ?, ?::jsonb)`,
            [
              newId('sh'),
              sub.id,
              tenantId,
              sub.planId ?? sub.plan_id,
              sub.planId ?? sub.plan_id,
              sub.status,
              sub.status,
              order.billingCycle ?? order.billing_cycle ?? 'monthly',
              Number(refundEntity?.amount ?? 0),
              refundEntity?.id || gatewayPaymentId,
              sub.startDate ?? sub.start_date,
              sub.expiryDate ?? sub.expiry_date,
              `Refund ${eventType === 'refund.created' ? 'initiated' : 'processed'} (${refundEntity?.id || 'gateway'}). Tenant data preserved; manual entitlement review required.`,
              j({ orderId: order.id, gatewayPaymentId, refundId: refundEntity?.id, eventId, eventType }),
            ]
          );
        }
        return { processed: true };
      });
      if (txOut.ignored) return { status: 'ok', ignored: true };
      if (txOut.deduplicated) return { status: 'ok', deduplicated: true };
      return { status: 'ok', processed: true };
    }

    return { status: 'ok', ignored: true };
  });

  // ── Developer Admin Tenant Provisioning & Backup Routes (preserved) ────────
  r.get('/api/admin/tenants', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const rows = await ctx.masterDb.query<any>(
      `SELECT id, COALESCE(shop_name, name) AS shop_name, owner_name, COALESCE(email, owner_email) AS email,
              COALESCE(mobile_number, phone) AS mobile_number, database_name, database_host,
              subscription_plan, pro_store_option, subscription_status, payment_status, provisioning_status,
              provisioning_error, provisioned_at, created_at, updated_at
       FROM tenants
       WHERE id <> ?
       ORDER BY created_at DESC`,
      [DEVELOPER_PLATFORM_TENANT_ID]
    );
    return {
      success: true,
      tenants: rows,
      activePools: getActiveTenantPoolStats(),
      neonConfigured: isNeonProvisioningConfigured(),
      provisionMode: env.neonProvisionMode,
    };
  });

  r.post('/api/admin/tenants/:tenantId/provision', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const res = await provisionTenantDatabase(ctx.masterDb, ctx.params.tenantId, {
      forceRetry: Boolean(ctx.body?.forceRetry),
      actorId: ctx.user!.id,
      actorName: ctx.user!.name,
    });
    const subscription = await getTenantSubscription(ctx.masterDb, ctx.params.tenantId, { skipCache: true }).catch(() => null);
    return {
      success: res.provisioningStatus === 'active' || res.provisioningStatus === 'shared',
      provisioning: res,
      subscription,
    };
  });

  r.post('/api/admin/tenants/:tenantId/migrate', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const result = await migrateSingleTenantDatabase(ctx.masterDb, ctx.params.tenantId);
    return { success: true, ...result };
  });

  r.post('/api/admin/tenants/:tenantId/backup', requireUser, async (ctx) => {
    assertTenantOwnerOrDeveloper(ctx.user, ctx.params.tenantId, 'You do not have permission to manage backups for this tenant.');
    const backup = await backupCustomerDatabase(ctx.masterDb, ctx.params.tenantId, ctx.user!.id);
    return { success: true, backup };
  });

  r.get('/api/admin/tenants/:tenantId/backups', requireUser, async (ctx) => {
    assertTenantOwnerOrDeveloper(ctx.user, ctx.params.tenantId, 'You do not have permission to manage backups for this tenant.');
    const backups = await listTenantBackups(ctx.masterDb, ctx.params.tenantId);
    return { success: true, backups };
  });

  r.get('/api/admin/tenants/:tenantId/provisioning-logs', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const logs = await listTenantProvisioningLogs(ctx.masterDb, ctx.params.tenantId);
    return { success: true, logs };
  });

  r.delete('/api/admin/tenants/:tenantId/database', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const result = await deleteTenantDatabase(ctx.masterDb, ctx.params.tenantId, {
      deleteTenantRecord: ctx.body?.deleteTenantRecord === true || ctx.query?.deleteTenantRecord === 'true',
      actorId: ctx.user!.id,
      actorName: ctx.user!.name,
    });
    return { success: true, ...result };
  });
}
