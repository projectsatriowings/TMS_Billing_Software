import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { createApp } from '../src/app.ts';
import { connectPg, type DB } from '../src/db/index.ts';
import { env } from '../src/env.ts';
import { hashPassword, newId, verifyWebhookSignature } from '../src/security.ts';
import { startTestDb, type TestDb } from './support/testdb.ts';

const TEST_KEY_ID = 'rzp_test_textile_12345';
const TEST_KEY_SECRET = 'rzp_test_secret_abcdef123456';
const TEST_WEBHOOK_SECRET = 'whsec_test_textile_987654';
const JWT_SECRET = 'test-jwt-secret-textiles-razorpay-32chars';

let pg: TestDb | null = null;
let db: DB;
let server: http.Server;
let base = '';
let skipReason: string | false = false;

const origFetch = globalThis.fetch;
let mockGatewayOrderSeq = 100;
let mockOrderPayments: Record<string, Array<{ id: string; status: string; amount: number; error_description?: string }>> = {};

function installRazorpayFetchMock() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === 'https://api.razorpay.com/v1/orders' && (init?.method || 'GET').toUpperCase() === 'POST') {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      mockGatewayOrderSeq += 1;
      const gwOrderId = `order_test_${mockGatewayOrderSeq}`;
      return new Response(
        JSON.stringify({
          id: gwOrderId,
          entity: 'order',
          amount: body.amount,
          currency: body.currency || 'INR',
          receipt: body.receipt,
          status: 'created',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const paymentsMatch = /^https:\/\/api\.razorpay\.com\/v1\/orders\/([^/]+)\/payments$/.exec(url);
    if (paymentsMatch) {
      const gwOrderId = decodeURIComponent(paymentsMatch[1]);
      const items = mockOrderPayments[gwOrderId] || [];
      return new Response(JSON.stringify({ entity: 'collection', count: items.length, items }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return origFetch(input as any, init);
  }) as typeof fetch;
}

function signRazorpayPayment(gatewayOrderId: string, gatewayPaymentId: string): string {
  return crypto
    .createHmac('sha256', TEST_KEY_SECRET)
    .update(`${gatewayOrderId}|${gatewayPaymentId}`)
    .digest('hex');
}

function signWebhookPayload(rawBody: string): string {
  return crypto.createHmac('sha256', TEST_WEBHOOK_SECRET).update(rawBody, 'utf8').digest('hex');
}

async function apiReq(
  method: string,
  path: string,
  opts?: { token?: string; body?: unknown; rawBody?: string; headers?: Record<string, string> }
) {
  const headers: Record<string, string> = { ...(opts?.headers || {}) };
  if (opts?.token) headers.Authorization = `Bearer ${opts.token}`;
  let payload: string | undefined;
  if (opts?.rawBody !== undefined) {
    payload = opts.rawBody;
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
  } else if (opts?.body !== undefined) {
    payload = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  const resp = await origFetch(`${base}${path}`, { method, headers, body: payload });
  const text = await resp.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: resp.status, body: json };
}

before(async () => {
  env.platformRazorpayKeyId = TEST_KEY_ID;
  env.platformRazorpayKeySecret = TEST_KEY_SECRET;
  env.platformRazorpayWebhookSecret = TEST_WEBHOOK_SECRET;
  installRazorpayFetchMock();

  try {
    pg = await startTestDb();
    if (!pg) {
      skipReason = 'PostgreSQL server programs (initdb, pg_ctl) were not found. Install PostgreSQL or set PG_BIN.';
      return;
    }
    db = await connectPg(pg.url);
    const app = createApp(db, { secret: JWT_SECRET, log: false });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as any;
    base = `http://127.0.0.1:${addr.port}`;
  } catch (err: any) {
    skipReason = `PostgreSQL test database unavailable: ${err?.message || err}`;
  }
});

after(async () => {
  globalThis.fetch = origFetch;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (db) await db.close();
  if (pg) await pg.stop();
});

import { computeEffectiveSubscriptionState, DEFAULT_PLAN_DEFINITIONS } from '../../shared/plans.ts';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const urlPolicy = require('../../electron/urlPolicy.cjs');

test('Pure HMAC signature verification rejects wrong secret and tampered payload', () => {
  const sig = signRazorpayPayment('order_1', 'pay_1');
  assert.equal(verifyWebhookSignature('order_1|pay_1', sig, TEST_KEY_SECRET), true);
  assert.equal(verifyWebhookSignature('order_1|pay_2', sig, TEST_KEY_SECRET), false);
  assert.equal(verifyWebhookSignature('order_1|pay_1', sig, 'wrong-secret'), false);
});

test('Electron urlPolicy allows Razorpay HTTPS, about:blank, and valid UPI intents while blocking unsafe URLs', () => {
  assert.equal(urlPolicy.classifyPopupUrl('https://api.razorpay.com/v1/checkout/embedded'), 'payment_window');
  assert.equal(urlPolicy.classifyPopupUrl('https://checkout.razorpay.com/v1/checkout.js'), 'payment_window');
  assert.equal(urlPolicy.classifyPopupUrl('about:blank'), 'payment_window');
  assert.equal(urlPolicy.classifyPopupUrl('upi://pay?pa=atriowings@icici&pn=Atriowings'), 'external_upi');
  assert.equal(urlPolicy.classifyPopupUrl('http://checkout.razorpay.com/'), 'deny');
  assert.equal(urlPolicy.classifyPopupUrl('https://user:pass@checkout.razorpay.com/'), 'deny');
  assert.equal(urlPolicy.classifyPopupUrl('https://evil.example.com/phish'), 'deny');
  assert.equal(urlPolicy.classifyPopupUrl('upi://pay?pn=MissingVpa'), 'deny');

  assert.equal(urlPolicy.isTrustedAppUrl('https://tbs.atriowings.in/'), true);
  assert.equal(urlPolicy.isTrustedAppUrl('http://localhost:3000/'), true);
  assert.equal(urlPolicy.isTrustedAppUrl('https://evil.example.com/'), false);
  assert.equal(urlPolicy.isAllowedPaymentWindowUrl('https://acs.icicibank.com/3ds'), true);
  assert.equal(urlPolicy.isAllowedPaymentWindowUrl('javascript:alert(1)'), false);
});

test('Subscription entitlement state enforces expiry, add-on overrides, and PRO store options', () => {
  const stdPlan = DEFAULT_PLAN_DEFINITIONS[0].features;
  const futureIso = new Date(Date.now() + 10 * 86_400_000).toISOString();
  const pastIso = new Date(Date.now() - 2 * 86_400_000).toISOString();

  const activeStd = computeEffectiveSubscriptionState({
    status: 'active',
    paymentStatus: 'paid',
    expiryDate: futureIso,
    planFeatures: stdPlan,
    planCode: 'STANDARD',
    moduleOverrides: { gst_filing: true },
  });
  assert.equal(activeStd.isAccessGranted, true);
  assert.equal(activeStd.effectiveFeatures.pos, true);
  assert.equal(activeStd.effectiveFeatures.gst_filing, true);
  assert.equal(activeStd.effectiveFeatures.wholesale, false);

  const expiredStd = computeEffectiveSubscriptionState({
    status: 'active',
    paymentStatus: 'paid',
    expiryDate: pastIso,
    planFeatures: stdPlan,
    planCode: 'STANDARD',
    moduleOverrides: { gst_filing: true },
  });
  assert.equal(expiredStd.isExpired, true);
  assert.equal(expiredStd.effectiveStatus, 'expired');
  assert.equal(expiredStd.isAccessGranted, false);
  assert.equal(expiredStd.effectiveFeatures.pos, false);
  assert.equal(expiredStd.effectiveFeatures.gst_filing, false);

  const pro5 = computeEffectiveSubscriptionState({
    status: 'active',
    paymentStatus: 'paid',
    expiryDate: futureIso,
    planFeatures: DEFAULT_PLAN_DEFINITIONS[1].features,
    planCode: 'PRO',
    proStoreOption: 5,
  });
  assert.equal(pro5.effectiveLimits.maxBranches, 5);
});

test('SaaS Razorpay payment journeys, authorization, idempotency, webhooks, add-ons & provisioning recovery', async (t) => {
  if (skipReason) {
    t.skip(skipReason);
    return;
  }

  // 1. Free-trial registration
  const trialReg = await apiReq('POST', '/api/auth/register', {
    body: {
      name: 'Sri Murugan Textiles',
      ownerName: 'Karthik',
      email: 'karthik.trial@textiles.test',
      password: 'Password@2026',
      phone: '9876543210',
      startTrial: true,
    },
  });
  assert.equal(trialReg.status, 200);
  assert.equal(trialReg.body.subscription.status, 'trial');
  assert.equal(trialReg.body.subscription.paymentStatus, 'trial');
  assert.equal(trialReg.body.subscription.isAccessGranted, true);

  // 2. Direct paid registration -> pending_payment -> create-order ignores client price
  const paidReg = await apiReq('POST', '/api/auth/register', {
    body: {
      name: 'Kanchipuram Silks',
      ownerName: 'Meenakshi',
      email: 'meenakshi.paid@textiles.test',
      password: 'Password@2026',
      phone: '9876543211',
      planCode: 'STANDARD',
      billingCycle: 'monthly',
      startTrial: false,
    },
  });
  assert.equal(paidReg.status, 200);
  const ownerToken = paidReg.body.token;
  const tenantAId = paidReg.body.user.tenantId;
  assert.equal(paidReg.body.subscription.status, 'pending_payment');
  assert.equal(paidReg.body.subscription.isAccessGranted, false);

  // Create order even if client attempts to send a fake amountMinor
  const orderRes = await apiReq('POST', '/api/billing/subscription/create-order', {
    token: ownerToken,
    body: {
      planCode: 'STANDARD',
      billingCycle: 'monthly',
      amountMinor: 100, // tampered client amount must be ignored
    },
  });
  assert.equal(orderRes.status, 200);
  assert.equal(orderRes.body.amountMinor, 99900); // authoritative STANDARD monthly price (₹999)
  assert.equal(orderRes.body.keyId, TEST_KEY_ID);
  assert.ok(orderRes.body.gatewayOrderId.startsWith('order_test_'));

  // 3. Invalid signature rejected with 403
  const badVerify = await apiReq('POST', '/api/billing/subscription/verify-payment', {
    token: ownerToken,
    body: {
      orderId: orderRes.body.orderId,
      razorpay_order_id: orderRes.body.gatewayOrderId,
      razorpay_payment_id: 'pay_test_001',
      razorpay_signature: 'deadbeef'.repeat(8),
    },
  });
  assert.equal(badVerify.status, 403);

  // 4. Valid signature activates subscription + duplicate callback is idempotent
  const validSig = signRazorpayPayment(orderRes.body.gatewayOrderId, 'pay_test_001');
  const verify1 = await apiReq('POST', '/api/billing/subscription/verify-payment', {
    token: ownerToken,
    body: {
      orderId: orderRes.body.orderId,
      razorpay_order_id: orderRes.body.gatewayOrderId,
      razorpay_payment_id: 'pay_test_001',
      razorpay_signature: validSig,
    },
  });
  assert.equal(verify1.status, 200);
  assert.equal(verify1.body.alreadyProcessed, false);
  assert.equal(verify1.body.subscription.status, 'active');
  assert.equal(verify1.body.subscription.paymentStatus, 'paid');
  assert.equal(verify1.body.subscription.isAccessGranted, true);
  const firstExpiry = verify1.body.subscription.expiryDate;

  const verify2 = await apiReq('POST', '/api/billing/subscription/verify-payment', {
    token: ownerToken,
    body: {
      orderId: orderRes.body.orderId,
      razorpay_order_id: orderRes.body.gatewayOrderId,
      razorpay_payment_id: 'pay_test_001',
      razorpay_signature: validSig,
    },
  });
  assert.equal(verify2.status, 200);
  assert.equal(verify2.body.alreadyProcessed, true);
  assert.equal(verify2.body.subscription.expiryDate, firstExpiry);

  // 5. Early renewal extends existing future expiry_date while preserving start_date
  const renewOrder = await apiReq('POST', '/api/billing/subscription/create-order', {
    token: ownerToken,
    body: { planCode: 'STANDARD', billingCycle: 'monthly' },
  });
  assert.equal(renewOrder.status, 200);
  const renewSig = signRazorpayPayment(renewOrder.body.gatewayOrderId, 'pay_test_002');
  const renewVerify = await apiReq('POST', '/api/billing/subscription/verify-payment', {
    token: ownerToken,
    body: {
      orderId: renewOrder.body.orderId,
      razorpay_order_id: renewOrder.body.gatewayOrderId,
      razorpay_payment_id: 'pay_test_002',
      razorpay_signature: renewSig,
    },
  });
  assert.equal(renewVerify.status, 200);
  assert.equal(renewVerify.body.subscription.startDate, verify1.body.subscription.startDate);
  const diffDays = Math.round(
    (new Date(renewVerify.body.subscription.expiryDate).getTime() - new Date(firstExpiry).getTime()) / 86_400_000
  );
  assert.equal(diffDays, 30);

  // 6. Add-on entitlement purchase & enforcement
  assert.equal(renewVerify.body.subscription.effectiveFeatures.gst_filing, false);
  const addonOrder = await apiReq('POST', '/api/billing/subscription/create-order', {
    token: ownerToken,
    body: { featureKey: 'gst_filing', billingCycle: 'monthly' },
  });
  assert.equal(addonOrder.status, 200);
  assert.equal(addonOrder.body.amountMinor, 49900); // ₹499 authoritative add-on price
  const addonSig = signRazorpayPayment(addonOrder.body.gatewayOrderId, 'pay_test_addon_1');
  const addonVerify = await apiReq('POST', '/api/billing/subscription/verify-payment', {
    token: ownerToken,
    body: {
      orderId: addonOrder.body.orderId,
      razorpay_order_id: addonOrder.body.gatewayOrderId,
      razorpay_payment_id: 'pay_test_addon_1',
      razorpay_signature: addonSig,
    },
  });
  assert.equal(addonVerify.status, 200);
  assert.equal(addonVerify.body.subscription.effectiveFeatures.gst_filing, true);

  // 7. Non-owner authorization (cashier blocked with 403)
  const cashierCreate = await apiReq('POST', '/api/users', {
    token: ownerToken,
    body: { name: 'Ramesh Cashier', email: 'ramesh.cashier@textiles.test', password: 'Password@2026', role: 'cashier' },
  });
  assert.equal(cashierCreate.status, 200);
  const cashierLogin = await apiReq('POST', '/api/auth/login', {
    body: { email: 'ramesh.cashier@textiles.test', password: 'Password@2026' },
  });
  assert.equal(cashierLogin.status, 200);
  const cashierOrder = await apiReq('POST', '/api/billing/subscription/create-order', {
    token: cashierLogin.body.token,
    body: { planCode: 'STANDARD', billingCycle: 'monthly' },
  });
  assert.equal(cashierOrder.status, 403);

  // 8. Tenant isolation (Tenant B cannot inspect or verify Tenant A order)
  const tenantBReg = await apiReq('POST', '/api/auth/register', {
    body: {
      name: 'Madurai Cotton House',
      ownerName: 'Suresh',
      email: 'suresh.b@textiles.test',
      password: 'Password@2026',
      phone: '9876543212',
      startTrial: true,
    },
  });
  assert.equal(tenantBReg.status, 200);
  const crossTenantOrderCheck = await apiReq('GET', `/api/billing/subscription/order/${orderRes.body.orderId}`, {
    token: tenantBReg.body.token,
  });
  assert.equal(crossTenantOrderCheck.status, 403);

  // 9. Webhook signature verification, payment.failed -> later captured reconciliation & deduplication
  const order3 = await apiReq('POST', '/api/billing/subscription/create-order', {
    token: tenantBReg.body.token,
    body: { planCode: 'PRO', proStoreOption: 5, billingCycle: 'monthly' },
  });
  assert.equal(order3.status, 200);
  assert.equal(order3.body.amountMinor, 249900);

  const badWebhook = await apiReq('POST', '/api/webhooks/platform/razorpay', {
    rawBody: JSON.stringify({ event: 'payment.captured' }),
    headers: { 'x-razorpay-signature': 'invalid' },
  });
  assert.equal(badWebhook.status, 403);

  const failedPayload = JSON.stringify({
    id: 'evt_fail_1',
    event: 'payment.failed',
    payload: {
      payment: {
        entity: {
          id: 'pay_fail_1',
          order_id: order3.body.gatewayOrderId,
          status: 'failed',
          error_description: 'Insufficient funds',
        },
      },
    },
  });
  const failHook = await apiReq('POST', '/api/webhooks/platform/razorpay', {
    rawBody: failedPayload,
    headers: { 'x-razorpay-signature': signWebhookPayload(failedPayload) },
  });
  assert.equal(failHook.status, 200);
  assert.equal(failHook.body.processed, true);

  // Later captured payment on the SAME order still reconciles safely!
  mockOrderPayments[order3.body.gatewayOrderId] = [
    { id: 'pay_fail_1', status: 'failed', amount: 249900, error_description: 'Insufficient funds' },
    { id: 'pay_cap_after_fail', status: 'captured', amount: 249900 },
  ];
  const reconciled = await apiReq('GET', `/api/billing/subscription/order/${order3.body.orderId}`, {
    token: tenantBReg.body.token,
  });
  assert.equal(reconciled.status, 200);
  assert.equal(reconciled.body.status, 'paid');
  assert.equal(reconciled.body.paymentVerified, true);
  assert.equal(reconciled.body.subscription.planCode, 'PRO');
  assert.equal(reconciled.body.subscription.proStoreOption, 5);

  // Duplicate webhook event deduplication
  const capPayload = JSON.stringify({
    id: 'evt_cap_dup_1',
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: 'pay_cap_after_fail',
          order_id: order3.body.gatewayOrderId,
          status: 'captured',
        },
      },
    },
  });
  const hook1 = await apiReq('POST', '/api/webhooks/platform/razorpay', {
    rawBody: capPayload,
    headers: { 'x-razorpay-signature': signWebhookPayload(capPayload) },
  });
  assert.equal(hook1.status, 200);
  assert.equal(hook1.body.alreadyProcessed, true);

  const hook2 = await apiReq('POST', '/api/webhooks/platform/razorpay', {
    rawBody: capPayload,
    headers: { 'x-razorpay-signature': signWebhookPayload(capPayload) },
  });
  assert.equal(hook2.status, 200);
  assert.equal(hook2.body.deduplicated, true);

  // 10. Refund webhook logs history without deleting tenant business data
  const refundPayload = JSON.stringify({
    id: 'evt_refund_1',
    event: 'refund.processed',
    payload: {
      refund: {
        entity: {
          id: 'rfnd_test_1',
          payment_id: 'pay_cap_after_fail',
          amount: 249900,
        },
      },
    },
  });
  const refundHook = await apiReq('POST', '/api/webhooks/platform/razorpay', {
    rawBody: refundPayload,
    headers: { 'x-razorpay-signature': signWebhookPayload(refundPayload) },
  });
  assert.equal(refundHook.status, 200);
  assert.equal(refundHook.body.processed, true);
  const tenantBStillExists = await db.one(`SELECT id FROM tenants WHERE id = ?`, [tenantBReg.body.user.tenantId]);
  assert.ok(tenantBStillExists);

  // 11. Provisioning recovery without recharging
  const retryProv = await apiReq('POST', '/api/billing/subscription/retry-provisioning', {
    token: ownerToken,
    body: {},
  });
  assert.equal(retryProv.status, 200);
  assert.ok(retryProv.body.provisioning);

  // Unpaid tenant cannot retry provisioning
  const unpaidReg = await apiReq('POST', '/api/auth/register', {
    body: {
      name: 'Unpaid Textiles',
      ownerName: 'Vijay',
      email: 'vijay.unpaid@textiles.test',
      password: 'Password@2026',
      phone: '9876543213',
      startTrial: false,
    },
  });
  assert.equal(unpaidReg.status, 200);
  const unpaidRetry = await apiReq('POST', '/api/billing/subscription/retry-provisioning', {
    token: unpaidReg.body.token,
    body: {},
  });
  assert.equal(unpaidRetry.status, 403);

  // 12. Expired reactivation starts from now()
  await db.exec(
    `UPDATE customer_subscriptions SET status = 'expired', expiry_date = now() - interval '5 days' WHERE tenant_id = ?`,
    [tenantAId]
  );
  const reactivateOrder = await apiReq('POST', '/api/billing/subscription/create-order', {
    token: ownerToken,
    body: { planCode: 'STANDARD', billingCycle: 'monthly' },
  });
  const reactivateVerify = await apiReq('POST', '/api/billing/subscription/verify-payment', {
    token: ownerToken,
    body: {
      orderId: reactivateOrder.body.orderId,
      razorpay_order_id: reactivateOrder.body.gatewayOrderId,
      razorpay_payment_id: 'pay_reactivate_1',
      razorpay_signature: signRazorpayPayment(reactivateOrder.body.gatewayOrderId, 'pay_reactivate_1'),
    },
  });
  assert.equal(reactivateVerify.status, 200);
  assert.equal(reactivateVerify.body.subscription.status, 'active');
  assert.equal(reactivateVerify.body.subscription.isExpired, false);
  assert.ok(reactivateVerify.body.subscription.remainingDays >= 29);
});
