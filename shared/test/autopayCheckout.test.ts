import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_PLAN_DEFINITIONS } from '../plans.ts';
import { buildSubscriptionView } from '../../server/src/services/subscriptionService.ts';

test('buildSubscriptionView grants non-plan add-on only when approved and expiryDate > now', () => {
  const stdPlan = DEFAULT_PLAN_DEFINITIONS.find((p) => p.code === 'STANDARD')!;
  const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
  const baseRow = {
    id: 'sub_1',
    tenant_id: 't_1',
    plan_id: stdPlan.id,
    plan_code: 'STANDARD',
    plan_name: stdPlan.name,
    plan_features: stdPlan.features,
    status: 'active',
    payment_status: 'paid',
    billing_cycle: 'monthly',
    start_date: new Date(nowMs - 86_400_000).toISOString(),
    expiry_date: new Date(nowMs + 29 * 86_400_000).toISOString(),
    module_overrides: {},
    limit_overrides: {},
  };

  // Active approved add-on unlocks feature
  const activeView = buildSubscriptionView(
    baseRow,
    undefined,
    [],
    [
      {
        id: 'adr_1',
        tenantId: 't_1',
        featureKey: 'wholesale',
        featureLabel: 'Wholesale Billing',
        billingCycle: 'monthly',
        amountMinor: 49900,
        status: 'approved',
        paymentStatus: 'paid',
        startDate: new Date(nowMs - 86_400_000).toISOString(),
        expiryDate: new Date(nowMs + 10 * 86_400_000).toISOString(),
        createdAt: new Date(nowMs - 86_400_000).toISOString(),
      },
    ],
    nowMs
  );
  assert.equal(activeView.effectiveFeatures.wholesale, true);

  // Expired approved add-on locks feature automatically
  const expiredView = buildSubscriptionView(
    baseRow,
    undefined,
    [],
    [
      {
        id: 'adr_2',
        tenantId: 't_1',
        featureKey: 'wholesale',
        featureLabel: 'Wholesale Billing',
        billingCycle: 'custom',
        amountMinor: 49900,
        status: 'approved',
        paymentStatus: 'paid',
        startDate: new Date(nowMs - 40 * 86_400_000).toISOString(),
        expiryDate: new Date(nowMs - 1000).toISOString(),
        createdAt: new Date(nowMs - 40 * 86_400_000).toISOString(),
      },
    ],
    nowMs
  );
  assert.equal(expiredView.effectiveFeatures.wholesale, false);
});
