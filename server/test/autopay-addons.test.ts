import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { createApp } from '../src/app.ts';
import { connectPg, type DB } from '../src/db/index.ts';
import { DEVELOPER_PLATFORM_TENANT_ID } from '../src/db/tenantManager.ts';
import { env } from '../src/env.ts';
import { hashPassword, newId } from '../src/security.ts';
import { startTestDb, type TestDb } from './support/testdb.ts';

const TEST_KEY_ID = 'rzp_test_addon_12345';
const TEST_KEY_SECRET = 'rzp_test_addon_secret_67890';
const TEST_WEBHOOK_SECRET = 'whsec_addon_test_99999';
const JWT_SECRET = 'test-jwt-secret-addons-mgmt-32chars';

let pg: TestDb | null = null;
let db: DB;
let server: http.Server;
let base = '';
let skipReason: string | false = false;

async function apiReq(
  method: string,
  path: string,
  opts?: { token?: string; body?: unknown; headers?: Record<string, string> }
) {
  const headers: Record<string, string> = { ...(opts?.headers || {}) };
  if (opts?.token) headers.Authorization = `Bearer ${opts.token}`;
  let payload: string | undefined;
  if (opts?.body !== undefined) {
    payload = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  const resp = await fetch(`${base}${path}`, { method, headers, body: payload });
  const text = await resp.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: resp.status, body: json };
}

async function seedOwnerAndDeveloper() {
  const tenantId = newId('t');
  const ownerId = newId('u');
  const devId = newId('u');
  const devEmail = `dev_${Date.now()}@billing.local`;
  const ownerEmail = `owner_${Date.now()}@store.in`;
  const passHash = await hashPassword('Password123!');

  await db.exec(
    `INSERT INTO tenants (id, name, shop_name, owner_name, email, owner_email, subscription_plan, subscription_status, payment_status)
     VALUES (?, 'Test Mart', 'Test Mart', 'Ramesh', ?, ?, 'STANDARD', 'active', 'paid')`,
    [tenantId, ownerEmail, ownerEmail]
  );

  await db.exec(
    `INSERT INTO users (id, tenant_id, name, email, password_hash, role, active)
     VALUES (?, ?, 'Ramesh', ?, ?, 'owner', TRUE)`,
    [ownerId, tenantId, ownerEmail, passHash]
  );

  await db.exec(
    `INSERT INTO tenants (id, name, shop_name, owner_name, email)
     VALUES (?, 'Platform Dev', 'Platform Dev', 'Developer', ?)
     ON CONFLICT (id) DO NOTHING`,
    [DEVELOPER_PLATFORM_TENANT_ID, devEmail]
  );

  await db.exec(
    `INSERT INTO users (id, tenant_id, name, email, password_hash, role, active)
     VALUES (?, ?, 'Developer', ?, ?, 'developer', TRUE)`,
    [devId, DEVELOPER_PLATFORM_TENANT_ID, devEmail, passHash]
  );

  const ownerLogin = await apiReq('POST', '/api/auth/login', {
    body: { email: ownerEmail, password: 'Password123!' },
  });
  const devLogin = await apiReq('POST', '/api/auth/login', {
    body: { email: devEmail, password: 'Password123!' },
  });

  return {
    tenantId,
    ownerToken: ownerLogin.body.token as string,
    devToken: devLogin.body.token as string,
  };
}

before(async () => {
  env.platformRazorpayKeyId = TEST_KEY_ID;
  env.platformRazorpayKeySecret = TEST_KEY_SECRET;
  env.platformRazorpayWebhookSecret = TEST_WEBHOOK_SECRET;

  try {
    pg = await startTestDb();
    if (!pg) {
      skipReason = 'PostgreSQL server programs not found.';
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
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (db) await db.close();
  if (pg) await pg.stop();
});

test('Developer Add-on Recharge: custom dates, automatic expiry locking, and complete admin listing', async (t) => {
  if (skipReason) {
    t.skip(skipReason);
    return;
  }

  const { tenantId, ownerToken, devToken } = await seedOwnerAndDeveloper();

  // Grant wholesale with custom future expiry
  const futureExp = new Date(Date.now() + 15 * 86_400_000).toISOString();
  const grantRes = await apiReq('POST', `/api/admin/subscriptions/${tenantId}/addons/recharge`, {
    token: devToken,
    body: {
      featureKey: 'wholesale',
      billingCycle: 'custom',
      startDate: new Date().toISOString(),
      expiryDate: futureExp,
      paymentStatus: 'paid',
      amountMinor: 49900,
      paymentRef: 'TXN_WHOLESALE_1',
    },
  });
  assert.equal(grantRes.status, 200);
  assert.equal(grantRes.body.subscription.effectiveFeatures.wholesale, true);
  assert.equal(grantRes.body.subscription.moduleOverrides?.wholesale, undefined);

  // Admin listing returns all add-on records including approved active ones
  const listRes = await apiReq('GET', '/api/admin/subscriptions', { token: devToken });
  assert.equal(listRes.status, 200);
  const client = listRes.body.subscriptions.find((s: any) => s.tenantId === tenantId);
  assert.ok(client);
  assert.equal(client.addonRequests.length >= 1, true);
  assert.equal(client.addonRequests[0].featureKey, 'wholesale');
  assert.equal(client.addonRequests[0].status, 'approved');

  // Expire add-on via admin recharge endpoint -> locks feature immediately
  const expireRes = await apiReq('POST', `/api/admin/subscriptions/${tenantId}/addons/recharge`, {
    token: devToken,
    body: {
      requestId: client.addonRequests[0].id,
      featureKey: 'wholesale',
      billingCycle: 'custom',
      expiryDate: new Date(Date.now() - 60_000).toISOString(),
      paymentStatus: 'expired',
      amountMinor: 0,
    },
  });
  assert.equal(expireRes.status, 200);
  assert.equal(expireRes.body.subscription.effectiveFeatures.wholesale, false);

  const meRes = await apiReq('GET', '/api/subscription/me', { token: ownerToken });
  assert.equal(meRes.status, 200);
  assert.equal(meRes.body.subscription.effectiveFeatures.wholesale, false);
});
