import { requireFeature, requirePerm, requireUser } from '../auth.ts';
import { bad, forbidden, notFound, HtmlResponse, FileResponse, V, type Router } from '../http.ts';
import { newId } from '../security.ts';
import { j } from '../db/index.ts';
import { calcBill } from '../../../shared/tax.ts';
import { divRound } from '../../../shared/money.ts';
import { renderBillDoc, renderCreditNoteDoc, type PrintableBill, type PrintableCreditNote } from '../../../shared/bill.ts';
import { stateName } from '../../../shared/states.ts';
import { DEFAULT_CONFIG } from '../../../shared/types.ts';
import { qrSvg, upiUri } from '../../../shared/qr.ts';
import { normalizePhone } from '../../../shared/whatsapp.ts';
import { audit } from '../audit.ts';
import { resolveBranchScope } from '../branchScope.ts';
import { invalidateTodayDashboardCache } from './dashboard.ts';
import { generateInvoicePdf } from '../services/invoicePdfGenerator.ts';
import { assertBranchStockAvailable, syncItemStockStatus } from '../services/stockStatus.ts';

function istTodayStr(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function shiftIstDate(daysDelta: number): string {
  const now = new Date();
  now.setTime(now.getTime() + daysDelta * 86400000);
  return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function resolveDateRange(preset: string, fromDate?: string, toDate?: string): { from?: string; to?: string } {
  const cleanFrom = (fromDate || '').trim();
  const cleanTo = (toDate || '').trim();
  const p = (preset || '').trim().toLowerCase();
  const today = istTodayStr();

  if (p === 'today') return { from: today, to: today };
  if (p === 'yesterday') {
    const y = shiftIstDate(-1);
    return { from: y, to: y };
  }
  if (p === 'week') return { from: shiftIstDate(-6), to: today };
  if (p === 'month') {
    const monthStart = `${today.slice(0, 8)}01`;
    return { from: monthStart, to: today };
  }
  if (p === 'all') return {};
  return {
    ...(cleanFrom ? { from: cleanFrom } : {}),
    ...(cleanTo ? { to: cleanTo } : {}),
  };
}

function parseJsonSafe(val: any, fallback: any = null) {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(String(val));
  } catch {
    return fallback;
  }
}

function mapWholesaleInvoiceRow(r: any) {
  const totalMinor = Number(r.totalMinor ?? r.total_minor ?? 0);
  const paidMinor = Number(r.paidMinor ?? r.paid_minor ?? 0);
  const balanceMinor = Number(r.balanceMinor ?? r.balance_minor ?? Math.max(0, totalMinor - paidMinor));
  const status = String(r.status || 'posted');
  let paymentStatus = String(r.paymentStatus ?? r.payment_status ?? '');
  if (!paymentStatus) {
    if (status === 'voided' || status === 'cancelled') paymentStatus = 'voided';
    else if (balanceMinor <= 0) paymentStatus = 'paid';
    else if (paidMinor > 0) paymentStatus = 'partial';
    else paymentStatus = 'unpaid';
  }
  const returnedMinor = Number(r.returnedMinor ?? r.returned_minor ?? 0);

  return {
    id: r.id,
    source: r.source || 'wholesale',
    tenantId: r.tenantId ?? r.tenant_id,
    branchId: r.branchId ?? r.branch_id ?? null,
    branchName: r.branchName ?? r.branch_name ?? null,
    number: r.number,
    kind: r.kind || 'sale',
    status,
    bdate: r.bdate,
    wholesaleCustomerId: r.wholesaleCustomerId ?? r.wholesale_customer_id ?? null,
    customerName: r.customerName ?? r.customer_name ?? '',
    customerCompanyName: r.customerCompanyName ?? r.customer_company_name ?? r.customerName ?? r.customer_name ?? '',
    customerPhone: r.customerPhone ?? r.customer_phone ?? null,
    customerGstin: r.customerGstin ?? r.customer_gstin ?? null,
    customerStateCode: r.customerStateCode ?? r.customer_state_code ?? null,
    customerStateName: r.customerStateName ?? r.customer_state_name ?? null,
    billingAddress: r.billingAddress ?? r.billing_address ?? null,
    shippingAddress: r.shippingAddress ?? r.shipping_address ?? null,
    contactPerson: r.contactPerson ?? r.contact_person ?? null,
    placeState: r.placeState ?? r.place_state ?? '33',
    intra: r.intra !== false,
    subtotalMinor: Number(r.subtotalMinor ?? r.subtotal_minor ?? 0),
    itemDiscountMinor: Number(r.itemDiscountMinor ?? r.item_discount_minor ?? 0),
    billDiscountMinor: Number(r.billDiscountMinor ?? r.bill_discount_minor ?? 0),
    discountMinor: Number(r.discountMinor ?? r.discount_minor ?? 0),
    taxableMinor: Number(r.taxableMinor ?? r.taxable_minor ?? 0),
    cgstMinor: Number(r.cgstMinor ?? r.cgst_minor ?? 0),
    sgstMinor: Number(r.sgstMinor ?? r.sgst_minor ?? 0),
    igstMinor: Number(r.igstMinor ?? r.igst_minor ?? 0),
    roundOffMinor: Number(r.roundOffMinor ?? r.round_off_minor ?? 0),
    totalMinor,
    paidMinor,
    balanceMinor,
    returnedMinor,
    cogsMinor: Number(r.cogsMinor ?? r.cogs_minor ?? 0),
    grossProfitMinor: Number(r.grossProfitMinor ?? r.gross_profit_minor ?? 0),
    paymentStatus,
    paymentTerms: r.paymentTerms ?? r.payment_terms ?? null,
    shareToken: r.shareToken ?? r.share_token ?? null,
    notes: r.notes ?? null,
    voidReason: r.voidReason ?? r.void_reason ?? null,
    voidedAt: r.voidedAt ?? r.voided_at ?? null,
    whatsappSendCount: Number(r.whatsappSendCount ?? r.whatsapp_send_count ?? 0),
    lineCount: Number(r.lineCount ?? r.line_count ?? 0),
    payments: Array.isArray(r.payments) ? r.payments : parseJsonSafe(r.payments, []),
    creditNotes: Array.isArray(r.creditNotes ?? r.credit_notes)
      ? (r.creditNotes ?? r.credit_notes)
      : parseJsonSafe(r.creditNotes ?? r.credit_notes, []),
    createdAt: r.createdAt ?? r.created_at,
    updatedAt: r.updatedAt ?? r.updated_at,
  };
}

async function resolveShopAndBranch(db: any, tenantId: string, preferredBranchId?: string | null) {
  const shop = await db.one('SELECT * FROM tenants WHERE id = ?', [tenantId]);
  if (!shop) throw notFound('Store tenant');

  let branch: any = null;
  if (preferredBranchId && preferredBranchId.toLowerCase() !== 'all') {
    branch = await db.one(
      'SELECT id, code, name, address, phone, gstin FROM branches WHERE tenant_id = ? AND (id = ? OR UPPER(code) = UPPER(?)) AND deleted_at IS NULL LIMIT 1',
      [tenantId, preferredBranchId, preferredBranchId]
    );
  }
  if (!branch) {
    branch = await db.one(
      "SELECT id, code, name, address, phone, gstin FROM branches WHERE tenant_id = ? AND deleted_at IS NULL ORDER BY (code = 'MAIN') DESC, created_at ASC LIMIT 1",
      [tenantId]
    );
  }
  return { shop, branch };
}

async function nextWholesaleSeriesNumber(q: any, tenantId: string, branchId: string, prefix: string): Promise<string> {
  const cleanPrefix = (prefix || 'WH').trim().toUpperCase();
  while (true) {
    const seriesRow: any = await q.one(
      `INSERT INTO number_series (tenant_id, branch_id, series, next_no)
       VALUES (?, ?, ?, 2)
       ON CONFLICT (tenant_id, branch_id, series) DO UPDATE SET next_no = number_series.next_no + 1
       RETURNING (next_no - 1) AS assigned_no`,
      [tenantId, branchId, cleanPrefix]
    );
    const seqNo = Number(seriesRow?.assignedNo ?? seriesRow?.assigned_no ?? 1);
    const candidate = `${cleanPrefix}-${1000 + seqNo}`;
    const coll1 = await q.one('SELECT id FROM wholesale_invoices WHERE tenant_id = ? AND number = ? LIMIT 1', [tenantId, candidate]);
    const coll2 = await q.one('SELECT id FROM invoices WHERE tenant_id = ? AND number = ? LIMIT 1', [tenantId, candidate]);
    const coll3 = await q.one('SELECT id FROM wholesale_returns WHERE tenant_id = ? AND return_number = ? LIMIT 1', [tenantId, candidate]);
    if (!coll1 && !coll2 && !coll3) {
      return candidate;
    }
  }
}

function buildPrintableFromWholesaleInvoice(
  inv: any,
  lines: any[],
  payments: any[],
  shop: any,
  paperOverride?: string
): { printable: PrintableBill; paper: string; shop: any } {
  const shopProfiles = parseJsonSafe(shop.invoiceProfiles ?? shop.invoice_profiles, null);
  const wholesaleProfile = shopProfiles?.wholesale || parseJsonSafe(inv.profileSnapshot ?? inv.profile_snapshot, null) || {};
  const customObj = parseJsonSafe(inv.custom, {}) || {};

  const paper = paperOverride ? String(paperOverride) : (wholesaleProfile?.paper || 'wholesale_a4');
  const displayName = (
    wholesaleProfile?.displayName ||
    shop.wholesaleBusinessName ||
    shop.wholesale_business_name ||
    shop.name
  ).trim();
  const legalName = (wholesaleProfile?.legalName || '').trim() || null;

  const custStateCode =
    inv.customerStateCode ??
    inv.customer_state_code ??
    (inv.customerGstin || inv.customer_gstin ? String(inv.customerGstin ?? inv.customer_gstin).slice(0, 2) : null) ??
    (inv.placeState ?? inv.place_state ?? null);
  const custStateName = (
    inv.customerStateName ??
    inv.customer_state_name ??
    (custStateCode ? stateName(String(custStateCode)) : '')
  ).trim();

  const billingAddress = inv.billingAddress ?? inv.billing_address ?? customObj.billingAddress ?? null;
  const shippingAddress = inv.shippingAddress ?? inv.shipping_address ?? customObj.shippingAddress ?? billingAddress;
  const contactPerson = inv.contactPerson ?? inv.contact_person ?? customObj.contactPerson ?? null;
  const createdAt = inv.createdAt ?? inv.created_at ?? new Date().toISOString();

  const printable: PrintableBill = {
    number: inv.number,
    kind: 'sale',
    invoiceType: 'wholesale',
    status: inv.status,
    dateText: new Date(createdAt).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'short',
    }),
    shop: {
      name: displayName || legalName || shop.name,
      address: wholesaleProfile?.address || shop.address,
      phone: wholesaleProfile?.phone || shop.phone,
      gstin: wholesaleProfile?.gstin || shop.gstin,
      upiId: shop.upiId ?? shop.upi_id,
      logoUrl: wholesaleProfile?.logoUrl || shop.logoUrl || shop.logo_url || null,
    },
    customer: (inv.customerName ?? inv.customer_name)
      ? {
          name: inv.customerName ?? inv.customer_name,
          phone: inv.customerPhone ?? inv.customer_phone ?? null,
          gstin: inv.customerGstin ?? inv.customer_gstin ?? null,
          address: billingAddress,
          shippingAddress,
          contactPerson,
          stateCode: custStateCode ? String(custStateCode) : null,
          stateName: custStateName || null,
        }
      : null,
    lines: lines.map((l: any) => {
      const priceMinor = Number(l.sellingPriceMinor ?? l.selling_price_minor ?? l.priceMinor ?? l.price_minor ?? 0);
      const discountMinor = Number(l.discountMinor ?? l.discount_minor ?? 0);
      const qtyMilli = Number(l.qtyMilli ?? l.qty_milli ?? 0);
      return {
        name: l.name,
        hsn: l.hsn,
        unit: l.unit,
        qtyMilli,
        priceMinor,
        mrpMinor: priceMinor,
        discountMinor,
        taxRateBp: Number(l.taxRateBp ?? l.tax_rate_bp ?? 0),
        taxableMinor: Number(l.taxableMinor ?? l.taxable_minor ?? 0),
        cgstMinor: Number(l.cgstMinor ?? l.cgst_minor ?? 0),
        sgstMinor: Number(l.sgstMinor ?? l.sgst_minor ?? 0),
        igstMinor: Number(l.igstMinor ?? l.igst_minor ?? 0),
        totalMinor: Number(l.totalMinor ?? l.total_minor ?? 0),
      };
    }),
    totals: {
      subtotalMinor: Number(inv.subtotalMinor ?? inv.subtotal_minor ?? 0),
      discountMinor: Number(inv.discountMinor ?? inv.discount_minor ?? 0),
      taxableMinor: Number(inv.taxableMinor ?? inv.taxable_minor ?? 0),
      cgstMinor: Number(inv.cgstMinor ?? inv.cgst_minor ?? 0),
      sgstMinor: Number(inv.sgstMinor ?? inv.sgst_minor ?? 0),
      igstMinor: Number(inv.igstMinor ?? inv.igst_minor ?? 0),
      roundOffMinor: Number(inv.roundOffMinor ?? inv.round_off_minor ?? 0),
      totalMinor: Number(inv.totalMinor ?? inv.total_minor ?? 0),
      paidMinor: Number(inv.paidMinor ?? inv.paid_minor ?? 0),
      balanceMinor: Number(inv.balanceMinor ?? inv.balance_minor ?? 0),
    },
    payments: payments.map((p: any) => ({
      method: p.mode || p.method || 'cash',
      amountMinor: Number(p.amountMinor ?? p.amount_minor ?? 0),
    })),
    customFields: customObj,
    intra: Boolean(inv.intra !== false),
    wholesale: {
      invoiceType: 'wholesale',
      displayName: displayName || legalName || shop.name,
      legalName,
      logoUrl: wholesaleProfile?.logoUrl || null,
      phone: wholesaleProfile?.phone || shop.phone || null,
      email: wholesaleProfile?.email || null,
      gstin: wholesaleProfile?.gstin || shop.gstin || null,
      address: wholesaleProfile?.address || shop.address || null,
      paymentTerms: inv.paymentTerms ?? inv.payment_terms ?? customObj.paymentTerms ?? 'Due on Receipt',
      billingAddress,
      shippingAddress,
      contactPerson,
      customerState: custStateName || null,
      customerStateCode: custStateCode ? String(custStateCode) : null,
      terms: wholesaleProfile?.terms || null,
      jurisdiction: wholesaleProfile?.jurisdiction || null,
    },
  };

  return { printable, paper, shop };
}

export function registerWholesaleInvoices(r: Router) {
  // 1. GET /api/wholesale/invoices — list Wholesale Invoices & Credit Notes
  r.get('/api/wholesale/invoices', requireFeature('wholesale'), requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);
    const preset = String(ctx.query.datePreset || ctx.query.preset || '').trim();
    const { from, to } = resolveDateRange(preset, ctx.query.fromDate as string, ctx.query.toDate as string);
    const statusFilter = String(ctx.query.status || 'all').trim().toLowerCase();
    const customerId = String(ctx.query.customerId || '').trim();
    const qStr = String(ctx.query.q || '').trim().toLowerCase();
    const limit = Math.min(1000, Math.max(1, parseInt(String(ctx.query.limit || '300'), 10) || 300));

    // Fetch dedicated wholesale_invoices
    let sql = `
      SELECT
        wi.*,
        'wholesale' AS source,
        br.name AS branch_name,
        COALESCE((SELECT COUNT(*)::int FROM wholesale_invoice_lines wil WHERE wil.wholesale_invoice_id = wi.id), 0) AS line_count,
        COALESCE((SELECT SUM(wr.total_minor) FROM wholesale_returns wr WHERE wr.wholesale_invoice_id = wi.id AND wr.status = 'posted'), 0)::bigint AS returned_minor,
        COALESCE((SELECT json_agg(json_build_object('id', wp.id, 'receiptNumber', wp.receipt_number, 'mode', wp.mode, 'amountMinor', wp.amount_minor, 'reference', wp.reference_no, 'bdate', wp.bdate, 'paymentKind', wp.payment_kind, 'status', wp.status, 'createdAt', wp.created_at) ORDER BY wp.created_at DESC)
                  FROM wholesale_payments wp WHERE wp.wholesale_invoice_id = wi.id AND wp.status = 'posted'), '[]'::json) AS payments,
        COALESCE((SELECT json_agg(json_build_object('id', wr.id, 'number', wr.return_number, 'totalMinor', wr.total_minor, 'bdate', wr.bdate, 'reason', wr.reason, 'restock', wr.restock, 'status', wr.status) ORDER BY wr.created_at DESC)
                  FROM wholesale_returns wr WHERE wr.wholesale_invoice_id = wi.id), '[]'::json) AS credit_notes
      FROM wholesale_invoices wi
      LEFT JOIN branches br ON br.id = wi.branch_id
      WHERE wi.tenant_id = ?
    `;
    const params: unknown[] = [tenantId];

    if (scope.branchId) {
      sql += ' AND wi.branch_id = ?';
      params.push(scope.branchId);
    }
    if (from) {
      sql += ' AND wi.bdate >= ?';
      params.push(from);
    }
    if (to) {
      sql += ' AND wi.bdate <= ?';
      params.push(to);
    }
    if (customerId) {
      sql += ' AND wi.wholesale_customer_id = ?';
      params.push(customerId);
    }
    if (qStr) {
      sql += ` AND (
        lower(wi.number) LIKE ?
        OR lower(COALESCE(wi.customer_name, '')) LIKE ?
        OR lower(COALESCE(wi.customer_company_name, '')) LIKE ?
        OR COALESCE(wi.customer_phone, '') LIKE ?
        OR lower(COALESCE(wi.customer_gstin, '')) LIKE ?
      )`;
      const pat = `%${qStr}%`;
      params.push(pat, pat, pat, pat, pat);
    }
    sql += ' ORDER BY wi.created_at DESC LIMIT ?';
    params.push(limit);

    const whRows = await ctx.db.query(sql, params);

    // Also load any legacy wholesale invoices that live in `invoices` table (created prior to /api/wholesale/invoices or via /api/invoices)
    let legacySql = `
      SELECT
        i.id, i.tenant_id, i.branch_id, br.name AS branch_name, i.number, i.kind, i.status, i.bdate,
        i.wholesale_customer_id, i.customer_name, wc.company_name AS customer_company_name,
        i.customer_phone, i.customer_gstin, wc.state_code AS customer_state_code,
        i.place_state, i.intra,
        i.subtotal_minor, i.discount_minor, i.taxable_minor, i.cgst_minor, i.sgst_minor, i.igst_minor,
        i.round_off_minor, i.total_minor, i.paid_minor, i.balance_minor,
        i.payment_status, i.share_token, i.custom, i.void_reason, i.voided_at,
        i.created_at, i.created_at AS updated_at,
        'legacy' AS source,
        COALESCE((SELECT COUNT(*)::int FROM invoice_lines il WHERE il.invoice_id = i.id), 0) AS line_count,
        COALESCE((SELECT SUM(cn.total_minor) FROM invoices cn WHERE cn.linked_invoice_id = i.id AND cn.status = 'posted'), 0)::bigint AS returned_minor,
        COALESCE((SELECT json_agg(json_build_object('id', p.id, 'mode', p.method, 'amountMinor', p.amount_minor, 'createdAt', p.created_at))
                  FROM payments p WHERE p.invoice_id = i.id), '[]'::json) AS payments,
        COALESCE((SELECT json_agg(json_build_object('id', cn.id, 'number', cn.number, 'totalMinor', cn.total_minor, 'bdate', cn.bdate, 'status', cn.status))
                  FROM invoices cn WHERE cn.linked_invoice_id = i.id), '[]'::json) AS credit_notes
      FROM invoices i
      LEFT JOIN branches br ON br.id = i.branch_id
      LEFT JOIN wholesale_customers wc ON wc.id = i.wholesale_customer_id
      WHERE i.tenant_id = ?
        AND (i.invoice_type = 'wholesale' OR i.wholesale_customer_id IS NOT NULL)
        AND i.kind = 'sale'
    `;
    const legacyParams: unknown[] = [tenantId];
    if (scope.branchId) {
      legacySql += ' AND i.branch_id = ?';
      legacyParams.push(scope.branchId);
    }
    if (from) {
      legacySql += ' AND i.bdate >= ?';
      legacyParams.push(from);
    }
    if (to) {
      legacySql += ' AND i.bdate <= ?';
      legacyParams.push(to);
    }
    if (customerId) {
      legacySql += ' AND i.wholesale_customer_id = ?';
      legacyParams.push(customerId);
    }
    if (qStr) {
      legacySql += ` AND (
        lower(i.number) LIKE ?
        OR lower(COALESCE(i.customer_name, '')) LIKE ?
        OR COALESCE(i.customer_phone, '') LIKE ?
        OR lower(COALESCE(i.customer_gstin, '')) LIKE ?
      )`;
      const pat = `%${qStr}%`;
      legacyParams.push(pat, pat, pat, pat);
    }
    legacySql += ' ORDER BY i.created_at DESC LIMIT ?';
    legacyParams.push(limit);

    const legacyRows = await ctx.db.query(legacySql, legacyParams);

    const allMapped = [...whRows.map(mapWholesaleInvoiceRow), ...legacyRows.map(mapWholesaleInvoiceRow)]
      .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

    // Fetch Credit Notes (wholesale_returns)
    let cnSql = `
      SELECT
        wr.*,
        wi.number AS parent_invoice_number,
        wi.customer_name,
        wi.customer_company_name,
        wi.customer_phone,
        wi.customer_gstin,
        br.name AS branch_name
      FROM wholesale_returns wr
      LEFT JOIN wholesale_invoices wi ON wi.id = wr.wholesale_invoice_id
      LEFT JOIN branches br ON br.id = wr.branch_id
      WHERE wr.tenant_id = ?
    `;
    const cnParams: unknown[] = [tenantId];
    if (scope.branchId) {
      cnSql += ' AND wr.branch_id = ?';
      cnParams.push(scope.branchId);
    }
    if (from) {
      cnSql += ' AND wr.bdate >= ?';
      cnParams.push(from);
    }
    if (to) {
      cnSql += ' AND wr.bdate <= ?';
      cnParams.push(to);
    }
    if (customerId) {
      cnSql += ' AND wr.wholesale_customer_id = ?';
      cnParams.push(customerId);
    }
    if (qStr) {
      cnSql += ` AND (
        lower(wr.return_number) LIKE ?
        OR lower(COALESCE(wi.number, '')) LIKE ?
        OR lower(COALESCE(wi.customer_name, '')) LIKE ?
      )`;
      const pat = `%${qStr}%`;
      cnParams.push(pat, pat, pat);
    }
    cnSql += ' ORDER BY wr.created_at DESC LIMIT ?';
    cnParams.push(limit);

    const creditNoteRows = await ctx.db.query(cnSql, cnParams);

    // Filter invoices by statusFilter
    const filteredInvoices = allMapped.filter((inv) => {
      if (statusFilter === 'all') return true;
      if (statusFilter === 'posted') return inv.status === 'posted';
      if (statusFilter === 'voided') return inv.status === 'voided' || inv.status === 'cancelled';
      if (statusFilter === 'unpaid') return inv.status === 'posted' && inv.balanceMinor > 0 && inv.paidMinor === 0;
      if (statusFilter === 'partial') return inv.status === 'posted' && inv.balanceMinor > 0 && inv.paidMinor > 0;
      if (statusFilter === 'unpaid_partial') return inv.status === 'posted' && inv.balanceMinor > 0;
      if (statusFilter === 'paid') return inv.status === 'posted' && inv.balanceMinor <= 0;
      if (statusFilter === 'credit_notes') return inv.creditNotes.length > 0;
      return true;
    });

    return {
      invoices: filteredInvoices.slice(0, limit),
      creditNotes: creditNoteRows.map((c: any) => ({
        id: c.id,
        wholesaleInvoiceId: c.wholesaleInvoiceId ?? c.wholesale_invoice_id,
        parentInvoiceNumber: c.parentInvoiceNumber ?? c.parent_invoice_number ?? null,
        wholesaleCustomerId: c.wholesaleCustomerId ?? c.wholesale_customer_id ?? null,
        customerName: c.customerName ?? c.customer_name ?? '',
        customerCompanyName: c.customerCompanyName ?? c.customer_company_name ?? '',
        customerPhone: c.customerPhone ?? c.customer_phone ?? null,
        customerGstin: c.customerGstin ?? c.customer_gstin ?? null,
        branchId: c.branchId ?? c.branch_id ?? null,
        branchName: c.branchName ?? c.branch_name ?? null,
        returnNumber: c.returnNumber ?? c.return_number,
        bdate: c.bdate,
        reason: c.reason,
        condition: c.condition,
        restock: Boolean(c.restock),
        totalQtyMilli: Number(c.totalQtyMilli ?? c.total_qty_milli ?? 0),
        taxableMinor: Number(c.taxableMinor ?? c.taxable_minor ?? 0),
        cgstMinor: Number(c.cgstMinor ?? c.cgst_minor ?? 0),
        sgstMinor: Number(c.sgstMinor ?? c.sgst_minor ?? 0),
        igstMinor: Number(c.igstMinor ?? c.igst_minor ?? 0),
        totalMinor: Number(c.totalMinor ?? c.total_minor ?? 0),
        refundAmountMinor: Number(c.refundAmountMinor ?? c.refund_amount_minor ?? 0),
        refundMode: c.refundMode ?? c.refund_mode ?? null,
        balanceAdjustedMinor: Number(c.balanceAdjustedMinor ?? c.balance_adjusted_minor ?? 0),
        status: c.status || 'posted',
        createdAt: c.createdAt ?? c.created_at,
      })),
    };
  });

  // 2. GET /api/wholesale/invoices/:id — full detail drawer payload
  r.get('/api/wholesale/invoices/:id', requireFeature('wholesale'), requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const inv = await ctx.db.one<any>(
      `SELECT wi.*, br.name AS branch_name, 'wholesale' AS source
       FROM wholesale_invoices wi
       LEFT JOIN branches br ON br.id = wi.branch_id
       WHERE wi.id = ? AND wi.tenant_id = ?`,
      [ctx.params.id, tenantId]
    );

    if (inv) {
      const lines = await ctx.db.query<any>(
        'SELECT * FROM wholesale_invoice_lines WHERE wholesale_invoice_id = ? ORDER BY pos ASC',
        [inv.id]
      );
      const payments = await ctx.db.query<any>(
        'SELECT * FROM wholesale_payments WHERE wholesale_invoice_id = ? ORDER BY created_at DESC',
        [inv.id]
      );
      const returns = await ctx.db.query<any>(
        `SELECT wr.*,
                COALESCE((SELECT json_agg(json_build_object(
                  'id', wrl.id,
                  'wholesaleInvoiceLineId', wrl.wholesale_invoice_line_id,
                  'itemId', wrl.item_id,
                  'name', wrl.name,
                  'qtyMilli', wrl.qty_milli,
                  'totalMinor', wrl.total_minor,
                  'restock', wrl.restock
                )) FROM wholesale_return_lines wrl WHERE wrl.wholesale_return_id = wr.id), '[]'::json) AS lines
         FROM wholesale_returns wr
         WHERE wr.wholesale_invoice_id = ? ORDER BY wr.created_at DESC`,
        [inv.id]
      );
      const customer = inv.wholesale_customer_id || inv.wholesaleCustomerId
        ? await ctx.db.one<any>('SELECT * FROM wholesale_customers WHERE id = ? AND tenant_id = ?', [
            inv.wholesale_customer_id ?? inv.wholesaleCustomerId,
            tenantId,
          ])
        : null;

      return {
        invoice: mapWholesaleInvoiceRow(inv),
        lines: lines.map((l: any) => ({
          id: l.id,
          itemId: l.itemId ?? l.item_id,
          name: l.name,
          sku: l.sku ?? null,
          hsn: l.hsn ?? null,
          unit: l.unit ?? 'pcs',
          qtyMilli: Number(l.qtyMilli ?? l.qty_milli ?? 0),
          sellingPriceMinor: Number(l.sellingPriceMinor ?? l.selling_price_minor ?? 0),
          costPriceMinor: Number(l.costPriceMinor ?? l.cost_price_minor ?? 0),
          discountMinor: Number(l.discountMinor ?? l.discount_minor ?? 0),
          taxRateBp: Number(l.taxRateBp ?? l.tax_rate_bp ?? 0),
          taxableMinor: Number(l.taxableMinor ?? l.taxable_minor ?? 0),
          cgstMinor: Number(l.cgstMinor ?? l.cgst_minor ?? 0),
          sgstMinor: Number(l.sgstMinor ?? l.sgst_minor ?? 0),
          igstMinor: Number(l.igstMinor ?? l.igst_minor ?? 0),
          totalMinor: Number(l.totalMinor ?? l.total_minor ?? 0),
          cogsMinor: Number(l.cogsMinor ?? l.cogs_minor ?? 0),
          profitMinor: Number(l.profitMinor ?? l.profit_minor ?? 0),
        })),
        payments: payments.map((p: any) => ({
          id: p.id,
          receiptNumber: p.receiptNumber ?? p.receipt_number,
          mode: p.mode,
          amountMinor: Number(p.amountMinor ?? p.amount_minor ?? 0),
          reference: p.referenceNo ?? p.reference_no ?? null,
          note: p.note ?? null,
          bdate: p.bdate,
          paymentKind: p.paymentKind ?? p.payment_kind ?? 'settlement',
          status: p.status || 'posted',
          createdAt: p.createdAt ?? p.created_at,
        })),
        returns: returns.map((ret: any) => ({
          id: ret.id,
          returnNumber: ret.returnNumber ?? ret.return_number,
          bdate: ret.bdate,
          reason: ret.reason,
          condition: ret.condition,
          restock: Boolean(ret.restock),
          totalQtyMilli: Number(ret.totalQtyMilli ?? ret.total_qty_milli ?? 0),
          totalMinor: Number(ret.totalMinor ?? ret.total_minor ?? 0),
          refundAmountMinor: Number(ret.refundAmountMinor ?? ret.refund_amount_minor ?? 0),
          balanceAdjustedMinor: Number(ret.balanceAdjustedMinor ?? ret.balance_adjusted_minor ?? 0),
          lines: Array.isArray(ret.lines) ? ret.lines : parseJsonSafe(ret.lines, []),
          createdAt: ret.createdAt ?? ret.created_at,
        })),
        customer,
      };
    }

    // Fallback to legacy invoice row in `invoices`
    const legacy = await ctx.db.one<any>(
      `SELECT i.*, br.name AS branch_name, 'legacy' AS source
       FROM invoices i
       LEFT JOIN branches br ON br.id = i.branch_id
       WHERE i.id = ? AND i.tenant_id = ?`,
      [ctx.params.id, tenantId]
    );
    if (!legacy) throw notFound('Wholesale invoice');

    const legacyLines = await ctx.db.query<any>('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY pos ASC', [legacy.id]);
    const legacyPays = await ctx.db.query<any>('SELECT * FROM payments WHERE invoice_id = ? ORDER BY created_at DESC', [legacy.id]);
    return {
      invoice: mapWholesaleInvoiceRow(legacy),
      lines: legacyLines.map((l: any) => ({
        id: l.id,
        itemId: l.itemId ?? l.item_id,
        name: l.name,
        hsn: l.hsn ?? null,
        unit: l.unit ?? 'pcs',
        qtyMilli: Number(l.qtyMilli ?? l.qty_milli ?? 0),
        sellingPriceMinor: Number(l.priceMinor ?? l.price_minor ?? 0),
        costPriceMinor: 0,
        discountMinor: Number(l.discountMinor ?? l.discount_minor ?? 0),
        taxRateBp: Number(l.taxRateBp ?? l.tax_rate_bp ?? 0),
        taxableMinor: Number(l.taxableMinor ?? l.taxable_minor ?? 0),
        cgstMinor: Number(l.cgstMinor ?? l.cgst_minor ?? 0),
        sgstMinor: Number(l.sgstMinor ?? l.sgst_minor ?? 0),
        igstMinor: Number(l.igstMinor ?? l.igst_minor ?? 0),
        totalMinor: Number(l.totalMinor ?? l.total_minor ?? 0),
        cogsMinor: 0,
        profitMinor: 0,
      })),
      payments: legacyPays.map((p: any) => ({
        id: p.id,
        receiptNumber: null,
        mode: p.method,
        amountMinor: Number(p.amountMinor ?? p.amount_minor ?? 0),
        reference: p.ref ?? null,
        bdate: legacy.bdate,
        paymentKind: 'settlement',
        status: 'posted',
        createdAt: p.createdAt ?? p.created_at,
      })),
      returns: [],
      customer: null,
    };
  });

  // 3. POST /api/wholesale/invoices — Atomic B2B Wholesale Invoice Creation
  r.post('/api/wholesale/invoices', requireFeature('wholesale'), requirePerm('sell'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const b = ctx.body ?? {};
    const scope = await resolveBranchScope(ctx);

    const requestedBranch = V.optStr(b.branchId ?? b.branch_id, 'Branch ID', 60) || scope.branchId;
    const { shop, branch } = await resolveShopAndBranch(ctx.db, tenantId, requestedBranch);
    if (!branch) throw bad('No active branch found for this store.', 'NO_BRANCH');
    const invoiceBranchId = branch.id;
    const location = branch.code || ctx.user!.assignedLocation || 'MAIN';

    const wholesaleCustomerId = V.str(
      b.wholesaleCustomerId ?? b.wholesale_customer_id ?? b.customerId,
      'Wholesale customer',
      { min: 1, max: 60 }
    );

    const rawLines = Array.isArray(b.lines) ? b.lines : [];
    if (rawLines.length === 0) throw bad('At least one product line is required.', 'VALIDATION');

    const billDiscountMinor = V.int(b.billDiscountMinor ?? b.bill_discount_minor ?? 0, 'Bill discount', { min: 0 });
    const applyGst = b.applyGst !== false && shop.gstEnabled !== false && shop.gst_enabled !== false;
    const notes = V.optStr(b.notes, 'Notes', 500) || null;

    const shopProfiles = parseJsonSafe(shop.invoiceProfiles ?? shop.invoice_profiles, null);
    const wholesaleProfile = shopProfiles?.wholesale || {};
    const shopGstin = (wholesaleProfile?.gstin || shop.gstin || '').trim().toUpperCase();
    const fallbackShopState = String(shop.stateCode ?? shop.state_code ?? '33').padStart(2, '0');
    const shopStateCode = shopGstin.length >= 2 ? shopGstin.slice(0, 2) : fallbackShopState;

    const formattedLines = rawLines.map((l: any, idx: number) => {
      const name = V.str(l.name, `Line ${idx + 1} name`, { min: 1, max: 160 });
      const qtyMilli = V.int(l.qtyMilli ?? l.qty_milli, `Line ${idx + 1} qty`, { min: 1 });
      const priceMinor = V.int(l.priceMinor ?? l.price_minor, `Line ${idx + 1} rate`, { min: 0 });
      const discountMinor = V.int(l.discountMinor ?? l.discount_minor ?? 0, `Line ${idx + 1} discount`, { min: 0 });
      const rawRate = l.taxRateBpOverride ?? l.taxRateBp ?? l.tax_rate_bp ?? 500;
      const taxRateBp = applyGst ? V.int(rawRate, `Line ${idx + 1} tax rate`, { min: 0, max: 10000 }) : 0;
      return {
        itemId: V.optStr(l.itemId ?? l.item_id, `Line ${idx + 1} itemId`, 60),
        variantId: V.optStr(l.variantId ?? l.variant_id, `Line ${idx + 1} variantId`, 60),
        name,
        hsn: V.optStr(l.hsn, 'HSN', 20) || (applyGst ? '6204' : null),
        unit: V.optStr(l.unit, 'Unit', 20) || 'pcs',
        qtyMilli,
        priceMinor,
        discountMinor,
        taxRateBp,
      };
    });

    // Normalize payment input (single `payment` or array `payments`)
    let paidInputMinor = 0;
    let initialMode: 'cash' | 'upi' | 'cheque' | 'bank' | 'card' = 'cash';
    let initialReference: string | null = null;
    if (b.payment && typeof b.payment === 'object') {
      const rawMode = String(b.payment.mode || b.payment.method || 'cash').toLowerCase();
      if (rawMode !== 'credit') {
        paidInputMinor = V.int(b.payment.amountMinor ?? 0, 'Payment amount', { min: 0 });
        initialMode = V.oneOf(rawMode, 'Payment mode', ['cash', 'upi', 'cheque', 'bank', 'card'] as const, 'cash');
        initialReference = V.optStr(b.payment.reference, 'Payment reference', 120) || null;
      }
    } else if (Array.isArray(b.payments)) {
      for (const p of b.payments) {
        const rawMode = String(p.mode ?? p.method ?? 'cash').toLowerCase();
        if (rawMode === 'credit') continue;
        const amt = V.int(p.amountMinor ?? 0, 'Payment amount', { min: 0 });
        if (amt > 0) {
          paidInputMinor += amt;
          initialMode = V.oneOf(rawMode, 'Payment mode', ['cash', 'upi', 'cheque', 'bank', 'card'] as const, 'cash');
          if (!initialReference && p.reference) initialReference = String(p.reference).slice(0, 120);
        }
      }
    }

    const bdate = V.optStr(b.bdate, 'Business date', 10) || istTodayStr();

    const result = await ctx.db.tx(async (q) => {
      // Lock & fetch wholesale customer + compute unpaid dues across both tables
      const wcRow = await q.one<any>(
        `SELECT wc.*,
                (COALESCE((SELECT SUM(wi.balance_minor) FROM wholesale_invoices wi WHERE wi.wholesale_customer_id = wc.id AND wi.tenant_id = wc.tenant_id AND wi.status = 'posted'), 0)
                 + COALESCE((SELECT SUM(i.balance_minor) FROM invoices i WHERE (i.wholesale_customer_id = wc.id OR i.party_id = wc.id) AND i.tenant_id = wc.tenant_id AND i.status = 'posted'), 0))::bigint AS unpaid_dues_minor
         FROM wholesale_customers wc
         WHERE wc.id = ? AND wc.tenant_id = ? FOR UPDATE`,
        [wholesaleCustomerId, tenantId]
      );
      if (!wcRow) throw notFound('Wholesale customer');

      // Check branch stock for all tracked itemIds using FOR UPDATE lock inside assertBranchStockAvailable
      const reqQtyByItem = new Map<string, number>();
      for (const fl of formattedLines) {
        if (fl.itemId) {
          reqQtyByItem.set(fl.itemId, (reqQtyByItem.get(fl.itemId) || 0) + fl.qtyMilli);
        }
      }
      if (reqQtyByItem.size > 0) {
        await assertBranchStockAvailable(q, {
          tenantId,
          branchId: invoiceBranchId,
          branchCode: location,
          requestedQtyByItem: reqQtyByItem,
        });
      }

      // Fetch item cost prices & SKUs
      const itemMetaMap = new Map<string, { costMinor: number; sku: string | null }>();
      for (const itemId of reqQtyByItem.keys()) {
        const ir = await q.one<any>('SELECT id, cost_minor, sku FROM items WHERE id = ? AND tenant_id = ?', [itemId, tenantId]);
        if (ir) {
          itemMetaMap.set(itemId, {
            costMinor: Number(ir.costMinor ?? ir.cost_minor ?? 0),
            sku: ir.sku ?? null,
          });
        }
      }

      const custGstin = (b.customerGstin || wcRow.gstin || '').trim().toUpperCase() || null;
      const custStateCode =
        (b.customerStateCode ? String(b.customerStateCode).padStart(2, '0') : null) ||
        (custGstin && custGstin.length >= 2 ? custGstin.slice(0, 2) : null) ||
        (wcRow.stateCode ?? wcRow.state_code ? String(wcRow.stateCode ?? wcRow.state_code).padStart(2, '0') : null);
      const isIntra =
        typeof b.intra === 'boolean'
          ? b.intra
          : !(custStateCode && custStateCode !== shopStateCode);

      const calc = calcBill(
        formattedLines.map((l: any) => ({
          qtyMilli: l.qtyMilli,
          priceMinor: l.priceMinor,
          discountMinor: l.discountMinor,
          taxRateBp: l.taxRateBp,
          inclusive: false,
        })),
        {
          intraState: isIntra,
          billDiscountMinor,
          roundTotal: 'rupee',
        }
      );

      const paidMinor = Math.min(paidInputMinor, calc.totalMinor);
      const balanceMinor = Math.max(0, calc.totalMinor - paidMinor);
      const paymentStatus = balanceMinor === 0 ? 'paid' : paidMinor > 0 ? 'partial' : 'unpaid';

      // Credit limit enforcement
      const creditLimitMinor = Number(wcRow.creditLimitMinor ?? wcRow.credit_limit_minor ?? 0);
      const existingDuesMinor = Number(wcRow.unpaidDuesMinor ?? wcRow.unpaid_dues_minor ?? 0);
      if (creditLimitMinor > 0 && balanceMinor > 0) {
        const availableCredit = Math.max(0, creditLimitMinor - existingDuesMinor);
        if (balanceMinor > availableCredit) {
          throw bad(
            `Credit limit exceeded! Available credit: ₹${(availableCredit / 100).toFixed(2)}, requested balance: ₹${(balanceMinor / 100).toFixed(2)}.`,
            'CREDIT_LIMIT_EXCEEDED',
            { creditLimitMinor, existingDuesMinor, availableCreditMinor: availableCredit, requestedBalanceMinor: balanceMinor }
          );
        }
      }

      const prefix = String(wholesaleProfile?.invoicePrefix || 'WH').trim().toUpperCase() || 'WH';
      const assignedNumber = await nextWholesaleSeriesNumber(q, tenantId, invoiceBranchId, prefix);
      const invoiceId = newId('whi');
      const shareToken = newId('tok');

      const custName = (b.customerName || wcRow.name || wcRow.companyName || wcRow.company_name || '').trim();
      const custCompany = (wcRow.companyName ?? wcRow.company_name ?? custName).trim();
      const custPhone = b.customerPhone || wcRow.phone || null;
      const billingAddr = b.billingAddress || wcRow.billingAddress || wcRow.billing_address || null;
      const shippingAddr = (b.shippingAddress || wcRow.shippingAddress || wcRow.shipping_address || billingAddr || '').trim() || null;
      const contactPerson = b.contactPerson || wcRow.contactPerson || wcRow.contact_person || null;
      const custStateName = (b.customerState || (custStateCode ? stateName(custStateCode) : '') || '').trim() || null;
      const itemDiscSum = formattedLines.reduce((acc: number, l: any) => acc + l.discountMinor, 0);

      let totalCogsMinor = 0;
      let totalProfitMinor = 0;
      const lineRecords: any[] = [];
      for (let i = 0; i < formattedLines.length; i++) {
        const fl = formattedLines[i];
        const cl = calc.lines[i];
        const meta = fl.itemId ? itemMetaMap.get(fl.itemId) : undefined;
        const unitCostMinor = meta?.costMinor ?? 0;
        const lineCogsMinor = divRound(unitCostMinor * fl.qtyMilli, 1000);
        const lineProfitMinor = cl.taxableMinor - lineCogsMinor;
        totalCogsMinor += lineCogsMinor;
        totalProfitMinor += lineProfitMinor;
        lineRecords.push({
          id: newId('whil'),
          pos: i + 1,
          itemId: fl.itemId || null,
          variantId: fl.variantId || null,
          name: fl.name,
          sku: meta?.sku || null,
          hsn: fl.hsn || null,
          unit: fl.unit || 'pcs',
          qtyMilli: fl.qtyMilli,
          sellingPriceMinor: fl.priceMinor,
          costPriceMinor: unitCostMinor,
          discountMinor: cl.discountMinor,
          taxRateBp: fl.taxRateBp,
          taxableMinor: cl.taxableMinor,
          cgstMinor: cl.cgstMinor,
          sgstMinor: cl.sgstMinor,
          igstMinor: cl.igstMinor,
          totalMinor: cl.totalMinor,
          cogsMinor: lineCogsMinor,
          profitMinor: lineProfitMinor,
        });
      }

      const customPayload = {
        ...(b.custom && typeof b.custom === 'object' ? b.custom : {}),
        paymentTerms: b.paymentTerms || (paidMinor === 0 ? '30 Days Credit' : 'Due on Receipt'),
        billingAddress: billingAddr,
        shippingAddress: shippingAddr,
        contactPerson,
        customerGstin: custGstin,
        customerStateCode: custStateCode,
        customerState: custStateName,
      };

      await q.exec(
        `INSERT INTO wholesale_invoices (
          id, tenant_id, branch_id, number, status, bdate,
          wholesale_customer_id, customer_name, customer_company_name, customer_phone, customer_gstin,
          customer_state_code, customer_state_name, billing_address, shipping_address, contact_person,
          place_state, intra,
          subtotal_minor, item_discount_minor, bill_discount_minor, discount_minor,
          taxable_minor, cgst_minor, sgst_minor, igst_minor, round_off_minor, total_minor,
          paid_minor, balance_minor, cogs_minor, gross_profit_minor,
          payment_status, payment_terms, share_token, profile_snapshot, calc, custom, notes, created_by
        ) VALUES (
          ?, ?, ?, ?, 'posted', ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?, ?
        )`,
        [
          invoiceId,
          tenantId,
          invoiceBranchId,
          assignedNumber,
          bdate,
          wcRow.id,
          custName,
          custCompany,
          custPhone,
          custGstin,
          custStateCode,
          custStateName,
          billingAddr,
          shippingAddr,
          contactPerson,
          custStateCode || shopStateCode,
          isIntra,
          calc.subtotalMinor,
          itemDiscSum,
          billDiscountMinor,
          calc.discountMinor,
          calc.taxableMinor,
          calc.cgstMinor,
          calc.sgstMinor,
          calc.igstMinor,
          calc.roundOffMinor,
          calc.totalMinor,
          paidMinor,
          balanceMinor,
          totalCogsMinor,
          totalProfitMinor,
          paymentStatus,
          customPayload.paymentTerms,
          shareToken,
          j(wholesaleProfile),
          j(calc),
          j(customPayload),
          notes,
          ctx.user!.id,
        ]
      );

      for (const lr of lineRecords) {
        await q.exec(
          `INSERT INTO wholesale_invoice_lines (
            id, tenant_id, branch_id, wholesale_invoice_id, pos,
            item_id, variant_id, name, sku, hsn, unit,
            qty_milli, decimal_qty, selling_price_minor, cost_price_minor, discount_minor,
            tax_rate_bp, inclusive, taxable_minor, cgst_minor, sgst_minor, igst_minor, total_minor,
            cogs_minor, profit_minor
          ) VALUES (
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, false, ?, ?, ?, ?, ?,
            ?, ?
          )`,
          [
            lr.id,
            tenantId,
            invoiceBranchId,
            invoiceId,
            lr.pos,
            lr.itemId,
            lr.variantId,
            lr.name,
            lr.sku,
            lr.hsn,
            lr.unit,
            lr.qtyMilli,
            lr.qtyMilli / 1000,
            lr.sellingPriceMinor,
            lr.costPriceMinor,
            lr.discountMinor,
            lr.taxRateBp,
            lr.taxableMinor,
            lr.cgstMinor,
            lr.sgstMinor,
            lr.igstMinor,
            lr.totalMinor,
            lr.cogsMinor,
            lr.profitMinor,
          ]
        );

        if (lr.itemId) {
          await q.exec(
            `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, user_id, bdate, notes, variant_id)
             VALUES (?, ?, ?, ?, ?, ?, 'sale', 'wholesale_invoice', ?, ?, ?, ?, ?)`,
            [
              newId('sm'),
              tenantId,
              invoiceBranchId,
              lr.itemId,
              location,
              -lr.qtyMilli,
              invoiceId,
              ctx.user!.id,
              bdate,
              `Wholesale Invoice ${assignedNumber}`,
              lr.variantId,
            ]
          );
          if (lr.variantId) {
            await q.exec(
              'UPDATE variants SET stock_milli = stock_milli - ?, updated_at = now() WHERE id = ? AND tenant_id = ?',
              [lr.qtyMilli, lr.variantId, tenantId]
            );
          }
        }
      }

      const billedItemIds = lineRecords.map((l) => l.itemId).filter(Boolean) as string[];
      if (billedItemIds.length > 0) {
        await syncItemStockStatus(q, tenantId, billedItemIds, invoiceBranchId);
      }

      if (paidMinor > 0) {
        const receiptNumber = await nextWholesaleSeriesNumber(q, tenantId, invoiceBranchId, 'WHR');
        await q.exec(
          `INSERT INTO wholesale_payments (
            id, tenant_id, branch_id, wholesale_invoice_id, wholesale_customer_id,
            receipt_number, bdate, mode, amount_minor, reference_no, note, payment_kind, status, created_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'initial', 'posted', ?)`,
          [
            newId('whp'),
            tenantId,
            invoiceBranchId,
            invoiceId,
            wcRow.id,
            receiptNumber,
            bdate,
            initialMode,
            paidMinor,
            initialReference,
            `Initial payment for ${assignedNumber}`,
            ctx.user!.id,
          ]
        );
      }

      await audit(q, ctx, {
        action: 'wholesale_invoice.create',
        entity: 'wholesale_invoice',
        entityId: invoiceId,
        detail: { number: assignedNumber, totalMinor: calc.totalMinor, paidMinor, balanceMinor, customerId: wcRow.id },
      });

      return {
        id: invoiceId,
        number: assignedNumber,
        bdate,
        totalMinor: calc.totalMinor,
        paidMinor,
        balanceMinor,
        paymentStatus,
        intra: isIntra,
        shareToken,
      };
    });

    invalidateTodayDashboardCache(tenantId);
    return { ok: true, invoice: result };
  });

  // 4. POST /api/wholesale/invoices/:id/payments — Record partial/full receipt (Khata ledger payment)
  r.post('/api/wholesale/invoices/:id/payments', requireFeature('wholesale'), requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const b = ctx.body ?? {};
    const amountMinor = V.int(b.amountMinor, 'Payment amount', { min: 1 });
    const mode = V.oneOf(String(b.mode || b.method || 'cash').toLowerCase(), 'Payment mode', ['cash', 'upi', 'cheque', 'bank', 'card'] as const, 'cash');
    const reference = V.optStr(b.reference ?? b.referenceNo, 'Reference', 120) || null;
    const note = V.optStr(b.note, 'Note', 240) || null;
    const bdate = V.optStr(b.bdate, 'Date', 10) || istTodayStr();

    const updated = await ctx.db.tx(async (q) => {
      const inv = await q.one<any>(
        'SELECT * FROM wholesale_invoices WHERE id = ? AND tenant_id = ? FOR UPDATE',
        [ctx.params.id, tenantId]
      );
      if (inv) {
        if (inv.status !== 'posted') throw bad('Cannot record payment on a voided invoice.', 'INVOICE_VOIDED');
        const currentBalance = Number(inv.balanceMinor ?? inv.balance_minor ?? 0);
        if (currentBalance <= 0) throw bad('This invoice is already fully paid.', 'ALREADY_PAID');
        if (amountMinor > currentBalance) {
          throw bad(`Payment (₹${(amountMinor / 100).toFixed(2)}) exceeds remaining balance (₹${(currentBalance / 100).toFixed(2)}).`, 'OVERPAYMENT');
        }

        const newPaid = Number(inv.paidMinor ?? inv.paid_minor ?? 0) + amountMinor;
        const newBalance = Math.max(0, currentBalance - amountMinor);
        const newPayStatus = newBalance === 0 ? 'paid' : 'partial';
        const branchId = inv.branchId ?? inv.branch_id ?? 'MAIN';
        const receiptNumber = await nextWholesaleSeriesNumber(q, tenantId, branchId, 'WHR');

        await q.exec(
          `INSERT INTO wholesale_payments (
            id, tenant_id, branch_id, wholesale_invoice_id, wholesale_customer_id,
            receipt_number, bdate, mode, amount_minor, reference_no, note, payment_kind, status, created_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'settlement', 'posted', ?)`,
          [
            newId('whp'),
            tenantId,
            branchId,
            inv.id,
            inv.wholesaleCustomerId ?? inv.wholesale_customer_id ?? null,
            receiptNumber,
            bdate,
            mode,
            amountMinor,
            reference,
            note || `Khata payment against ${inv.number}`,
            ctx.user!.id,
          ]
        );

        await q.exec(
          `UPDATE wholesale_invoices
           SET paid_minor = ?, balance_minor = ?, payment_status = ?, updated_at = now()
           WHERE id = ? AND tenant_id = ?`,
          [newPaid, newBalance, newPayStatus, inv.id, tenantId]
        );

        await audit(q, ctx, {
          action: 'wholesale_payment.record',
          entity: 'wholesale_invoice',
          entityId: inv.id,
          detail: { receiptNumber, amountMinor, mode, newBalance },
        });

        return { id: inv.id, receiptNumber, paidMinor: newPaid, balanceMinor: newBalance, paymentStatus: newPayStatus };
      }

      // Legacy fallback on `invoices`
      const leg = await q.one<any>('SELECT * FROM invoices WHERE id = ? AND tenant_id = ? FOR UPDATE', [ctx.params.id, tenantId]);
      if (!leg) throw notFound('Wholesale invoice');
      if (leg.status !== 'posted') throw bad('Cannot record payment on a voided/cancelled invoice.', 'INVOICE_VOIDED');
      const legBal = Number(leg.balanceMinor ?? leg.balance_minor ?? 0);
      if (amountMinor > legBal) {
        throw bad(`Payment exceeds remaining balance (₹${(legBal / 100).toFixed(2)}).`, 'OVERPAYMENT');
      }
      const newPaid = Number(leg.paidMinor ?? leg.paid_minor ?? 0) + amountMinor;
      const newBalance = Math.max(0, legBal - amountMinor);
      const newPayStatus = newBalance === 0 ? 'paid' : 'partial';

      await q.exec(
        'INSERT INTO payments (id, tenant_id, invoice_id, wholesale_customer_id, method, amount_minor, ref) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [newId('pay'), tenantId, leg.id, leg.wholesaleCustomerId ?? leg.wholesale_customer_id ?? null, mode === 'cheque' ? 'bank' : mode, amountMinor, reference]
      );
      await q.exec(
        'UPDATE invoices SET paid_minor = ?, balance_minor = ?, payment_status = ? WHERE id = ? AND tenant_id = ?',
        [newPaid, newBalance, newPayStatus, leg.id, tenantId]
      );

      return { id: leg.id, receiptNumber: null, paidMinor: newPaid, balanceMinor: newBalance, paymentStatus: newPayStatus };
    });

    invalidateTodayDashboardCache(tenantId);
    return { ok: true, payment: updated };
  });

  // 5. POST /api/wholesale/invoices/:id/returns — Create Return / Credit Note (+ optional stock restock)
  r.post('/api/wholesale/invoices/:id/returns', requireFeature('wholesale'), requirePerm('sell'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const b = ctx.body ?? {};
    const reason = V.str(b.reason || 'Wholesale Return', 'Return reason', { min: 1, max: 300 });
    const condition = V.oneOf(String(b.condition || 'resellable').toLowerCase(), 'Condition', ['resellable', 'damaged'] as const, 'resellable');
    const restock = b.restock !== false && condition === 'resellable';
    const refundMode = V.oneOf(String(b.refundMode || 'khata').toLowerCase(), 'Refund mode', ['khata', 'cash', 'upi', 'bank', 'cheque'] as const, 'khata');
    const refundReference = V.optStr(b.refundReference, 'Refund reference', 120) || null;
    const rawLines = Array.isArray(b.lines) ? b.lines : [];
    if (rawLines.length === 0) throw bad('Select at least one item to return.', 'VALIDATION');

    const created = await ctx.db.tx(async (q) => {
      const inv = await q.one<any>('SELECT * FROM wholesale_invoices WHERE id = ? AND tenant_id = ? FOR UPDATE', [ctx.params.id, tenantId]);
      if (!inv) throw notFound('Wholesale invoice');
      if (inv.status !== 'posted') throw bad('Cannot create a return on a voided invoice.', 'INVOICE_VOIDED');

      const origLines = await q.query<any>(
        'SELECT * FROM wholesale_invoice_lines WHERE wholesale_invoice_id = ?',
        [inv.id]
      );
      const origById = new Map<string, any>();
      for (const ol of origLines) origById.set(ol.id, ol);

      // Sum prior posted returned quantities per original line
      const prevReturnedRows = await q.query<any>(
        `SELECT wrl.wholesale_invoice_line_id, COALESCE(SUM(wrl.qty_milli), 0)::bigint AS ret_qty
         FROM wholesale_return_lines wrl
         JOIN wholesale_returns wr ON wr.id = wrl.wholesale_return_id
         WHERE wr.wholesale_invoice_id = ? AND wr.status = 'posted'
         GROUP BY wrl.wholesale_invoice_line_id`,
        [inv.id]
      );
      const prevReturnedMap = new Map<string, number>();
      for (const pr of prevReturnedRows) {
        const lid = pr.wholesaleInvoiceLineId ?? pr.wholesale_invoice_line_id;
        if (lid) prevReturnedMap.set(lid, Number(pr.retQty ?? pr.ret_qty ?? 0));
      }

      const branchId = inv.branchId ?? inv.branch_id;
      const br = branchId ? await q.one<any>('SELECT code FROM branches WHERE id = ?', [branchId]) : null;
      const location = br?.code || 'MAIN';
      const bdate = istTodayStr();

      let totalQtyMilli = 0;
      let subtotalMinor = 0;
      let taxableMinor = 0;
      let cgstMinor = 0;
      let sgstMinor = 0;
      let igstMinor = 0;
      let totalMinor = 0;
      let profitAdjustmentMinor = 0;
      const returnLineRecords: any[] = [];
      const restockItemIds: string[] = [];

      for (const rl of rawLines) {
        const lineId = String(rl.lineId || rl.wholesaleInvoiceLineId || '').trim();
        const orig = origById.get(lineId);
        if (!orig) throw bad(`Invoice line ${lineId} not found`, 'NOT_FOUND');

        const qtyMilli = V.int(rl.qtyMilli, 'Return quantity', { min: 1 });
        const origQty = Number(orig.qtyMilli ?? orig.qty_milli ?? 0);
        const alreadyRet = prevReturnedMap.get(lineId) || 0;
        const maxAllowed = Math.max(0, origQty - alreadyRet);
        if (qtyMilli > maxAllowed) {
          throw bad(
            `Cannot return ${(qtyMilli / 1000).toFixed(2)} of "${orig.name}" (max remaining: ${(maxAllowed / 1000).toFixed(2)}).`,
            'RETURN_QTY_EXCEEDED'
          );
        }

        // Proportional exact integer allocation from the original line
        const origTaxable = Number(orig.taxableMinor ?? orig.taxable_minor ?? 0);
        const origCgst = Number(orig.cgstMinor ?? orig.cgst_minor ?? 0);
        const origSgst = Number(orig.sgstMinor ?? orig.sgst_minor ?? 0);
        const origIgst = Number(orig.igstMinor ?? orig.igst_minor ?? 0);
        const origProfit = Number(orig.profitMinor ?? orig.profit_minor ?? 0);
        const sellPrice = Number(orig.sellingPriceMinor ?? orig.selling_price_minor ?? 0);
        const costPrice = Number(orig.costPriceMinor ?? orig.cost_price_minor ?? 0);

        const lineTaxable = divRound(origTaxable * qtyMilli, origQty);
        const lineCgst = divRound(origCgst * qtyMilli, origQty);
        const lineSgst = divRound(origSgst * qtyMilli, origQty);
        const lineIgst = divRound(origIgst * qtyMilli, origQty);
        const lineTotal = lineTaxable + lineCgst + lineSgst + lineIgst;
        const lineProfitAdj = divRound(origProfit * qtyMilli, origQty);

        totalQtyMilli += qtyMilli;
        subtotalMinor += divRound(sellPrice * qtyMilli, 1000);
        taxableMinor += lineTaxable;
        cgstMinor += lineCgst;
        sgstMinor += lineSgst;
        igstMinor += lineIgst;
        totalMinor += lineTotal;
        profitAdjustmentMinor += lineProfitAdj;

        const itemId = orig.itemId ?? orig.item_id ?? null;
        if (itemId && restock) restockItemIds.push(itemId);

        returnLineRecords.push({
          id: newId('whrl'),
          lineId,
          itemId,
          variantId: orig.variantId ?? orig.variant_id ?? null,
          name: orig.name,
          qtyMilli,
          sellingPriceMinor: sellPrice,
          costPriceMinor: costPrice,
          taxableMinor: lineTaxable,
          cgstMinor: lineCgst,
          sgstMinor: lineSgst,
          igstMinor: lineIgst,
          totalMinor: lineTotal,
          profitAdjustmentMinor: lineProfitAdj,
        });
      }

      const returnId = newId('whr');
      const returnNumber = await nextWholesaleSeriesNumber(q, tenantId, branchId || 'MAIN', 'CN-WH');

      // Offset unpaid invoice balance first; excess can be refunded
      const curBalance = Number(inv.balanceMinor ?? inv.balance_minor ?? 0);
      const curPaid = Number(inv.paidMinor ?? inv.paid_minor ?? 0);
      const balanceAdjustedMinor = Math.min(curBalance, totalMinor);
      const remainingCreditMinor = Math.max(0, totalMinor - balanceAdjustedMinor);
      const cashRefundMinor = refundMode !== 'khata' ? Math.min(curPaid, remainingCreditMinor) : 0;

      const newBalance = Math.max(0, curBalance - balanceAdjustedMinor);
      const newPaid = Math.max(0, curPaid - cashRefundMinor);
      const newPayStatus = newBalance === 0 ? 'paid' : newPaid > 0 ? 'partial' : 'unpaid';

      await q.exec(
        `INSERT INTO wholesale_returns (
          id, tenant_id, branch_id, wholesale_invoice_id, wholesale_customer_id,
          return_number, bdate, reason, condition, restock,
          total_qty_milli, subtotal_minor, taxable_minor, cgst_minor, sgst_minor, igst_minor, total_minor,
          refund_amount_minor, refund_mode, refund_reference, balance_adjusted_minor, profit_adjustment_minor,
          status, created_by
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          'posted', ?
        )`,
        [
          returnId,
          tenantId,
          branchId || null,
          inv.id,
          inv.wholesaleCustomerId ?? inv.wholesale_customer_id ?? null,
          returnNumber,
          bdate,
          reason,
          condition,
          restock,
          totalQtyMilli,
          subtotalMinor,
          taxableMinor,
          cgstMinor,
          sgstMinor,
          igstMinor,
          totalMinor,
          cashRefundMinor,
          refundMode,
          refundReference,
          balanceAdjustedMinor,
          profitAdjustmentMinor,
          ctx.user!.id,
        ]
      );

      for (const rlr of returnLineRecords) {
        await q.exec(
          `INSERT INTO wholesale_return_lines (
            id, tenant_id, wholesale_return_id, wholesale_invoice_line_id, item_id, name,
            qty_milli, selling_price_minor, cost_price_minor,
            taxable_minor, cgst_minor, sgst_minor, igst_minor, total_minor, profit_adjustment_minor,
            condition, restock
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            rlr.id,
            tenantId,
            returnId,
            rlr.lineId,
            rlr.itemId,
            rlr.name,
            rlr.qtyMilli,
            rlr.sellingPriceMinor,
            rlr.costPriceMinor,
            rlr.taxableMinor,
            rlr.cgstMinor,
            rlr.sgstMinor,
            rlr.igstMinor,
            rlr.totalMinor,
            rlr.profitAdjustmentMinor,
            condition,
            restock,
          ]
        );

        if (rlr.itemId && restock && branchId) {
          await q.exec(
            `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, user_id, bdate, notes, variant_id)
             VALUES (?, ?, ?, ?, ?, ?, 'return', 'wholesale_return', ?, ?, ?, ?, ?)`,
            [
              newId('sm'),
              tenantId,
              branchId,
              rlr.itemId,
              location,
              rlr.qtyMilli,
              returnId,
              ctx.user!.id,
              bdate,
              `Wholesale Credit Note ${returnNumber}`,
              rlr.variantId,
            ]
          );
          if (rlr.variantId) {
            await q.exec(
              'UPDATE variants SET stock_milli = stock_milli + ?, updated_at = now() WHERE id = ? AND tenant_id = ?',
              [rlr.qtyMilli, rlr.variantId, tenantId]
            );
          }
        }
      }

      if (restockItemIds.length > 0 && branchId) {
        await syncItemStockStatus(q, tenantId, restockItemIds, branchId);
      }

      if (cashRefundMinor > 0) {
        const refNumber = await nextWholesaleSeriesNumber(q, tenantId, branchId || 'MAIN', 'WHR');
        await q.exec(
          `INSERT INTO wholesale_payments (
            id, tenant_id, branch_id, wholesale_invoice_id, wholesale_customer_id,
            receipt_number, bdate, mode, amount_minor, reference_no, note, payment_kind, status, created_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'refund', 'posted', ?)`,
          [
            newId('whp'),
            tenantId,
            branchId || null,
            inv.id,
            inv.wholesaleCustomerId ?? inv.wholesale_customer_id ?? null,
            refNumber,
            bdate,
            refundMode,
            cashRefundMinor,
            refundReference,
            `Refund on Credit Note ${returnNumber}`,
            ctx.user!.id,
          ]
        );
      }

      await q.exec(
        `UPDATE wholesale_invoices
         SET paid_minor = ?, balance_minor = ?, payment_status = ?, updated_at = now()
         WHERE id = ? AND tenant_id = ?`,
        [newPaid, newBalance, newPayStatus, inv.id, tenantId]
      );

      await audit(q, ctx, {
        action: 'wholesale_return.create',
        entity: 'wholesale_invoice',
        entityId: inv.id,
        detail: { returnNumber, totalMinor, restock, balanceAdjustedMinor, cashRefundMinor },
      });

      return { id: returnId, returnNumber, totalMinor, balanceAdjustedMinor, cashRefundMinor, restock, newBalance };
    });

    invalidateTodayDashboardCache(tenantId);
    return { ok: true, creditNote: created };
  });

  // 6. POST /api/wholesale/invoices/:id/void — Void Invoice & restore branch stock + reverse payments
  r.post('/api/wholesale/invoices/:id/void', requireFeature('wholesale'), requirePerm('sell'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const reason = V.optStr(ctx.body?.reason, 'Void reason', 240) || 'Voided by administrator';

    const voided = await ctx.db.tx(async (q) => {
      const inv = await q.one<any>('SELECT * FROM wholesale_invoices WHERE id = ? AND tenant_id = ? FOR UPDATE', [ctx.params.id, tenantId]);
      if (!inv) throw notFound('Wholesale invoice');
      if (inv.status === 'voided') throw bad('Invoice is already voided.', 'ALREADY_VOIDED');

      const lines = await q.query<any>('SELECT * FROM wholesale_invoice_lines WHERE wholesale_invoice_id = ?', [inv.id]);
      const branchId = inv.branchId ?? inv.branch_id;
      const br = branchId ? await q.one<any>('SELECT code FROM branches WHERE id = ?', [branchId]) : null;
      const location = br?.code || 'MAIN';
      const bdate = istTodayStr();

      const itemIds: string[] = [];
      for (const l of lines) {
        const itemId = l.itemId ?? l.item_id;
        const variantId = l.variantId ?? l.variant_id ?? null;
        const qtyMilli = Number(l.qtyMilli ?? l.qty_milli ?? 0);
        if (itemId && qtyMilli > 0 && branchId) {
          itemIds.push(itemId);
          await q.exec(
            `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, user_id, bdate, notes, variant_id)
             VALUES (?, ?, ?, ?, ?, ?, 'return', 'wholesale_void', ?, ?, ?, ?, ?)`,
            [
              newId('sm'),
              tenantId,
              branchId,
              itemId,
              location,
              qtyMilli,
              inv.id,
              ctx.user!.id,
              bdate,
              `Void Wholesale Invoice ${inv.number}: ${reason}`,
              variantId,
            ]
          );
          if (variantId) {
            await q.exec(
              'UPDATE variants SET stock_milli = stock_milli + ?, updated_at = now() WHERE id = ? AND tenant_id = ?',
              [qtyMilli, variantId, tenantId]
            );
          }
        }
      }

      if (itemIds.length > 0 && branchId) {
        await syncItemStockStatus(q, tenantId, itemIds, branchId);
      }

      await q.exec(
        "UPDATE wholesale_payments SET status = 'reversed' WHERE wholesale_invoice_id = ? AND tenant_id = ?",
        [inv.id, tenantId]
      );

      await q.exec(
        `UPDATE wholesale_invoices
         SET status = 'voided', payment_status = 'voided', balance_minor = 0,
             void_reason = ?, voided_at = now(), voided_by = ?, updated_at = now()
         WHERE id = ? AND tenant_id = ?`,
        [reason, ctx.user!.id, inv.id, tenantId]
      );

      await audit(q, ctx, {
        action: 'wholesale_invoice.void',
        entity: 'wholesale_invoice',
        entityId: inv.id,
        detail: { number: inv.number, reason },
      });

      return { id: inv.id, number: inv.number, status: 'voided' };
    });

    invalidateTodayDashboardCache(tenantId);
    return { ok: true, invoice: voided };
  });

  // 6b. DELETE /api/wholesale/invoices/:id — Permanently delete wholesale invoice (restoring un-restocked stock if still posted)
  r.delete('/api/wholesale/invoices/:id', requireFeature('wholesale'), requirePerm('sell'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;

    const deleted = await ctx.db.tx(async (q) => {
      const inv = await q.one<any>(
        'SELECT * FROM wholesale_invoices WHERE id = ? AND tenant_id = ? FOR UPDATE',
        [ctx.params.id, tenantId]
      );
      if (!inv) throw notFound('Wholesale invoice');

      const branchId = inv.branchId ?? inv.branch_id;
      const br = branchId ? await q.one<any>('SELECT code FROM branches WHERE id = ?', [branchId]) : null;
      const location = br?.code || 'MAIN';
      const bdate = istTodayStr();

      if (inv.status === 'posted' && branchId) {
        const lines = await q.query<any>('SELECT * FROM wholesale_invoice_lines WHERE wholesale_invoice_id = ?', [inv.id]);
        const retRows = await q.query<any>(
          `SELECT wrl.wholesale_invoice_line_id, COALESCE(SUM(wrl.qty_milli), 0)::bigint AS ret_qty
           FROM wholesale_return_lines wrl
           JOIN wholesale_returns wr ON wr.id = wrl.wholesale_return_id
           WHERE wr.wholesale_invoice_id = ? AND wr.status = 'posted' AND wr.restock = true
           GROUP BY wrl.wholesale_invoice_line_id`,
          [inv.id]
        );
        const alreadyRestocked = new Map<string, number>();
        for (const rr of retRows) {
          const lid = rr.wholesaleInvoiceLineId ?? rr.wholesale_invoice_line_id;
          if (lid) alreadyRestocked.set(lid, Number(rr.retQty ?? rr.ret_qty ?? 0));
        }

        const restoredItemIds: string[] = [];
        for (const l of lines) {
          const itemId = l.itemId ?? l.item_id;
          const variantId = l.variantId ?? l.variant_id ?? null;
          const billedQty = Number(l.qtyMilli ?? l.qty_milli ?? 0);
          const restoredAlready = alreadyRestocked.get(l.id) || 0;
          const restoreQty = Math.max(0, billedQty - restoredAlready);
          if (itemId && restoreQty > 0) {
            restoredItemIds.push(itemId);
            await q.exec(
              `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, user_id, bdate, notes, variant_id)
               VALUES (?, ?, ?, ?, ?, ?, 'return', 'wholesale_delete', ?, ?, ?, ?, ?)`,
              [
                newId('sm'),
                tenantId,
                branchId,
                itemId,
                location,
                restoreQty,
                inv.id,
                ctx.user!.id,
                bdate,
                `Deleted Wholesale Invoice ${inv.number}`,
                variantId,
              ]
            );
            if (variantId) {
              await q.exec(
                'UPDATE variants SET stock_milli = stock_milli + ?, updated_at = now() WHERE id = ? AND tenant_id = ?',
                [restoreQty, variantId, tenantId]
              );
            }
          }
        }
        if (restoredItemIds.length > 0) {
          await syncItemStockStatus(q, tenantId, restoredItemIds, branchId);
        }
      }

      await q.exec('DELETE FROM wholesale_invoices WHERE id = ? AND tenant_id = ?', [inv.id, tenantId]);

      await audit(q, ctx, {
        action: 'wholesale_invoice.delete',
        entity: 'wholesale_invoice',
        entityId: inv.id,
        detail: { number: inv.number, previousStatus: inv.status },
      });

      return { id: inv.id, number: inv.number };
    });

    invalidateTodayDashboardCache(tenantId);
    return { ok: true, deleted };
  });

  // 7. Print / Download PDF / WhatsApp Share for Wholesale Invoices
  r.get('/api/wholesale/invoices/:id/print', async (ctx) => {
    const inv = await ctx.db.one<any>('SELECT * FROM wholesale_invoices WHERE id = ?', [ctx.params.id]);
    if (!inv) {
      // Try credit note print if id matches wholesale_returns
      const ret = await ctx.db.one<any>('SELECT * FROM wholesale_returns WHERE id = ?', [ctx.params.id]);
      if (!ret) throw notFound('Wholesale invoice');
      const parent = await ctx.db.one<any>('SELECT * FROM wholesale_invoices WHERE id = ?', [
        ret.wholesaleInvoiceId ?? ret.wholesale_invoice_id,
      ]);
      const retLines = await ctx.db.query<any>('SELECT * FROM wholesale_return_lines WHERE wholesale_return_id = ?', [ret.id]);
      const shop = await ctx.db.one<any>('SELECT * FROM tenants WHERE id = ?', [ret.tenantId ?? ret.tenant_id]);
      const cnDoc: PrintableCreditNote = {
        creditNoteNumber: ret.returnNumber ?? ret.return_number,
        creditNoteDateText: new Date(ret.createdAt ?? ret.created_at ?? Date.now()).toLocaleString('en-IN', {
          timeZone: 'Asia/Kolkata',
          dateStyle: 'medium',
          timeStyle: 'short',
        }),
        originalInvoiceNumber: parent?.number || 'WH-INV',
        originalInvoiceDateText: parent?.bdate || ret.bdate || '',
        status: ret.status || 'posted',
        shop: {
          name: shop?.wholesaleBusinessName || shop?.wholesale_business_name || shop?.name || 'Store',
          address: shop?.address || null,
          phone: shop?.phone || null,
          gstin: shop?.gstin || null,
          upiId: shop?.upiId ?? shop?.upi_id ?? null,
        },
        customer: (parent?.customerName ?? parent?.customer_name)
          ? {
              name: parent?.customerName ?? parent?.customer_name ?? null,
              phone: parent?.customerPhone ?? parent?.customer_phone ?? null,
              gstin: parent?.customerGstin ?? parent?.customer_gstin ?? null,
              address: parent?.billingAddress ?? parent?.billing_address ?? null,
            }
          : null,
        lines: retLines.map((rl: any) => ({
          name: rl.name,
          returnQtyMilli: Number(rl.qtyMilli ?? rl.qty_milli ?? 0),
          priceMinor: Number(rl.sellingPriceMinor ?? rl.selling_price_minor ?? 0),
          taxRateBp: 0,
          taxableMinor: Number(rl.taxableMinor ?? rl.taxable_minor ?? 0),
          cgstMinor: Number(rl.cgstMinor ?? rl.cgst_minor ?? 0),
          sgstMinor: Number(rl.sgstMinor ?? rl.sgst_minor ?? 0),
          igstMinor: Number(rl.igstMinor ?? rl.igst_minor ?? 0),
          totalMinor: Number(rl.totalMinor ?? rl.total_minor ?? 0),
          reason: ret.reason || 'Return',
          restock: Boolean(rl.restock ?? ret.restock),
        })),
        taxableTotalMinor: Number(ret.taxableMinor ?? ret.taxable_minor ?? 0),
        cgstMinor: Number(ret.cgstMinor ?? ret.cgst_minor ?? 0),
        sgstMinor: Number(ret.sgstMinor ?? ret.sgst_minor ?? 0),
        igstMinor: Number(ret.igstMinor ?? ret.igst_minor ?? 0),
        roundOffMinor: 0,
        totalCreditMinor: Number(ret.totalMinor ?? ret.total_minor ?? 0),
        isIntraState: parent ? Boolean(parent.intra !== false) : true,
        settlement: {
          duesCleared: Number(ret.balanceAdjustedMinor ?? ret.balance_adjusted_minor ?? 0) > 0
            ? [{ invoiceNumber: parent?.number || 'WH-INV', amountMinor: Number(ret.balanceAdjustedMinor ?? ret.balance_adjusted_minor ?? 0) }]
            : [],
          refund: Number(ret.refundAmountMinor ?? ret.refund_amount_minor ?? 0) > 0
            ? {
                amountMinor: Number(ret.refundAmountMinor ?? ret.refund_amount_minor ?? 0),
                mode: String(ret.refundMode ?? ret.refund_mode ?? 'cash'),
                reference: ret.refundReference ?? ret.refund_reference ?? null,
              }
            : null,
          advanceMinor: 0,
        },
      };
      return new HtmlResponse(renderCreditNoteDoc(cnDoc, { ...DEFAULT_CONFIG.template, paper: 'a4' as any }, { autoPrint: ctx.query.autoprint === 'true' }));
    }

    const shop = await ctx.db.one<any>('SELECT * FROM tenants WHERE id = ?', [inv.tenantId ?? inv.tenant_id]);
    const lines = await ctx.db.query<any>('SELECT * FROM wholesale_invoice_lines WHERE wholesale_invoice_id = ? ORDER BY pos ASC', [inv.id]);
    const payments = await ctx.db.query<any>(
      "SELECT * FROM wholesale_payments WHERE wholesale_invoice_id = ? AND status = 'posted' ORDER BY created_at ASC",
      [inv.id]
    );
    const { printable, paper } = buildPrintableFromWholesaleInvoice(inv, lines, payments, shop, ctx.query.paper as string);

    if (ctx.query.format === 'pdf' || ctx.query.download === 'true') {
      const pdfBuffer = await generateInvoicePdf(printable);
      const safeNum = (printable.number || 'WH').replace(/[^a-zA-Z0-9_-]/g, '_');
      return new FileResponse(pdfBuffer, 'application/pdf', `Wholesale_Invoice_${safeNum}.pdf`);
    }

    const autoPrint = ctx.query.autoprint === 'true';
    let qrSvgMarkup = '';
    const upiId = shop?.upiId ?? shop?.upi_id;
    if (upiId && printable.totals.totalMinor > 0) {
      const upi = upiUri({
        vpa: upiId,
        name: printable.shop.name,
        amountMinor: printable.totals.balanceMinor > 0 ? printable.totals.balanceMinor : printable.totals.totalMinor,
        note: `Invoice ${inv.number}`,
      });
      qrSvgMarkup = qrSvg(upi, { size: 120 });
    }
    const html = renderBillDoc(printable, { ...DEFAULT_CONFIG.template, paper: paper as any }, { qrSvg: qrSvgMarkup, qrCaption: 'Scan UPI to pay', autoPrint });
    return new HtmlResponse(html);
  });

  r.get('/api/wholesale/invoices/:id/download-pdf', requireFeature('wholesale'), requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const inv = await ctx.db.one<any>('SELECT * FROM wholesale_invoices WHERE id = ? AND tenant_id = ?', [ctx.params.id, tenantId]);
    if (!inv) throw notFound('Wholesale invoice');
    const shop = await ctx.db.one<any>('SELECT * FROM tenants WHERE id = ?', [tenantId]);
    const lines = await ctx.db.query<any>('SELECT * FROM wholesale_invoice_lines WHERE wholesale_invoice_id = ? ORDER BY pos ASC', [inv.id]);
    const payments = await ctx.db.query<any>(
      "SELECT * FROM wholesale_payments WHERE wholesale_invoice_id = ? AND status = 'posted' ORDER BY created_at ASC",
      [inv.id]
    );
    const { printable } = buildPrintableFromWholesaleInvoice(inv, lines, payments, shop, ctx.query.paper as string);
    const pdfBuffer = await generateInvoicePdf(printable);
    const safeNum = (printable.number || 'WH').replace(/[^a-zA-Z0-9_-]/g, '_');
    return new FileResponse(pdfBuffer, 'application/pdf', `Wholesale_Invoice_${safeNum}.pdf`);
  });

  r.post('/api/wholesale/invoices/:id/whatsapp-track', requireFeature('wholesale'), requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const inv = await ctx.db.one<any>('SELECT * FROM wholesale_invoices WHERE id = ? AND tenant_id = ?', [ctx.params.id, tenantId]);
    if (!inv) throw notFound('Wholesale invoice');
    const b = ctx.body ?? {};
    const rawPhone = V.str(b.phone ?? inv.customerPhone ?? inv.customer_phone ?? '', 'Customer phone', { required: true, max: 30 });
    const normalized = normalizePhone(rawPhone);
    if (!normalized) throw bad('Invalid phone number. Must be a valid 10-digit mobile number.');
    const lang = V.oneOf(b.language ?? 'en', 'Language', ['en', 'hi', 'ta'] as const, 'en');

    await ctx.db.exec(
      `UPDATE wholesale_invoices
       SET whatsapp_send_count = whatsapp_send_count + 1,
           whatsapp_last_sent_at = now(),
           whatsapp_last_sent_to = ?,
           whatsapp_last_language = ?,
           whatsapp_last_sent_by = ?
       WHERE id = ? AND tenant_id = ?`,
      [normalized, lang, ctx.user!.id, inv.id, tenantId]
    );

    const shop = await ctx.db.one<any>('SELECT name, wholesale_business_name FROM tenants WHERE id = ?', [tenantId]);
    const bizName = shop?.wholesaleBusinessName || shop?.wholesale_business_name || shop?.name || 'Our Store';
    const totalRupees = (Number(inv.totalMinor ?? inv.total_minor ?? 0) / 100).toFixed(2);
    const balanceRupees = (Number(inv.balanceMinor ?? inv.balance_minor ?? 0) / 100).toFixed(2);
    const text = `Hello ${inv.customerName ?? inv.customer_name ?? 'Partner'},\nHere are the details for Wholesale Invoice *${inv.number}* from *${bizName}*:\n• Date: ${inv.bdate}\n• Total Amount: ₹${totalRupees}\n• Balance Due: ₹${balanceRupees}\nThank you for your business!`;
    const whatsappUrl = `https://wa.me/${normalized.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;

    return { ok: true, normalizedPhone: normalized, whatsappUrl, text };
  });

  // 8. GET /api/wholesale/analytics — Wholesale Sales Analysis KPIs, Top Buyers, Top SKUs
  r.get('/api/wholesale/analytics', requireFeature('wholesale'), requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);
    const preset = String(ctx.query.datePreset || ctx.query.preset || 'month').trim();
    const { from, to } = resolveDateRange(preset, ctx.query.fromDate as string, ctx.query.toDate as string);

    let where = "wi.tenant_id = ? AND wi.status = 'posted'";
    const params: unknown[] = [tenantId];
    if (scope.branchId) {
      where += ' AND wi.branch_id = ?';
      params.push(scope.branchId);
    }
    if (from) {
      where += ' AND wi.bdate >= ?';
      params.push(from);
    }
    if (to) {
      where += ' AND wi.bdate <= ?';
      params.push(to);
    }

    const kpiWh = await ctx.db.one<any>(
      `SELECT
        COUNT(*)::int AS invoice_count,
        COALESCE(SUM(wi.total_minor), 0)::bigint AS gross_sales_minor,
        COALESCE(SUM(wi.taxable_minor), 0)::bigint AS net_taxable_minor,
        COALESCE(SUM(wi.cgst_minor), 0)::bigint AS cgst_minor,
        COALESCE(SUM(wi.sgst_minor), 0)::bigint AS sgst_minor,
        COALESCE(SUM(wi.igst_minor), 0)::bigint AS igst_minor,
        COALESCE(SUM(wi.cogs_minor), 0)::bigint AS cogs_minor,
        COALESCE(SUM(wi.gross_profit_minor), 0)::bigint AS gross_profit_minor,
        COALESCE(SUM(wi.paid_minor), 0)::bigint AS collected_minor,
        COALESCE(SUM(wi.balance_minor), 0)::bigint AS outstanding_minor
      FROM wholesale_invoices wi
      WHERE ${where}`,
      params
    );

    // Include any legacy wholesale invoices in `invoices`
    let legWhere = "i.tenant_id = ? AND i.status = 'posted' AND i.kind = 'sale' AND (i.invoice_type = 'wholesale' OR i.wholesale_customer_id IS NOT NULL)";
    const legParams: unknown[] = [tenantId];
    if (scope.branchId) {
      legWhere += ' AND i.branch_id = ?';
      legParams.push(scope.branchId);
    }
    if (from) {
      legWhere += ' AND i.bdate >= ?';
      legParams.push(from);
    }
    if (to) {
      legWhere += ' AND i.bdate <= ?';
      legParams.push(to);
    }
    const kpiLeg = await ctx.db.one<any>(
      `SELECT
        COUNT(*)::int AS invoice_count,
        COALESCE(SUM(i.total_minor), 0)::bigint AS gross_sales_minor,
        COALESCE(SUM(i.taxable_minor), 0)::bigint AS net_taxable_minor,
        COALESCE(SUM(i.cgst_minor), 0)::bigint AS cgst_minor,
        COALESCE(SUM(i.sgst_minor), 0)::bigint AS sgst_minor,
        COALESCE(SUM(i.igst_minor), 0)::bigint AS igst_minor,
        COALESCE(SUM(i.paid_minor), 0)::bigint AS collected_minor,
        COALESCE(SUM(i.balance_minor), 0)::bigint AS outstanding_minor
      FROM invoices i
      WHERE ${legWhere}`,
      legParams
    );

    let retWhere = "wr.tenant_id = ? AND wr.status = 'posted'";
    const retParams: unknown[] = [tenantId];
    if (scope.branchId) {
      retWhere += ' AND wr.branch_id = ?';
      retParams.push(scope.branchId);
    }
    if (from) {
      retWhere += ' AND wr.bdate >= ?';
      retParams.push(from);
    }
    if (to) {
      retWhere += ' AND wr.bdate <= ?';
      retParams.push(to);
    }
    const retKpi = await ctx.db.one<any>(
      `SELECT
        COUNT(*)::int AS credit_notes_count,
        COALESCE(SUM(wr.total_minor), 0)::bigint AS returns_minor,
        COALESCE(SUM(wr.profit_adjustment_minor), 0)::bigint AS profit_adjustment_minor
      FROM wholesale_returns wr
      WHERE ${retWhere}`,
      retParams
    );

    // Total all-time outstanding receivables across wholesale accounts (respecting branch scope if set)
    const outWh = await ctx.db.one<any>(
      `SELECT
        (COALESCE((SELECT SUM(wi.balance_minor) FROM wholesale_invoices wi WHERE wi.tenant_id = ? AND wi.status = 'posted' ${scope.branchId ? 'AND wi.branch_id = ?' : ''}), 0)
        + COALESCE((SELECT SUM(i.balance_minor) FROM invoices i WHERE i.tenant_id = ? AND i.status = 'posted' AND i.kind = 'sale' AND (i.invoice_type = 'wholesale' OR i.wholesale_customer_id IS NOT NULL) ${scope.branchId ? 'AND i.branch_id = ?' : ''}), 0))::bigint AS total_receivables_minor`,
      scope.branchId ? [tenantId, scope.branchId, tenantId, scope.branchId] : [tenantId, tenantId]
    );

    const cgstMinor = Number(kpiWh?.cgstMinor ?? kpiWh?.cgst_minor ?? 0) + Number(kpiLeg?.cgstMinor ?? kpiLeg?.cgst_minor ?? 0);
    const sgstMinor = Number(kpiWh?.sgstMinor ?? kpiWh?.sgst_minor ?? 0) + Number(kpiLeg?.sgstMinor ?? kpiLeg?.sgst_minor ?? 0);
    const igstMinor = Number(kpiWh?.igstMinor ?? kpiWh?.igst_minor ?? 0) + Number(kpiLeg?.igstMinor ?? kpiLeg?.igst_minor ?? 0);
    const cogsMinor = Number(kpiWh?.cogsMinor ?? kpiWh?.cogs_minor ?? 0);
    const grossProfitRaw = Number(kpiWh?.grossProfitMinor ?? kpiWh?.gross_profit_minor ?? 0);
    const profitAdj = Number(retKpi?.profitAdjustmentMinor ?? retKpi?.profit_adjustment_minor ?? 0);

    // Top Buyers
    const topBuyersRows = await ctx.db.query<any>(
      `SELECT
        wi.wholesale_customer_id AS customer_id,
        MAX(wi.customer_name) AS name,
        MAX(wi.customer_company_name) AS company_name,
        MAX(wi.customer_gstin) AS gstin,
        COUNT(*)::int AS invoice_count,
        COALESCE(SUM(wi.total_minor), 0)::bigint AS gross_sales_minor,
        COALESCE(SUM(wi.paid_minor), 0)::bigint AS paid_minor,
        COALESCE(SUM(wi.balance_minor), 0)::bigint AS balance_minor,
        COALESCE(SUM(wi.gross_profit_minor), 0)::bigint AS gross_profit_minor
      FROM wholesale_invoices wi
      WHERE ${where}
      GROUP BY wi.wholesale_customer_id
      ORDER BY gross_sales_minor DESC
      LIMIT 15`,
      params
    );

    // Top Wholesale SKUs
    const topSkusRows = await ctx.db.query<any>(
      `SELECT
        COALESCE(wil.item_id, wil.name) AS item_key,
        MAX(wil.item_id) AS item_id,
        MAX(wil.name) AS name,
        MAX(wil.sku) AS sku,
        MAX(wil.hsn) AS hsn,
        MAX(wil.unit) AS unit,
        COALESCE(SUM(wil.qty_milli), 0)::bigint AS qty_milli,
        COALESCE(SUM(wil.total_minor), 0)::bigint AS revenue_minor,
        COALESCE(SUM(wil.cogs_minor), 0)::bigint AS cogs_minor,
        COALESCE(SUM(wil.profit_minor), 0)::bigint AS profit_minor
      FROM wholesale_invoice_lines wil
      JOIN wholesale_invoices wi ON wi.id = wil.wholesale_invoice_id
      WHERE ${where}
      GROUP BY COALESCE(wil.item_id, wil.name)
      ORDER BY revenue_minor DESC
      LIMIT 15`,
      params
    );

    return {
      period: { preset, from: from || null, to: to || null },
      kpis: {
        invoiceCount: Number(kpiWh?.invoiceCount ?? kpiWh?.invoice_count ?? 0) + Number(kpiLeg?.invoiceCount ?? kpiLeg?.invoice_count ?? 0),
        grossSalesMinor: Number(kpiWh?.grossSalesMinor ?? kpiWh?.gross_sales_minor ?? 0) + Number(kpiLeg?.grossSalesMinor ?? kpiLeg?.gross_sales_minor ?? 0),
        netTaxableMinor: Number(kpiWh?.netTaxableMinor ?? kpiWh?.net_taxable_minor ?? 0) + Number(kpiLeg?.netTaxableMinor ?? kpiLeg?.net_taxable_minor ?? 0),
        cgstMinor,
        sgstMinor,
        igstMinor,
        totalTaxMinor: cgstMinor + sgstMinor + igstMinor,
        cogsMinor,
        grossProfitMinor: Math.max(0, grossProfitRaw - profitAdj),
        collectedMinor: Number(kpiWh?.collectedMinor ?? kpiWh?.collected_minor ?? 0) + Number(kpiLeg?.collectedMinor ?? kpiLeg?.collected_minor ?? 0),
        periodBalanceMinor: Number(kpiWh?.outstandingMinor ?? kpiWh?.outstanding_minor ?? 0) + Number(kpiLeg?.outstandingMinor ?? kpiLeg?.outstanding_minor ?? 0),
        outstandingReceivablesMinor: Number(outWh?.totalReceivablesMinor ?? outWh?.total_receivables_minor ?? 0),
        returnsMinor: Number(retKpi?.returnsMinor ?? retKpi?.returns_minor ?? 0),
        creditNotesCount: Number(retKpi?.creditNotesCount ?? retKpi?.credit_notes_count ?? 0),
      },
      topBuyers: topBuyersRows.map((bRow: any) => ({
        customerId: bRow.customerId ?? bRow.customer_id ?? null,
        name: bRow.name || bRow.companyName || bRow.company_name || 'Buyer',
        companyName: bRow.companyName ?? bRow.company_name ?? bRow.name ?? '',
        gstin: bRow.gstin ?? null,
        invoiceCount: Number(bRow.invoiceCount ?? bRow.invoice_count ?? 0),
        grossSalesMinor: Number(bRow.grossSalesMinor ?? bRow.gross_sales_minor ?? 0),
        paidMinor: Number(bRow.paidMinor ?? bRow.paid_minor ?? 0),
        balanceMinor: Number(bRow.balanceMinor ?? bRow.balance_minor ?? 0),
        grossProfitMinor: Number(bRow.grossProfitMinor ?? bRow.gross_profit_minor ?? 0),
      })),
      topSkus: topSkusRows.map((sRow: any) => ({
        itemId: sRow.itemId ?? sRow.item_id ?? null,
        name: sRow.name,
        sku: sRow.sku ?? null,
        hsn: sRow.hsn ?? null,
        unit: sRow.unit ?? 'pcs',
        qtyMilli: Number(sRow.qtyMilli ?? sRow.qty_milli ?? 0),
        revenueMinor: Number(sRow.revenueMinor ?? sRow.revenue_minor ?? 0),
        cogsMinor: Number(sRow.cogsMinor ?? sRow.cogs_minor ?? 0),
        profitMinor: Number(sRow.profitMinor ?? sRow.profit_minor ?? 0),
      })),
    };
  });
}
