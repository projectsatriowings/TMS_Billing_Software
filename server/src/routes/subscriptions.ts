import { PLAN_FEATURES } from '../../../shared/plans.ts';
import { requireUser } from '../auth.ts';
import { forbidden, type Router } from '../http.ts';
import {
  createPlan,
  getTenantSubscription,
  listAllCustomerSubscriptions,
  listPlans,
  listSubscriptionHistory,
  manageCustomerSubscription,
  manageScheduledUpgrade,
  rechargeFeatureAddonByAdmin,
  requestCustomerAddonPurchase,
  requestCustomerPlanChange,
  resolveCustomerAddonRequest,
  updateCustomerModuleOverrides,
  updatePlan,
} from '../services/subscriptionService.ts';

export function assertDeveloper(user: { role: string } | null) {
  if (!user) throw forbidden('Authentication required.');
  if (user.role !== 'developer') {
    throw forbidden(
      'Only the authenticated Developer account can access subscription and customer administration.',
      'DEVELOPER_REQUIRED'
    );
  }
}

function assertCustomerOwner(user: { role: string } | null) {
  if (!user) throw forbidden('Authentication required.');
  if (user.role !== 'owner' && user.role !== 'developer') {
    throw forbidden('Only the business owner can request plan renewals or upgrades.', 'OWNER_REQUIRED');
  }
}

export function registerSubscriptions(r: Router) {
  // Client routes (always reachable even when expired or pending_payment)
  r.get('/api/subscription/plans', requireUser, async (ctx) => ({
    success: true,
    plans: await listPlans(ctx.masterDb, false),
    featureCatalog: PLAN_FEATURES,
  }));

  r.get('/api/subscription/me', requireUser, async (ctx) => ({
    success: true,
    subscription: await getTenantSubscription(ctx.masterDb, ctx.user!.tenantId, {
      skipCache: true,
      includeHistory: true,
    }),
    featureCatalog: PLAN_FEATURES,
  }));

  r.post('/api/subscription/me/renew', requireUser, async (ctx) => {
    assertCustomerOwner(ctx.user);
    const body = ctx.body ?? {};
    const subscription = await requestCustomerPlanChange(ctx.masterDb, ctx, ctx.user!.tenantId, {
      planId: body.planId,
      planCode: body.planCode,
      proStoreOption: body.proStoreOption,
      billingCycle: body.billingCycle || 'monthly',
      paymentRef: body.paymentRef,
      notes: body.notes,
    });
    return { success: true, subscription };
  });

  r.post('/api/subscription/me/addons', requireUser, async (ctx) => {
    assertCustomerOwner(ctx.user);
    const body = ctx.body ?? {};
    const subscription = await requestCustomerAddonPurchase(ctx.masterDb, ctx, ctx.user!.tenantId, {
      featureKey: body.featureKey,
      billingCycle: body.billingCycle || 'monthly',
      paymentRef: body.paymentRef,
      notes: body.notes,
    });
    return { success: true, subscription };
  });

  // Developer routes (role === 'developer' only)
  r.get('/api/admin/plans', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    return {
      success: true,
      plans: await listPlans(ctx.masterDb, true),
      featureCatalog: PLAN_FEATURES,
    };
  });

  r.post('/api/admin/plans', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    return {
      success: true,
      plan: await createPlan(ctx.masterDb, ctx, ctx.body ?? {}),
    };
  });

  r.put('/api/admin/plans/:id', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    return {
      success: true,
      plan: await updatePlan(ctx.masterDb, ctx, ctx.params.id, ctx.body ?? {}),
    };
  });

  r.patch('/api/admin/plans/:id', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    return {
      success: true,
      plan: await updatePlan(ctx.masterDb, ctx, ctx.params.id, ctx.body ?? {}),
    };
  });

  r.get('/api/admin/subscriptions', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const subscriptions = await listAllCustomerSubscriptions(ctx.masterDb, ctx.query ?? {});
    const plans = await listPlans(ctx.masterDb, true);
    return {
      success: true,
      subscriptions,
      plans,
      featureCatalog: PLAN_FEATURES,
    };
  });

  r.get('/api/admin/subscriptions/:tenantId', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const subscription = await getTenantSubscription(ctx.masterDb, ctx.params.tenantId, {
      skipCache: true,
      includeHistory: true,
    });
    return {
      success: true,
      subscription,
      featureCatalog: PLAN_FEATURES,
    };
  });

  r.put('/api/admin/subscriptions/:tenantId', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const subscription = await manageCustomerSubscription(
      ctx.masterDb,
      ctx,
      ctx.params.tenantId,
      ctx.body ?? {}
    );
    return { success: true, subscription };
  });

  r.put('/api/admin/subscriptions/:tenantId/modules', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const subscription = await updateCustomerModuleOverrides(
      ctx.masterDb,
      ctx,
      ctx.params.tenantId,
      ctx.body ?? {}
    );
    return { success: true, subscription };
  });

  r.post('/api/admin/subscriptions/:tenantId/scheduled/:scheduledId', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const subscription = await manageScheduledUpgrade(
      ctx.masterDb,
      ctx,
      ctx.params.tenantId,
      ctx.params.scheduledId,
      ctx.body ?? {}
    );
    return { success: true, subscription };
  });

  r.post('/api/admin/subscriptions/:tenantId/addons/recharge', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const subscription = await rechargeFeatureAddonByAdmin(
      ctx.masterDb,
      ctx,
      ctx.params.tenantId,
      ctx.body ?? {}
    );
    return { success: true, subscription };
  });

  r.post('/api/admin/subscriptions/:tenantId/addons/:requestId', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const decision = ctx.body?.decision === 'reject' ? 'reject' : 'approve';
    const subscription = await resolveCustomerAddonRequest(
      ctx.masterDb,
      ctx,
      ctx.params.tenantId,
      ctx.params.requestId,
      decision
    );
    return { success: true, subscription };
  });

  r.get('/api/admin/subscription-history', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const history = await listSubscriptionHistory(ctx.masterDb, ctx.query ?? {});
    return { success: true, history };
  });
}
