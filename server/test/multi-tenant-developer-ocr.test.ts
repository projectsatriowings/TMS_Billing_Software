import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { createApp } from '../src/app.ts';
import { connectDb, migrate, type DB } from '../src/db/index.ts';
import {
  DEVELOPER_PLATFORM_TENANT_ID,
  decryptTenantDbUrl,
  encryptTenantDbUrl,
  initDatabaseManager,
} from '../src/db/tenantManager.ts';
import { ensureDefaultPlans, ensureDeveloperPlatformAccount } from '../src/services/subscriptionService.ts';
import { formatTrialCountdown } from '../../shared/plans.ts';
import { decodeBase64Upload, validateOcrFile } from '../src/services/googleVisionOcrService.ts';
import { env } from '../src/env.ts';

const JWT_SECRET = env.jwtSecret || 'test-secret-long-enough-32-chars-at-least';
const TEST_EMAIL = `saas_test_${Date.now()}@example.com`;
let db: DB;
let server: http.Server;
let base = '';
let devToken = '';
let ownerToken = '';
let createdTenantId = '';

async function api(method: string, path: string, body?: any, token?: string) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json, code: json?.error?.code as string | undefined };
}

before(async () => {
  db = await connectDb();
  await migrate(db);
  await initDatabaseManager(db);
  await ensureDefaultPlans(db);
  await ensureDeveloperPlatformAccount(db);

  server = http.createServer(createApp(db, { masterDb: db, secret: JWT_SECRET, log: false }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  if (createdTenantId && db) {
    await db.exec('DELETE FROM master_user_directory WHERE tenant_id = ?', [createdTenantId]).catch(() => {});
    await db.exec('DELETE FROM subscription_history WHERE tenant_id = ?', [createdTenantId]).catch(() => {});
    await db.exec('DELETE FROM customer_subscriptions WHERE tenant_id = ?', [createdTenantId]).catch(() => {});
    await db.exec('DELETE FROM tenant_backup_records WHERE tenant_id = ?', [createdTenantId]).catch(() => {});
    await db.exec('DELETE FROM tenant_provisioning_logs WHERE tenant_id = ?', [createdTenantId]).catch(() => {});
    await db.exec('DELETE FROM audit_log WHERE tenant_id = ?', [createdTenantId]).catch(() => {});
    await db.exec('DELETE FROM branches WHERE tenant_id = ?', [createdTenantId]).catch(() => {});
    await db.exec('DELETE FROM users WHERE tenant_id = ?', [createdTenantId]).catch(() => {});
    await db.exec('DELETE FROM tenants WHERE id = ?', [createdTenantId]).catch(() => {});
  }
  if (server) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (db) await db.close();
});

test('1. Tenant DB URL AES-256-GCM encryption/decryption roundtrip', () => {
  const sampleUrl = 'postgresql://user:pass@ep-demo.aws.neon.tech/neondb?sslmode=require';
  const encrypted = encryptTenantDbUrl(sampleUrl);
  assert.ok(encrypted.startsWith('enc$'));
  assert.equal(decryptTenantDbUrl(encrypted), sampleUrl);
});

test('2. Google Vision OCR file & magic-byte validation', () => {
  // Valid PDF magic bytes
  const pdfBuf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n');
  assert.equal(validateOcrFile(pdfBuf, 'bill.pdf'), 'application/pdf');

  // Valid PNG magic bytes
  const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  assert.equal(validateOcrFile(pngBuf, 'bill.png'), 'image/png');

  // Valid JPEG magic bytes
  const jpgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);
  assert.equal(validateOcrFile(jpgBuf, 'bill.jpg'), 'image/jpeg');

  // Spoofed PDF rejected
  assert.throws(() => validateOcrFile(Buffer.from('not-a-pdf'), 'fake.pdf', 'application/pdf'));

  // Base64 decode strips data URI prefix
  const b64 = `data:application/pdf;base64,${pdfBuf.toString('base64')}`;
  assert.equal(decodeBase64Upload(b64).toString('ascii'), pdfBuf.toString('ascii'));
});

test('3. Developer login via standard /api/auth/login & strict /api/admin/* gating', async () => {
  const loginRes = await api('POST', '/api/auth/login', {
    email: env.developerEmail,
    password: env.developerPassword,
  });
  assert.equal(loginRes.status, 200, JSON.stringify(loginRes.body));
  assert.equal(loginRes.body.user.role, 'developer');
  assert.equal(loginRes.body.shop.id, DEVELOPER_PLATFORM_TENANT_ID);
  devToken = loginRes.body.token;

  const plansRes = await api('GET', '/api/admin/plans', undefined, devToken);
  assert.equal(plansRes.status, 200);
  assert.ok(plansRes.body.plans.some((p: any) => p.code === 'STANDARD'));
  assert.ok(plansRes.body.plans.some((p: any) => p.code === 'PRO'));
  assert.ok(plansRes.body.plans.some((p: any) => p.code === 'PREMIUM'));
});

test('4. 4-step business registration, role gating, subscription activation, and feature enforcement', async () => {
  const regRes = await api('POST', '/api/auth/register', {
    name: 'Kaveri Silk House',
    ownerName: 'Senthil Kumar',
    email: TEST_EMAIL,
    password: 'StrongPassword123!',
    phone: '9876543210',
    address: '45 Bazaar Street, Trichy - 620001',
    stateCode: '33',
    invoicePrefix: 'KSH',
    language: 'ta',
    planCode: 'STANDARD',
  });
  assert.equal(regRes.status, 200, JSON.stringify(regRes.body));
  assert.equal(regRes.body.user.role, 'owner');
  assert.equal(regRes.body.subscription.planCode, 'STANDARD');
  assert.equal(regRes.body.subscription.status, 'pending_payment');
  ownerToken = regRes.body.token;
  createdTenantId = regRes.body.shop.id;

  // Owner cannot call /api/admin/*
  const blockedAdmin = await api('GET', '/api/admin/subscriptions', undefined, ownerToken);
  assert.equal(blockedAdmin.status, 403);
  assert.equal(blockedAdmin.code, 'DEVELOPER_REQUIRED');

  // Pending payment owner is blocked from photo_to_excel feature
  const blockedOcr = await api('POST', '/api/supplier-invoices/extract', { fileName: 'x.pdf', fileData: 'JVBERi0=' }, ownerToken);
  assert.equal(blockedOcr.status, 403);
  assert.equal(blockedOcr.code, 'SUBSCRIPTION_INACTIVE');

  // Developer activates customer on PRO (5 stores) as Paid
  const activateRes = await api(
    'PUT',
    `/api/admin/subscriptions/${createdTenantId}`,
    {
      planCode: 'PRO',
      proStoreOption: 5,
      billingCycle: 'yearly',
      paymentStatus: 'paid',
      paymentAmountMinor: 2499900,
      paymentRef: 'UPI-TEST-9911',
      notes: 'Verified payment in integration test',
    },
    devToken
  );
  assert.equal(activateRes.status, 200, JSON.stringify(activateRes.body));
  assert.equal(activateRes.body.subscription.planCode, 'PRO');
  assert.equal(activateRes.body.subscription.effectiveLimits.maxBranches, 5);
  assert.equal(activateRes.body.subscription.effectiveFeatures.photo_to_excel, true);

  // Customer checks /api/subscription/me & requests renewal
  const meRes = await api('GET', '/api/subscription/me', undefined, ownerToken);
  assert.equal(meRes.status, 200);
  assert.equal(meRes.body.subscription.isAccessGranted, true);

  const renewRes = await api(
    'POST',
    '/api/subscription/me/renew',
    { planCode: 'PREMIUM', billingCycle: 'yearly', paymentRef: 'REQ-UPG-1' },
    ownerToken
  );
  assert.equal(renewRes.status, 200);
  assert.equal(renewRes.body.subscription.requestedPlanCode, 'PREMIUM');
  assert.equal(renewRes.body.subscription.isAccessGranted, true);

  // Developer checks tenant databases & runs single-tenant migrate + backup
  const tenantsRes = await api('GET', '/api/admin/tenants', undefined, devToken);
  assert.equal(tenantsRes.status, 200);
  assert.ok(tenantsRes.body.tenants.some((t: any) => t.id === createdTenantId));

  const migRes = await api('POST', `/api/admin/tenants/${createdTenantId}/migrate`, {}, devToken);
  assert.equal(migRes.status, 200);

  const bakRes = await api('POST', `/api/admin/tenants/${createdTenantId}/backup`, {}, devToken);
  assert.equal(bakRes.status, 200);
  assert.ok(bakRes.body.backup.id);

  // Developer updates role modules for customer
  const rolePut = await api(
    'PUT',
    `/api/admin/subscriptions/${createdTenantId}/role-modules`,
    { changes: [{ role: 'manager', moduleKey: 'promotions', enabled: false }] },
    devToken
  );
  assert.equal(rolePut.status, 200);
  assert.equal(rolePut.body.access.manager.promotions, false);
});

test('5. Expired trial transitions to expired with paymentStatus kept as trial (never paid)', async () => {
  assert.ok(createdTenantId);
  const pastStart = new Date(Date.now() - 16 * 86400_000).toISOString();
  const pastExpiry = new Date(Date.now() - 2 * 3600_000).toISOString();

  // Put tenant onto a past-due trial via Developer API and direct DB update to simulate natural time passing
  const trialPut = await api(
    'PUT',
    `/api/admin/subscriptions/${createdTenantId}`,
    {
      planCode: 'STANDARD',
      paymentStatus: 'trial',
      status: 'trial',
      startDate: pastStart,
      expiryDate: pastExpiry,
    },
    devToken
  );
  assert.equal(trialPut.status, 200, JSON.stringify(trialPut.body));
  assert.equal(trialPut.body.subscription.status, 'expired');
  assert.equal(trialPut.body.subscription.paymentStatus, 'trial');
  assert.equal(trialPut.body.subscription.isExpired, true);
  assert.equal(trialPut.body.subscription.isAccessGranted, false);

  // Also test stale DB state where status is still 'trial' after expiry_date passed
  await db.exec(
    `UPDATE customer_subscriptions SET status = 'trial', payment_status = 'trial', expiry_date = ? WHERE tenant_id = ?`,
    [pastExpiry, createdTenantId]
  );
  await db.exec(
    `UPDATE tenants SET subscription_status = 'trial', payment_status = 'trial' WHERE id = ?`,
    [createdTenantId]
  );

  // Customer login / /api/subscription/me must detect expiry, mark status='expired', and NEVER change paymentStatus to 'paid'
  const meAfterExpiry = await api('GET', '/api/subscription/me', undefined, ownerToken);
  assert.equal(meAfterExpiry.status, 200);
  assert.equal(meAfterExpiry.body.subscription.status, 'expired');
  assert.equal(meAfterExpiry.body.subscription.paymentStatus, 'trial');
  assert.equal(meAfterExpiry.body.subscription.isExpired, true);
  assert.equal(meAfterExpiry.body.subscription.isAccessGranted, false);
  assert.equal(meAfterExpiry.body.subscription.effectiveFeatures.dashboard, false);

  const tenantRow = await db.one<any>(
    `SELECT subscription_status, payment_status FROM tenants WHERE id = ?`,
    [createdTenantId]
  );
  assert.equal(tenantRow.subscriptionStatus ?? tenantRow.subscription_status, 'expired');
  assert.equal(tenantRow.paymentStatus ?? tenantRow.payment_status, 'trial');
});

test('6. Trial countdown formatting within 2 days window and on expiry', () => {
  const baseMs = Date.UTC(2026, 11, 10, 12, 0, 0);

  const in3Days = formatTrialCountdown(new Date(baseMs + 72 * 3600_000).toISOString(), baseMs);
  assert.equal(in3Days.isWithinTwoDays, false);
  assert.equal(in3Days.isExpired, false);

  const in2Days = formatTrialCountdown(new Date(baseMs + 48 * 3600_000).toISOString(), baseMs);
  assert.equal(in2Days.isWithinTwoDays, true);
  assert.equal(in2Days.headlineText, 'Trial ends in 2 days');

  const in1Day4Hours = formatTrialCountdown(new Date(baseMs + 28 * 3600_000).toISOString(), baseMs);
  assert.equal(in1Day4Hours.isWithinTwoDays, true);
  assert.equal(in1Day4Hours.headlineText, 'Trial ends in 1 day, 4 hours');

  const in4Hours = formatTrialCountdown(new Date(baseMs + 4 * 3600_000).toISOString(), baseMs);
  assert.equal(in4Hours.isWithinTwoDays, true);
  assert.equal(in4Hours.headlineText, 'Trial ends in 4 hours');

  const in35Mins = formatTrialCountdown(new Date(baseMs + 35 * 60_000).toISOString(), baseMs);
  assert.equal(in35Mins.isWithinTwoDays, true);
  assert.equal(in35Mins.headlineText, 'Trial ends in 35 minutes');

  const ended = formatTrialCountdown(new Date(baseMs - 1000).toISOString(), baseMs);
  assert.equal(ended.isExpired, true);
  assert.equal(ended.isWithinTwoDays, false);
  assert.equal(ended.headlineText, 'Trial Ended');
});

test('7. Bulk import with new supplierName auto-creates supplier in parties without schema error', async () => {
  assert.ok(createdTenantId);
  assert.ok(ownerToken);

  // Reactivate subscription briefly for the tenant so items.write permission + purchase flow runs cleanly
  await api(
    'PUT',
    `/api/admin/subscriptions/${createdTenantId}`,
    {
      planCode: 'STANDARD',
      paymentStatus: 'paid',
      status: 'active',
      expiryDate: new Date(Date.now() + 30 * 86400_000).toISOString(),
    },
    devToken
  );

  const impRes = await api(
    'POST',
    '/api/items/bulk-import',
    {
      supplierName: 'Shree Ganesh Garments OCR',
      supplierInvoiceNumber: 'INV-OCR-001',
      rows: [
        {
          name: 'Cotton Kurti Test',
          category: 'Kurtis',
          unit: 'pcs',
          priceMinor: 120000,
          costMinor: 90000,
          openingStock: 2,
          isRestock: false,
        },
      ],
    },
    ownerToken
  );
  assert.equal(impRes.status, 200, JSON.stringify(impRes.body));
  assert.equal(impRes.body.supplierName, 'Shree Ganesh Garments OCR');
  assert.ok(impRes.body.supplierId);
  assert.equal(impRes.body.created, 1);

  const partyRow = await db.one<any>(
    `SELECT id, name, type FROM parties WHERE id = ? AND tenant_id = ?`,
    [impRes.body.supplierId, createdTenantId]
  );
  assert.equal(partyRow.name, 'Shree Ganesh Garments OCR');
  assert.equal(partyRow.type, 'supplier');
});

test('8. Capacity and multi-branch limits from Developer Access Control are enforced on creation endpoints', async () => {
  assert.ok(createdTenantId);
  assert.ok(ownerToken);

  // Set multi_branch = false, maxBranches = 1, maxManagers = 1, maxCashiers = 1, maxCounters = 1
  const lockRes = await api(
    'PUT',
    `/api/admin/subscriptions/${createdTenantId}/modules`,
    {
      moduleOverrides: { multi_branch: false },
      limitOverrides: { maxBranches: 1, maxManagers: 1, maxCashiers: 1, maxCounters: 1 },
    },
    devToken
  );
  assert.equal(lockRes.status, 200);

  // Creating a 2nd branch is blocked when multi_branch is disabled
  const brBlocked = await api(
    'POST',
    '/api/branches',
    { code: 'BR2', name: 'Second Branch' },
    ownerToken
  );
  assert.equal(brBlocked.status, 403, JSON.stringify(brBlocked.body));

  // Creating a store manager is blocked when multi_branch is disabled
  const mgrBlocked = await api(
    'POST',
    '/api/managers',
    {
      name: 'Manager Blocked',
      email: `mgr_blocked_${Date.now()}@example.com`,
      password: 'Password@123',
    },
    ownerToken
  );
  assert.equal(mgrBlocked.status, 403, JSON.stringify(mgrBlocked.body));

  // Enable multi_branch = true with maxManagers = 1 and maxCashiers = 1 and maxCounters = 1
  const limitRes = await api(
    'PUT',
    `/api/admin/subscriptions/${createdTenantId}/modules`,
    {
      moduleOverrides: { multi_branch: true },
      limitOverrides: { maxBranches: 2, maxManagers: 1, maxCashiers: 1, maxCounters: 1 },
    },
    devToken
  );
  assert.equal(limitRes.status, 200);

  // 1st manager succeeds
  const mgr1 = await api(
    'POST',
    '/api/managers',
    {
      name: 'Manager One',
      email: `mgr1_${Date.now()}@example.com`,
      password: 'Password@123',
    },
    ownerToken
  );
  assert.equal(mgr1.status, 200, JSON.stringify(mgr1.body));

  // 2nd manager exceeds maxManagers=1 -> 403
  const mgr2 = await api(
    'POST',
    '/api/managers',
    {
      name: 'Manager Two',
      email: `mgr2_${Date.now()}@example.com`,
      password: 'Password@123',
    },
    ownerToken
  );
  assert.equal(mgr2.status, 403, JSON.stringify(mgr2.body));

  // 1st cashier succeeds, 2nd exceeds maxCashiers=1 -> 403
  const csh1 = await api(
    'POST',
    '/api/users',
    {
      name: 'Cashier One',
      role: 'cashier',
      employeeId: `CSH1_${Date.now().toString().slice(-4)}`,
      password: 'Password@123',
      assignedLocation: 'MAIN',
    },
    ownerToken
  );
  assert.equal(csh1.status, 200, JSON.stringify(csh1.body));

  const csh2 = await api(
    'POST',
    '/api/users',
    {
      name: 'Cashier Two',
      role: 'cashier',
      employeeId: `CSH2_${Date.now().toString().slice(-4)}`,
      password: 'Password@123',
      assignedLocation: 'MAIN',
    },
    ownerToken
  );
  assert.equal(csh2.status, 403, JSON.stringify(csh2.body));
});

test('9. Product DB limit locks POST /api/items & new bulk imports when unlimited_products is disabled', async () => {
  const existingRes = await api('GET', '/api/items', undefined, ownerToken);
  assert.equal(existingRes.status, 200);
  const existingCount = Array.isArray(existingRes.body?.items)
    ? existingRes.body.items.filter((i: any) => i.active !== false).length
    : 0;

  // Set unlimited_products = false and maxProducts = existingCount + 1
  const limitRes = await api(
    'PUT',
    `/api/admin/subscriptions/${createdTenantId}/modules`,
    {
      moduleOverrides: { unlimited_products: false },
      limitOverrides: { maxProducts: existingCount + 1 },
    },
    devToken
  );
  assert.equal(limitRes.status, 200, JSON.stringify(limitRes.body));

  // Create 1 more item -> succeeds (reaches existingCount + 1 limit)
  const item1Res = await api(
    'POST',
    '/api/items',
    {
      name: 'Allowed Cotton Kurta',
      unit: 'pcs',
      priceMinor: 49900,
      costMinor: 30000,
      openingStockMilli: 5000,
    },
    ownerToken
  );
  assert.equal(item1Res.status, 200, JSON.stringify(item1Res.body));
  const item1Id = item1Res.body?.item?.id;
  assert.ok(item1Id);

  // Create 2nd item -> blocked with 403 PLAN_LIMIT_REACHED
  const item2Blocked = await api(
    'POST',
    '/api/items',
    {
      name: 'Blocked Linen Shirt',
      unit: 'pcs',
      priceMinor: 79900,
      costMinor: 45000,
      openingStockMilli: 5000,
    },
    ownerToken
  );
  assert.equal(item2Blocked.status, 403, JSON.stringify(item2Blocked.body));
  assert.equal(item2Blocked.code, 'PLAN_LIMIT_REACHED');

  // Bulk import of a new product -> blocked with 403 PLAN_LIMIT_REACHED
  const bulkBlocked = await api(
    'POST',
    '/api/items/bulk-import',
    {
      rows: [
        {
          name: 'Blocked Bulk Item',
          unit: 'pcs',
          openingStock: 2,
          priceMinor: 25000,
          costMinor: 15000,
          isRestock: false,
        },
      ],
    },
    ownerToken
  );
  assert.equal(bulkBlocked.status, 403, JSON.stringify(bulkBlocked.body));
  assert.equal(bulkBlocked.code, 'PLAN_LIMIT_REACHED');

  // Enable unlimited_products -> creating 2nd item succeeds
  const unlockRes = await api(
    'PUT',
    `/api/admin/subscriptions/${createdTenantId}/modules`,
    {
      moduleOverrides: { unlimited_products: true },
      limitOverrides: { maxProducts: 999999 },
    },
    devToken
  );
  assert.equal(unlockRes.status, 200, JSON.stringify(unlockRes.body));

  const item2Allowed = await api(
    'POST',
    '/api/items',
    {
      name: 'Unlocked Linen Shirt',
      unit: 'pcs',
      priceMinor: 79900,
      costMinor: 45000,
      openingStockMilli: 5000,
    },
    ownerToken
  );
  assert.equal(item2Allowed.status, 200, JSON.stringify(item2Allowed.body));
});

test('10. Developer add-on price fixing for Standard/Pro, free on Premium, and client add-on request', async () => {
  assert.ok(createdTenantId && ownerToken && devToken);

  // Set tenant active on STANDARD with Wholesale disabled
  const stdActive = await api(
    'PUT',
    `/api/admin/subscriptions/${createdTenantId}`,
    {
      planCode: 'STANDARD',
      status: 'active',
      paymentStatus: 'paid',
      expiryDate: new Date(Date.now() + 30 * 86400_000).toISOString(),
    },
    devToken
  );
  assert.equal(stdActive.status, 200, JSON.stringify(stdActive.body));

  // Developer sets custom add-on price ₹599/mo for wholesale on Standard plan
  const plansList = await api('GET', '/api/admin/plans', undefined, devToken);
  assert.equal(plansList.status, 200);
  const stdPlan = plansList.body.plans.find((p: any) => p.code === 'STANDARD');
  const premPlan = plansList.body.plans.find((p: any) => p.code === 'PREMIUM');
  assert.ok(stdPlan && premPlan);
  assert.deepEqual(premPlan.features.addonPrices, {});

  const updPlan = await api(
    'PUT',
    `/api/admin/plans/${stdPlan.id}`,
    {
      features: {
        ...stdPlan.features,
        modules: { ...stdPlan.features.modules, wholesale: false },
        addonPrices: { ...(stdPlan.features.addonPrices || {}), wholesale: 59900 },
      },
    },
    devToken
  );
  assert.equal(updPlan.status, 200, JSON.stringify(updPlan.body));
  assert.equal(updPlan.body.plan.features.addonPrices.wholesale, 59900);

  // Client fetches /api/subscription/me -> sees wholesale locked with ₹599/mo add-on price
  const meStd = await api('GET', '/api/subscription/me', undefined, ownerToken);
  assert.equal(meStd.status, 200);
  assert.equal(meStd.body.subscription.effectiveFeatures.wholesale, false);
  assert.equal(meStd.body.subscription.addonPrices.wholesale, 59900);

  // Per-customer add-on price override affects ONLY this tenant (leaves STANDARD plan default unchanged)
  const custPricePut = await api(
    'PUT',
    `/api/admin/subscriptions/${createdTenantId}/modules`,
    { addonPriceOverrides: { wholesale: 584900 } },
    devToken
  );
  assert.equal(custPricePut.status, 200, JSON.stringify(custPricePut.body));
  assert.equal(custPricePut.body.subscription.addonPrices.wholesale, 584900);
  const planAfterCustOv = await api('GET', '/api/admin/plans', undefined, devToken);
  const stdPlanAfter = planAfterCustOv.body.plans.find((p: any) => p.code === 'STANDARD');
  assert.equal(stdPlanAfter.features.addonPrices.wholesale, 59900);

  // Restore plan default price override so remaining assertions expect ₹599/mo
  await api('PUT', `/api/admin/subscriptions/${createdTenantId}/modules`, { addonPriceOverrides: {} }, devToken);

  // Client requests Wholesale add-on purchase
  const addonReq = await api(
    'POST',
    '/api/subscription/me/addons',
    { featureKey: 'wholesale', billingCycle: 'monthly', paymentRef: 'UTR-ADDON-599' },
    ownerToken
  );
  assert.equal(addonReq.status, 200, JSON.stringify(addonReq.body));
  const addonEntry = addonReq.body.subscription.history.find((h: any) => h.action === 'addon_purchase_requested');
  assert.ok(addonEntry);
  assert.equal(addonEntry.amountMinor, 59900);
  assert.equal(addonEntry.metadata.featureKey, 'wholesale');

  // Developer sees pendingAddonRequests in /api/admin/subscriptions and can approve & unlock in 1 click
  const adminListWithAddon = await api('GET', '/api/admin/subscriptions', undefined, devToken);
  assert.equal(adminListWithAddon.status, 200);
  const subWithPending = adminListWithAddon.body.subscriptions.find((s: any) => s.tenantId === createdTenantId);
  assert.ok(subWithPending?.pendingAddonRequests?.some((a: any) => a.featureKey === 'wholesale'));

  const approveAddon = await api(
    'POST',
    `/api/admin/subscriptions/${createdTenantId}/addons/${addonEntry.id}`,
    { decision: 'approve' },
    devToken
  );
  assert.equal(approveAddon.status, 200, JSON.stringify(approveAddon.body));
  assert.equal(approveAddon.body.subscription.effectiveFeatures.wholesale, true);
  assert.equal(approveAddon.body.subscription.pendingAddonRequests.length, 0);

  // Switch tenant to PREMIUM -> all features unlocked & addonPrices empty (free)
  const premActive = await api(
    'PUT',
    `/api/admin/subscriptions/${createdTenantId}`,
    {
      planCode: 'PREMIUM',
      status: 'active',
      paymentStatus: 'paid',
      expiryDate: new Date(Date.now() + 30 * 86400_000).toISOString(),
    },
    devToken
  );
  assert.equal(premActive.status, 200);
  assert.deepEqual(premActive.body.subscription.addonPrices, {});
  assert.equal(premActive.body.subscription.effectiveFeatures.wholesale, true);
});

test('11. Public /api/auth/plans, 7-day trial signup, and paid signup with billingCycle', async () => {
  const pubPlans = await api('GET', '/api/auth/plans');
  assert.equal(pubPlans.status, 200);
  assert.ok(pubPlans.body.plans.some((p: any) => p.code === 'STANDARD'));
  assert.ok(pubPlans.body.plans.some((p: any) => p.code === 'PRO'));
  assert.ok(pubPlans.body.plans.some((p: any) => p.code === 'PREMIUM'));

  const trialReg = await api('POST', '/api/auth/register', {
    name: 'Quick Trial Store',
    ownerName: 'Arjun',
    email: `trial_${Date.now()}@example.com`,
    password: 'StrongPassword123!',
    phone: '9876543211',
    startTrial: true,
  });
  assert.equal(trialReg.status, 200, JSON.stringify(trialReg.body));
  assert.equal(trialReg.body.subscription.status, 'trial');
  assert.equal(trialReg.body.subscription.paymentStatus, 'trial');
  assert.ok(trialReg.body.subscription.remainingDays <= 7 && trialReg.body.subscription.remainingDays >= 6);

  const paidReg = await api('POST', '/api/auth/register', {
    name: 'Quick Paid Store',
    ownerName: 'Vikram',
    email: `paid_${Date.now()}@example.com`,
    password: 'StrongPassword123!',
    phone: '9876543212',
    startTrial: false,
    planCode: 'PRO',
    proStoreOption: 5,
    billingCycle: 'yearly',
    paymentRef: 'UTR-REG-2026',
  });
  assert.equal(paidReg.status, 200, JSON.stringify(paidReg.body));
  assert.equal(paidReg.body.subscription.status, 'pending_payment');
  assert.equal(paidReg.body.subscription.planCode, 'PRO');
  assert.equal(paidReg.body.subscription.proStoreOption, 5);
  assert.equal(paidReg.body.subscription.billingCycle, 'yearly');
  assert.equal(paidReg.body.subscription.paymentRef, 'UTR-REG-2026');
});
