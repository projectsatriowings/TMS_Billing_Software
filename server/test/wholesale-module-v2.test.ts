import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { createApp } from '../src/app.ts';
import { connectDb, migrate, type DB } from '../src/db/index.ts';
import { signToken, hashPassword, passwordStamp } from '../src/security.ts';

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-long-enough-32-chars-at-least';
const TEST_TENANT = 't_wh_v2_' + Date.now();
const BRANCH_ID = 'b_wh_v2_' + Date.now();

let db: DB;
let server: http.Server;
let base = '';
let ownerToken = '';
let ownerId = '';
let itemId = '';
let buyerIntraId = '';
let buyerInterId = '';
let createdInvId = '';

async function api(method: string, path: string, body?: any, token?: string) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-branch-id': BRANCH_ID,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, body: json, text, code: json?.error?.code as string | undefined };
}

before(async () => {
  db = await connectDb();
  await migrate(db);

  await db.exec(
    `INSERT INTO tenants (id, name, locations, gstin, state_code, gst_enabled, invoice_prefix)
     VALUES (?, 'Tamil Nadu Textiles', '["MAIN"]', '33AABCU9603R1ZM', '33', true, 'WH') ON CONFLICT DO NOTHING`,
    [TEST_TENANT]
  );
  await db.exec(
    `INSERT INTO branches (id, tenant_id, code, name, active)
     VALUES (?, ?, 'MAIN', 'Main Warehouse', true) ON CONFLICT DO NOTHING`,
    [BRANCH_ID, TEST_TENANT]
  );

  ownerId = 'u_' + TEST_TENANT;
  const pwdHash = hashPassword('OwnerPass123!');
  await db.exec(
    `INSERT INTO users (id, tenant_id, branch_id, name, email, role, assigned_location, password_hash, active)
     VALUES (?, ?, ?, 'WH Owner', ?, 'owner', 'MAIN', ?, true) ON CONFLICT DO NOTHING`,
    [ownerId, TEST_TENANT, BRANCH_ID, `wh_owner_${Date.now()}@test.local`, pwdHash]
  );
  ownerToken = signToken(
    {
      sub: ownerId,
      tid: TEST_TENANT,
      role: 'owner',
      branchId: BRANCH_ID,
      ph: passwordStamp(pwdHash),
    },
    JWT_SECRET,
    3600
  );

  itemId = 'it_' + TEST_TENANT;
  await db.exec(
    `INSERT INTO items (id, tenant_id, branch_id, name, sku, hsn, unit, price_minor, wholesale_price_minor, cost_minor, tax_rate_bp, track_stock, active)
     VALUES (?, ?, ?, 'Bulk Cotton Bale', 'CB-01', '5208', 'bag', 120000, 100000, 70000, 500, true, true)`,
    [itemId, TEST_TENANT, BRANCH_ID]
  );
  await db.exec(
    `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, user_id, bdate)
     VALUES (?, ?, ?, ?, 'MAIN', 20000, 'opening', 'item', ?, '2026-12-08')`,
    ['sm_open_' + Date.now(), TEST_TENANT, BRANCH_ID, itemId, ownerId]
  );

  server = http.createServer(createApp(db, { secret: JWT_SECRET, log: false }));
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as any;
      base = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  try {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (db) await db.close();
  } catch {}
});

test('1. Create intra-state and inter-state wholesale buyers', async () => {
  const r1 = await api(
    'POST',
    '/api/wholesale/customers',
    {
      name: 'Madurai Emporium',
      phone: '9876500001',
      gstin: '33AABCU9603R1ZN',
      billingAddress: 'Madurai, TN',
      creditLimitMinor: 1500000, // Rs. 15,000 limit
    },
    ownerToken
  );
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  buyerIntraId = r1.body.customer.id;

  const r2 = await api(
    'POST',
    '/api/wholesale/customers',
    {
      name: 'Mumbai Wholesale Hub',
      phone: '9876500002',
      gstin: '27AABCU9603R1ZM',
      billingAddress: 'Mumbai, MH',
      creditLimitMinor: 2000000,
    },
    ownerToken
  );
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  buyerInterId = r2.body.customer.id;
});

test('2. Atomic wholesale invoice creation, stock deduction, GST split & credit limit enforcement', async () => {
  // Exceeds credit limit (Rs. 15,000 limit, trying Rs. 16,800 unpaid) -> 400 CREDIT_LIMIT_EXCEEDED
  const creditBlocked = await api(
    'POST',
    '/api/wholesale/invoices',
    {
      wholesaleCustomerId: buyerIntraId,
      lines: [
        {
          itemId,
          name: 'Bulk Cotton Bale',
          hsn: '5208',
          unit: 'bag',
          qtyMilli: 16000, // 16 bags * 1000 = 16000 + 5% = 16800
          priceMinor: 100000,
          discountMinor: 0,
          taxRateBp: 500,
        },
      ],
      payment: { mode: 'credit', amountMinor: 0 },
    },
    ownerToken
  );
  assert.equal(creditBlocked.status, 400, JSON.stringify(creditBlocked.body));
  assert.equal(creditBlocked.code, 'CREDIT_LIMIT_EXCEEDED');

  // Exceeds stock (20 bags available, requesting 25) -> 400 INSUFFICIENT_STOCK
  const stockBlocked = await api(
    'POST',
    '/api/wholesale/invoices',
    {
      wholesaleCustomerId: buyerInterId,
      lines: [
        {
          itemId,
          name: 'Bulk Cotton Bale',
          qtyMilli: 25000,
          priceMinor: 100000,
          taxRateBp: 500,
        },
      ],
      payment: { mode: 'cash', amountMinor: 2625000 },
    },
    ownerToken
  );
  assert.equal(stockBlocked.status, 400, JSON.stringify(stockBlocked.body));
  assert.equal(stockBlocked.code, 'INSUFFICIENT_STOCK');

  // Valid intra-state wholesale invoice: 5 bags * Rs. 1,000 = Rs. 5,000 + 5% GST (250) = Rs. 5,250; Rs. 2,000 paid -> Rs. 3,250 due
  const okInv = await api(
    'POST',
    '/api/wholesale/invoices',
    {
      wholesaleCustomerId: buyerIntraId,
      shippingAddress: 'Madurai Bypass Warehouse',
      lines: [
        {
          itemId,
          name: 'Bulk Cotton Bale',
          hsn: '5208',
          unit: 'bag',
          qtyMilli: 5000,
          priceMinor: 100000,
          discountMinor: 0,
          taxRateBp: 500,
        },
      ],
      payment: { mode: 'upi', amountMinor: 200000, reference: 'UTR-WH-001' },
    },
    ownerToken
  );
  assert.equal(okInv.status, 200, JSON.stringify(okInv.body));
  createdInvId = okInv.body.invoice.id;
  assert.equal(okInv.body.invoice.totalMinor, 525000);
  assert.equal(okInv.body.invoice.paidMinor, 200000);
  assert.equal(okInv.body.invoice.balanceMinor, 325000);
  assert.equal(okInv.body.invoice.intra, true);

  // Verify branch stock dropped from 20 to 15 bags
  const stockRow = await db.one<any>(
    `SELECT COALESCE(SUM(qty_milli), 0)::bigint AS q FROM stock_moves WHERE item_id = ? AND branch_id = ?`,
    [itemId, BRANCH_ID]
  );
  assert.equal(Number(stockRow.q), 15000);

  // Verify customer dues synced in /api/wholesale/customers
  const custGet = await api('GET', `/api/wholesale/customers/${buyerIntraId}`, undefined, ownerToken);
  assert.equal(custGet.status, 200);
  assert.equal(custGet.body.customer.unpaidInvoicesMinor, 325000);
});

test('3. Record Khata payment, Return/Credit Note with restock, Analytics & Print/WhatsApp', async () => {
  // Record Rs. 1,000 settlement payment -> balance drops from 3,250 to 2,250
  const payRes = await api(
    'POST',
    `/api/wholesale/invoices/${createdInvId}/payments`,
    { amountMinor: 100000, mode: 'cheque', reference: 'CHQ-991' },
    ownerToken
  );
  assert.equal(payRes.status, 200, JSON.stringify(payRes.body));
  assert.equal(payRes.body.payment.balanceMinor, 225000);
  assert.equal(payRes.body.payment.paymentStatus, 'partial');

  // Inspect detail to get lineId
  const det = await api('GET', `/api/wholesale/invoices/${createdInvId}`, undefined, ownerToken);
  assert.equal(det.status, 200);
  assert.equal(det.body.lines.length, 1);
  assert.equal(det.body.payments.length, 2);
  const lineId = det.body.lines[0].id;

  // Return 1 bag (Rs. 1,050 incl GST) with restock = true -> balance drops from 2,250 to 1,200, stock restores from 15 to 16
  const retRes = await api(
    'POST',
    `/api/wholesale/invoices/${createdInvId}/returns`,
    {
      reason: '1 damaged outer cover returned',
      condition: 'resellable',
      restock: true,
      refundMode: 'khata',
      lines: [{ lineId, qtyMilli: 1000 }],
    },
    ownerToken
  );
  assert.equal(retRes.status, 200, JSON.stringify(retRes.body));
  assert.equal(retRes.body.creditNote.totalMinor, 105000);
  assert.equal(retRes.body.creditNote.newBalance, 120000);

  const stockAfterRet = await db.one<any>(
    `SELECT COALESCE(SUM(qty_milli), 0)::bigint AS q FROM stock_moves WHERE item_id = ? AND branch_id = ?`,
    [itemId, BRANCH_ID]
  );
  assert.equal(Number(stockAfterRet.q), 16000);

  // Analytics check
  const anRes = await api('GET', '/api/wholesale/analytics?datePreset=all', undefined, ownerToken);
  assert.equal(anRes.status, 200, JSON.stringify(anRes.body));
  assert.equal(anRes.body.kpis.grossSalesMinor, 525000);
  assert.equal(anRes.body.kpis.returnsMinor, 105000);
  assert.equal(anRes.body.kpis.outstandingReceivablesMinor, 120000);
  assert.equal(anRes.body.topBuyers.length, 1);
  assert.equal(anRes.body.topSkus.length, 1);

  // Print HTML & WhatsApp share
  const printRes = await api('GET', `/api/wholesale/invoices/${createdInvId}/print?paper=wholesale_a4`, undefined, ownerToken);
  assert.equal(printRes.status, 200);
  assert.ok(printRes.text.includes('Bulk Cotton Bale'));

  const waRes = await api('POST', `/api/wholesale/invoices/${createdInvId}/whatsapp-track`, { phone: '9876500001' }, ownerToken);
  assert.equal(waRes.status, 200);
  assert.ok(waRes.body.whatsappUrl.includes('wa.me/'));
});

test('4. Voiding inter-state IGST invoice restores branch stock and clears balance', async () => {
  const interInv = await api(
    'POST',
    '/api/wholesale/invoices',
    {
      wholesaleCustomerId: buyerInterId,
      lines: [
        {
          itemId,
          name: 'Bulk Cotton Bale',
          qtyMilli: 4000,
          priceMinor: 100000,
          taxRateBp: 500,
        },
      ],
      payment: { mode: 'cash', amountMinor: 420000 },
    },
    ownerToken
  );
  assert.equal(interInv.status, 200, JSON.stringify(interInv.body));
  assert.equal(interInv.body.invoice.intra, false);

  const voidRes = await api(
    'POST',
    `/api/wholesale/invoices/${interInv.body.invoice.id}/void`,
    { reason: 'Order cancelled by buyer' },
    ownerToken
  );
  assert.equal(voidRes.status, 200, JSON.stringify(voidRes.body));
  assert.equal(voidRes.body.invoice.status, 'voided');

  // Stock back to 16 bags (16000)
  const stockFinal = await db.one<any>(
    `SELECT COALESCE(SUM(qty_milli), 0)::bigint AS q FROM stock_moves WHERE item_id = ? AND branch_id = ?`,
    [itemId, BRANCH_ID]
  );
  assert.equal(Number(stockFinal.q), 16000);

  // Delete voided invoice -> returns 200 ok
  const delRes = await api('DELETE', `/api/wholesale/invoices/${interInv.body.invoice.id}`, undefined, ownerToken);
  assert.equal(delRes.status, 200, JSON.stringify(delRes.body));
  assert.equal(delRes.body.ok, true);
});
