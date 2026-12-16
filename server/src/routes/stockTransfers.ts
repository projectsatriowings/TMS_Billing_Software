import { requirePerm, requireUser } from '../auth.ts';
import { audit } from '../audit.ts';
import { bad, conflict, notFound, forbidden, V, type Router } from '../http.ts';
import { newId } from '../security.ts';
import type { Queryable } from '../db/index.ts';
import type { StockTransfer, StockTransferLine, StockTransferStatus, StockMove } from '../../../shared/types.ts';
import { syncItemStockStatus } from '../services/stockStatus.ts';
import { generateUniqueInternalBarcode } from '../../../shared/bulkImport.ts';

async function resolveBranch(
  db: { one: <T>(sql: string, params?: unknown[]) => Promise<T | null | undefined> },
  tenantId: string,
  branchParam?: string | null,
): Promise<{ id: string; code: string; name: string } | null> {
  if (!branchParam || !branchParam.trim()) return null;
  const param = branchParam.trim();
  const branch = await db.one<any>(
    `SELECT id, code, name 
     FROM branches 
     WHERE tenant_id = ? 
       AND (id = ? OR UPPER(code) = UPPER(?) OR UPPER(name) = UPPER(?))
     LIMIT 1`,
    [tenantId, param, param, param],
  );
  if (!branch) return null;
  return {
    id: branch.id,
    code: branch.code,
    name: branch.name,
  };
}

async function getActiveOperatingBranch(
  db: { one: <T>(sql: string, params?: unknown[]) => Promise<T | null | undefined> },
  ctx: { user?: any; req?: any; query?: any; body?: any },
): Promise<{ id: string; code: string; name: string } | null> {
  const user = ctx.user;
  if (!user) return null;
  const tenantId = user.tenantId;
  const isSuper = user.role === 'owner' || user.role === 'admin' || String(user.role).toUpperCase() === 'SUPER_ADMIN';

  let rawBranch: string | undefined;
  if (!isSuper) {
    // For non-Super Admin (managers / cashiers): strictly locked to their assigned branch
    rawBranch = user.branchId || user.assignedLocation || 'MAIN';
  } else {
    // For Super Admin: use the branch explicitly selected via query, header, or body
    const queryBranch = ctx.query?.branch as string | undefined;
    const headerBranch = ctx.req?.headers?.['x-branch-id'] as string | undefined;
    const bodyBranch = ctx.body?.branch as string | undefined;
    rawBranch = (queryBranch || headerBranch || bodyBranch || '').trim();
    if (!rawBranch || rawBranch.toLowerCase() === 'all') {
      if (user.branchId || user.assignedLocation) {
        rawBranch = user.branchId || user.assignedLocation;
      } else {
        const first = await db.one<any>(
          `SELECT id, code, name FROM branches WHERE tenant_id = ? AND active = true ORDER BY code ASC LIMIT 1`,
          [tenantId],
        );
        if (first) return { id: first.id, code: first.code, name: first.name };
        rawBranch = 'MAIN';
      }
    }
  }

  return await resolveBranch(db, tenantId, rawBranch);
}

/** "M", "M / Red", or "" — the readable size / colour of a variant. */
export function variantLabelOf(v: { size?: string | null; colour?: string | null } | null | undefined): string {
  if (!v) return '';
  return [v.size, v.colour].map((x) => String(x ?? '').trim()).filter(Boolean).join(' / ');
}

/**
 * Every barcode used anywhere in the company (all branches): product barcodes, linked barcodes and
 * variant barcodes. New barcodes for transferred stock are generated outside this set, so a barcode
 * always identifies exactly one record in one branch.
 */
async function collectTenantBarcodes(q: Queryable, tenantId: string): Promise<Set<string>> {
  const rows = await q.query<{ barcode: string }>(
    `SELECT barcode FROM items WHERE tenant_id = ? AND barcode IS NOT NULL AND barcode <> ''
     UNION SELECT barcode FROM product_barcodes WHERE tenant_id = ? AND barcode IS NOT NULL AND barcode <> ''
     UNION SELECT barcode FROM variants WHERE tenant_id = ? AND barcode IS NOT NULL AND barcode <> ''`,
    [tenantId, tenantId, tenantId],
  );
  return new Set(rows.map((r) => String(r.barcode).trim()));
}

function nextBarcode(used: Set<string>): string {
  const bc = generateUniqueInternalBarcode(used, new Set<string>());
  used.add(bc);
  return bc;
}

interface SrcCategory { id: string; name: string; description: string | null; parentId: string | null; branchId: string | null }

async function loadCategory(q: Queryable, tenantId: string, id: string | null | undefined): Promise<SrcCategory | null> {
  if (!id) return null;
  const c = await q.one<any>('SELECT id, name, description, parent_id, branch_id FROM categories WHERE id = ? AND tenant_id = ?', [id, tenantId]);
  if (!c) return null;
  return { id: c.id, name: c.name, description: c.description ?? null, parentId: c.parentId ?? c.parent_id ?? null, branchId: c.branchId ?? c.branch_id ?? null };
}

/**
 * The destination branch's category with the same name (and same parent) as the source category.
 * With `create`, a missing category (and its missing parent) is created in the destination branch.
 * Returns null when there is nothing to map, or when it is missing and `create` is false.
 */
async function destCategoryFor(
  q: Queryable,
  tenantId: string,
  toBranchId: string,
  srcCategoryId: string | null | undefined,
  create: boolean,
  created?: string[],
): Promise<string | null> {
  const src = await loadCategory(q, tenantId, srcCategoryId);
  if (!src) return null;
  if (!src.branchId || src.branchId === toBranchId) return src.id; // shared or already the destination's own
  let destParentId: string | null = null;
  if (src.parentId) {
    destParentId = await destCategoryFor(q, tenantId, toBranchId, src.parentId, create, created);
    if (!destParentId && !create) return null;
  }
  const existing = await q.one<{ id: string }>(
    `SELECT id FROM categories
     WHERE tenant_id = ? AND branch_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) AND parent_id IS NOT DISTINCT FROM ?
     ORDER BY active DESC, created_at ASC LIMIT 1`,
    [tenantId, toBranchId, src.name, destParentId],
  );
  if (existing?.id) return existing.id;
  if (!create) return null;
  const id = newId('cat');
  await q.exec(
    'INSERT INTO categories (id, tenant_id, branch_id, name, description, parent_id, active) VALUES (?, ?, ?, ?, ?, ?, true)',
    [id, tenantId, toBranchId, src.name, src.description, destParentId],
  );
  created?.push(src.name);
  return id;
}

/** Names of the source item's categories that the destination branch does not have yet. */
async function missingCategoryNames(q: Queryable, tenantId: string, toBranchId: string, srcItem: any): Promise<string[]> {
  const out: string[] = [];
  for (const catId of [srcItem.categoryId ?? srcItem.category_id, srcItem.subcategoryId ?? srcItem.subcategory_id]) {
    let cur = await loadCategory(q, tenantId, catId);
    const chain: SrcCategory[] = [];
    while (cur) { chain.unshift(cur); cur = await loadCategory(q, tenantId, cur.parentId); }
    for (const c of chain) {
      if (!(await destCategoryFor(q, tenantId, toBranchId, c.id, false)) && !out.includes(c.name)) out.push(c.name);
    }
  }
  return out;
}

/**
 * The destination branch's own record of the transferred product (matched by SKU, then name).
 * Barcodes are not used for matching: each branch has its own barcodes.
 */
async function findDestinationItem(q: Queryable, tenantId: string, toBranchId: string, src: any): Promise<{ id: string; active: boolean } | null> {
  if ((src.branchId ?? src.branch_id) === toBranchId) return { id: src.id, active: src.active !== false };
  const sku = String(src.sku ?? '').trim();
  const name = String(src.name ?? '').trim();
  const match = await q.one<{ id: string; active: boolean }>(
    `SELECT i.id, i.active FROM items i
     WHERE i.tenant_id = ? AND i.branch_id = ? AND (
       (?::text <> '' AND i.sku IS NOT NULL AND UPPER(TRIM(i.sku)) = UPPER(?::text))
       OR (?::text <> '' AND LOWER(TRIM(i.name)) = LOWER(?::text))
     )
     ORDER BY
       CASE WHEN ?::text <> '' AND i.sku IS NOT NULL AND UPPER(TRIM(i.sku)) = UPPER(?::text) THEN 0 ELSE 1 END,
       i.active DESC, i.created_at ASC
     LIMIT 1`,
    [tenantId, toBranchId, sku, sku, name, name, sku, sku],
  );
  return match ?? null;
}

/** The destination product's variant with the same size and colour as the source variant. */
async function findDestinationVariant(q: Queryable, tenantId: string, destItemId: string, srcVariant: any): Promise<{ id: string } | null> {
  return (await q.one<{ id: string }>(
    `SELECT id FROM variants
     WHERE tenant_id = ? AND product_id = ?
       AND LOWER(TRIM(COALESCE(size, ''))) = LOWER(TRIM(COALESCE(?::text, '')))
       AND LOWER(TRIM(COALESCE(colour, ''))) = LOWER(TRIM(COALESCE(?::text, '')))
     ORDER BY active DESC, created_at ASC LIMIT 1`,
    [tenantId, destItemId, srcVariant.size ?? null, srcVariant.colour ?? null],
  )) ?? null;
}

export interface NewItemPrices { costMinor?: number; priceMinor?: number; mrpMinor?: number | null }

interface ReceiveCtx { usedBarcodes: Set<string>; createdCategories: string[] }

/**
 * Finds the destination branch's own product record, creating it if the branch does not stock the
 * product yet: same details as the source, categories created in the destination branch if missing,
 * and a NEW barcode (products with sizes keep barcodes on each size instead).
 */
async function resolveDestinationItem(
  q: Queryable,
  tenantId: string,
  toBranchId: string,
  sourceItemId: string,
  rc: ReceiveCtx,
  prices?: NewItemPrices,
): Promise<{ id: string; created: boolean }> {
  const src = await q.one<any>('SELECT * FROM items WHERE id = ? AND tenant_id = ?', [sourceItemId, tenantId]);
  if (!src) return { id: sourceItemId, created: false };
  const match = await findDestinationItem(q, tenantId, toBranchId, src);
  if (match?.id) {
    if (match.active === false) {
      await q.exec('UPDATE items SET active = true, updated_at = now() WHERE id = ? AND tenant_id = ?', [match.id, tenantId]);
    }
    return { id: match.id, created: false };
  }

  const hasVariants = Boolean(await q.one('SELECT 1 FROM variants WHERE tenant_id = ? AND product_id = ? LIMIT 1', [tenantId, sourceItemId]));
  const srcBarcode = String(src.barcode ?? '').trim();
  const newBarcode = !hasVariants && srcBarcode ? nextBarcode(rc.usedBarcodes) : null;
  const categoryId = await destCategoryFor(q, tenantId, toBranchId, src.categoryId ?? src.category_id, true, rc.createdCategories);
  const subcategoryId = await destCategoryFor(q, tenantId, toBranchId, src.subcategoryId ?? src.subcategory_id, true, rc.createdCategories);

  const newItemId = newId('i');
  await q.exec(
    `INSERT INTO items (
       id, tenant_id, branch_id, name, sku, barcode, barcode_type, hsn, unit, category, category_id, subcategory_id,
       price_minor, mrp_minor, wholesale_price_minor, min_wholesale_qty_milli, cost_minor, tax_rate_bp, tax_inclusive, track_stock,
       reorder_milli, preferred_supplier_id, favorite, custom, active, image_url
     )
     SELECT ?, tenant_id, ?, name, sku, ?, CASE WHEN ?::text IS NULL THEN barcode_type ELSE 'INTERNAL' END, hsn, unit, category, ?, ?,
            COALESCE(?::bigint, price_minor), COALESCE(?::bigint, mrp_minor), wholesale_price_minor, min_wholesale_qty_milli, COALESCE(?::bigint, cost_minor), tax_rate_bp, tax_inclusive, track_stock,
            reorder_milli, preferred_supplier_id, false, custom, true, image_url
     FROM items WHERE id = ? AND tenant_id = ?`,
    [
      newItemId, toBranchId, newBarcode, newBarcode, categoryId, subcategoryId,
      prices?.priceMinor ?? null, prices?.mrpMinor ?? null, prices?.costMinor ?? null,
      sourceItemId, tenantId,
    ],
  );
  if (newBarcode) {
    await q.exec(
      `INSERT INTO product_barcodes (id, tenant_id, branch_id, product_id, barcode, barcode_type, created_at)
       VALUES (?, ?, ?, ?, ?, 'INTERNAL', now())`,
      [newId('bc'), tenantId, toBranchId, newItemId, newBarcode],
    );
  }
  return { id: newItemId, created: true };
}

/** Finds or creates the destination product's variant for the transferred size / colour (new barcode when created). */
async function resolveDestinationVariant(
  q: Queryable,
  tenantId: string,
  toBranchId: string,
  destItemId: string,
  srcVariantId: string,
  rc: ReceiveCtx,
  prices?: NewItemPrices,
): Promise<{ id: string; created: boolean } | null> {
  const sv = await q.one<any>('SELECT * FROM variants WHERE id = ? AND tenant_id = ?', [srcVariantId, tenantId]);
  if (!sv) return null;
  if ((sv.productId ?? sv.product_id) === destItemId) return { id: sv.id, created: false };
  const match = await findDestinationVariant(q, tenantId, destItemId, sv);
  if (match?.id) {
    await q.exec('UPDATE variants SET active = true, updated_at = now() WHERE id = ? AND tenant_id = ? AND active = false', [match.id, tenantId]);
    return { id: match.id, created: false };
  }
  const id = newId('var');
  const barcode = nextBarcode(rc.usedBarcodes);
  await q.exec(
    `INSERT INTO variants (
       id, tenant_id, product_id, size, colour, pattern, sku, barcode,
       price_minor, mrp_minor, cost_minor, stock_milli, reorder_level_milli, active, offer_percentage, uom
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, true, ?, ?)`,
    [
      id, tenantId, destItemId, sv.size ?? null, sv.colour ?? null, sv.pattern ?? null, sv.sku ?? null, barcode,
      prices?.priceMinor ?? Number(sv.priceMinor ?? sv.price_minor ?? 0),
      prices?.mrpMinor !== undefined ? prices.mrpMinor : (sv.mrpMinor ?? sv.mrp_minor ?? null),
      prices?.costMinor ?? Number(sv.costMinor ?? sv.cost_minor ?? 0),
      Number(sv.reorderLevelMilli ?? sv.reorder_level_milli ?? 0),
      sv.offerPercentage ?? sv.offer_percentage ?? 0,
      sv.uom ?? 'pcs',
    ],
  );
  await q.exec(
    `INSERT INTO product_barcodes (id, tenant_id, branch_id, product_id, barcode, barcode_type, created_at)
     VALUES (?, ?, ?, ?, ?, 'INTERNAL', now())`,
    [newId('bc'), tenantId, toBranchId, destItemId, barcode],
  );
  return { id, created: true };
}

export function registerStockTransfers(r: Router) {
  // 1. Get filtered list of stock transfers
  r.get('/api/stock-transfers', requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const role = ctx.user!.role;

    const fromBranch = (ctx.query.fromBranch ?? '').trim().toUpperCase();
    const toBranch = (ctx.query.toBranch ?? '').trim().toUpperCase();
    const branch = (
      (ctx.query.branch as string) ||
      (ctx.req?.headers?.['x-branch-id'] as string) ||
      ''
    ).trim().toUpperCase();
    const status = (ctx.query.status ?? 'all').trim().toLowerCase();
    const search = (ctx.query.search ?? '').trim().toLowerCase();
    const fromDate = (ctx.query.from ?? '').trim();
    const toDate = (ctx.query.to ?? '').trim();
    const page = Math.max(1, V.int(ctx.query.page ?? 1, 'Page', { min: 1 }));
    const limit = Math.min(100, Math.max(1, V.int(ctx.query.limit ?? 10, 'Limit', { min: 1, max: 100 })));
    const offset = (page - 1) * limit;

    let whereSql = `WHERE st.tenant_id = ?`;
    const params: unknown[] = [tenantId];

    // Branch scoping: operates strictly based on currently selected/logged-in branch
    const activeBranch = await getActiveOperatingBranch(ctx.db, ctx);
    if (activeBranch) {
      whereSql += ` AND (st.from_branch = ? OR st.from_branch = ? OR st.to_branch = ? OR st.to_branch = ?)`;
      params.push(activeBranch.code, activeBranch.id, activeBranch.code, activeBranch.id);
    }
    if (fromBranch && fromBranch !== 'ALL') {
      const fbFilter = await resolveBranch(ctx.db, tenantId, fromBranch);
      if (fbFilter) {
        whereSql += ` AND (st.from_branch = ? OR st.from_branch = ?)`;
        params.push(fbFilter.code, fbFilter.id);
      } else {
        whereSql += ` AND st.from_branch = ?`;
        params.push(fromBranch);
      }
    }
    if (toBranch && toBranch !== 'ALL') {
      const tbFilter = await resolveBranch(ctx.db, tenantId, toBranch);
      if (tbFilter) {
        whereSql += ` AND (st.to_branch = ? OR st.to_branch = ?)`;
        params.push(tbFilter.code, tbFilter.id);
      } else {
        whereSql += ` AND st.to_branch = ?`;
        params.push(toBranch);
      }
    }
    if (status && status !== 'all') {
      whereSql += ` AND st.status = ?`;
      params.push(status);
    }
    if (search) {
      whereSql += ` AND (lower(st.transfer_number) LIKE ? OR lower(COALESCE(st.notes, '')) LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`);
    }
    if (fromDate) {
      whereSql += ` AND st.transfer_date >= ?`;
      params.push(fromDate);
    }
    if (toDate) {
      whereSql += ` AND st.transfer_date <= ?`;
      params.push(toDate);
    }

    const countRow = await ctx.db.one<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM stock_transfers st
       ${whereSql}`,
      params,
    );
    const total = Number(countRow?.total ?? 0);

    const rows = await ctx.db.query<any>(
      `SELECT 
        st.id,
        st.tenant_id,
        st.transfer_number,
        st.from_branch,
        fb.name AS from_branch_name,
        st.to_branch,
        tb.name AS to_branch_name,
        st.status,
        st.transfer_date,
        st.requested_by,
        u_req.name AS requested_by_name,
        st.approved_by,
        u_app.name AS approved_by_name,
        st.approved_at,
        st.dispatched_by,
        u_disp.name AS dispatched_by_name,
        st.dispatched_at,
        st.received_by,
        u_rec.name AS received_by_name,
        st.received_at,
        st.notes,
        st.created_at,
        st.updated_at,
        COALESCE((SELECT COUNT(*)::int FROM stock_transfer_lines stl WHERE stl.transfer_id = st.id), 0) AS items_count
       FROM stock_transfers st
       LEFT JOIN branches fb ON fb.tenant_id = st.tenant_id AND (fb.code = st.from_branch OR fb.id = st.from_branch)
       LEFT JOIN branches tb ON tb.tenant_id = st.tenant_id AND (tb.code = st.to_branch OR tb.id = st.to_branch)
       LEFT JOIN users u_req ON u_req.id = st.requested_by
       LEFT JOIN users u_app ON u_app.id = st.approved_by
       LEFT JOIN users u_disp ON u_disp.id = st.dispatched_by
       LEFT JOIN users u_rec ON u_rec.id = st.received_by
       ${whereSql}
       ORDER BY st.created_at DESC, st.transfer_number DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );

    const transfers: StockTransfer[] = rows.map((r) => ({
      id: r.id,
      tenantId: r.tenantId ?? r.tenant_id,
      transferNumber: r.transferNumber ?? r.transfer_number,
      fromBranch: r.fromBranch ?? r.from_branch,
      fromBranchName: r.fromBranchName ?? r.from_branch_name ?? r.fromBranch ?? r.from_branch,
      toBranch: r.toBranch ?? r.to_branch,
      toBranchName: r.toBranchName ?? r.to_branch_name ?? r.toBranch ?? r.to_branch,
      status: (r.status as StockTransferStatus),
      transferDate: r.transferDate ? String(r.transferDate).split('T')[0] : String(r.transfer_date).split('T')[0],
      requestedBy: r.requestedBy ?? r.requested_by,
      requestedByName: r.requestedByName ?? r.requested_by_name ?? 'Staff User',
      approvedBy: r.approvedBy ?? r.approved_by,
      approvedByName: r.approvedByName ?? r.approved_by_name,
      approvedAt: r.approvedAt ?? r.approved_at,
      dispatchedBy: r.dispatchedBy ?? r.dispatched_by,
      dispatchedByName: r.dispatchedByName ?? r.dispatched_by_name,
      dispatchedAt: r.dispatchedAt ?? r.dispatched_at,
      receivedBy: r.receivedBy ?? r.received_by,
      receivedByName: r.receivedByName ?? r.received_by_name,
      receivedAt: r.receivedAt ?? r.received_at,
      notes: r.notes || null,
      itemsCount: Number(r.itemsCount ?? r.items_count ?? 0),
      createdAt: r.createdAt ?? r.created_at,
      updatedAt: r.updatedAt ?? r.updated_at,
    }));

    return {
      transfers,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  });

  // 2. Next Transfer Number Preview
  r.get('/api/stock-transfers/next-number', requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const primaryBranch = await ctx.db.one<{ id: string }>(
      `SELECT id FROM branches WHERE tenant_id = ? ORDER BY code = 'MAIN' DESC, created_at ASC LIMIT 1`,
      [tenantId],
    );
    const trfBranchId = primaryBranch?.id;
    let nextNo = 1;
    if (trfBranchId) {
      const series = await ctx.db.one<{ next_no: number }>(
        `SELECT next_no FROM number_series WHERE tenant_id = ? AND branch_id = ? AND series = 'TRF'`,
        [tenantId, trfBranchId],
      );
      nextNo = Number(series?.next_no ?? 1);
    } else {
      const series = await ctx.db.one<{ next_no: number }>(
        `SELECT next_no FROM number_series WHERE tenant_id = ? AND series = 'TRF' ORDER BY next_no DESC LIMIT 1`,
        [tenantId],
      );
      nextNo = Number(series?.next_no ?? 1);
    }

    const maxRow = await ctx.db.one<any>(
      `SELECT transfer_number FROM stock_transfers WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 1`,
      [tenantId],
    );
    if (maxRow) {
      const match = (maxRow?.transferNumber ?? maxRow?.transfer_number ?? '').match(/TRF-(\d+)/);
      if (match) {
        nextNo = Math.max(nextNo, parseInt(match[1], 10) + 1);
      }
    }

    return {
      nextTransferNumber: `TRF-${String(nextNo).padStart(4, '0')}`,
    };
  });

  // 3. Available stock per item for a specific branch (consolidated by unique product)
  r.get('/api/stock-transfers/branch-stock', requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const branchParam = ((ctx.query.branch as string) ?? 'MAIN').trim();
    const q = (ctx.query.q ?? '').trim().toLowerCase();
    const categoryParam = ((ctx.query.category as string) ?? '').trim();
    const limit = Math.min(200, Math.max(1, V.int(ctx.query.limit ?? 100, 'Limit', { min: 1, max: 200 })));
    const availableOnly = ctx.query.availableOnly === 'true' || ctx.query.availableOnly === '1';

    const fb = await resolveBranch(ctx.db, tenantId, branchParam);
    if (!fb) {
      return {
        branch: branchParam,
        items: [],
      };
    }

    let querySql = `
      WITH branch_item_stock AS (
        SELECT 
          i.id,
          i.tenant_id,
          i.name,
          i.sku,
          i.barcode,
          i.unit,
          i.category,
          i.cost_minor,
          i.price_minor,
          i.track_batch,
          i.branch_id,
          i.created_at,
          COALESCE((
            SELECT SUM(sm.qty_milli)
            FROM stock_moves sm
            WHERE sm.item_id = i.id 
              AND sm.tenant_id = i.tenant_id 
              AND (
                sm.branch_id = ? 
                OR (sm.branch_id IS NULL AND (UPPER(sm.location) = UPPER(?) OR UPPER(sm.location) = UPPER(?)))
              )
          ), 0)::bigint AS stock_milli
        FROM items i
        WHERE i.tenant_id = ? 
          AND i.active = true 
          AND i.track_stock = true
          AND (
            i.branch_id = ?
            OR EXISTS (
              SELECT 1 
              FROM stock_moves sm2 
              WHERE sm2.tenant_id = i.tenant_id 
                AND sm2.item_id = i.id 
                AND (
                  sm2.branch_id = ? 
                  OR (sm2.branch_id IS NULL AND (UPPER(sm2.location) = UPPER(?) OR UPPER(sm2.location) = UPPER(?)))
                )
            )
          )
      ),
      consolidated AS (
        SELECT 
          (ARRAY_AGG(id ORDER BY (branch_id = ?) DESC, stock_milli DESC, created_at ASC))[1] AS id,
          (ARRAY_AGG(name ORDER BY (branch_id = ?) DESC, stock_milli DESC, created_at ASC))[1] AS name,
          (ARRAY_AGG(sku ORDER BY (branch_id = ?) DESC, stock_milli DESC, created_at ASC))[1] AS sku,
          (ARRAY_AGG(barcode ORDER BY (branch_id = ?) DESC, stock_milli DESC, created_at ASC))[1] AS barcode,
          (ARRAY_AGG(unit ORDER BY (branch_id = ?) DESC, stock_milli DESC, created_at ASC))[1] AS unit,
          (ARRAY_AGG(category ORDER BY (branch_id = ?) DESC, stock_milli DESC, created_at ASC))[1] AS category,
          (ARRAY_AGG(cost_minor ORDER BY (branch_id = ?) DESC, stock_milli DESC, created_at ASC))[1] AS cost_minor,
          (ARRAY_AGG(price_minor ORDER BY (branch_id = ?) DESC, stock_milli DESC, created_at ASC))[1] AS price_minor,
          BOOL_OR(track_batch) AS track_batch,
          SUM(stock_milli) AS available_stock_milli,
          ARRAY_AGG(id) AS all_item_ids
        FROM branch_item_stock
        GROUP BY 
          COALESCE(NULLIF(UPPER(TRIM(sku)), ''), NULLIF(TRIM(barcode), ''), NULLIF(LOWER(TRIM(name)), ''))
      )
      SELECT * FROM consolidated
      WHERE 1=1
    `;
    const params: unknown[] = [
      fb.id, fb.code, fb.id,
      tenantId,
      fb.id,
      fb.id, fb.code, fb.id,
      fb.id, fb.id, fb.id, fb.id, fb.id, fb.id, fb.id, fb.id,
    ];

    if (q) {
      querySql += ` AND (
        LOWER(name) LIKE ? 
        OR LOWER(COALESCE(sku, '')) LIKE ? 
        OR LOWER(COALESCE(barcode, '')) LIKE ?
        OR LOWER(COALESCE(category, '')) LIKE ?
        OR EXISTS (
          SELECT 1 
          FROM product_barcodes pb 
          WHERE pb.tenant_id = ? 
            AND pb.product_id = ANY(all_item_ids)
            AND LOWER(pb.barcode) LIKE ?
        )
        OR EXISTS (
          SELECT 1
          FROM variants v
          WHERE v.tenant_id = ?
            AND v.product_id = ANY(all_item_ids)
            AND v.active = true
            AND (LOWER(COALESCE(v.sku, '')) LIKE ? OR LOWER(COALESCE(v.barcode, '')) LIKE ?)
        )
      )`;
      params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, tenantId, `%${q}%`, tenantId, `%${q}%`, `%${q}%`);
    }

    if (categoryParam && categoryParam.toUpperCase() !== 'ALL') {
      querySql += ` AND LOWER(category) = LOWER(?)`;
      params.push(categoryParam);
    }

    if (availableOnly) {
      querySql += ` AND available_stock_milli > 0`;
    }

    querySql += ` ORDER BY name ASC LIMIT ?`;
    params.push(limit);

    const rows = await ctx.db.query<any>(querySql, params);

    // Products with sizes / colours are listed one row per variant: each size has its own stock.
    const idsOf = (r: any): string[] => (r.allItemIds ?? r.all_item_ids ?? [r.id]) as string[];
    const productIds = [...new Set(rows.flatMap(idsOf))];
    const variantRows = productIds.length
      ? await ctx.db.query<any>(
          `SELECT id, product_id, size, colour, sku, barcode, stock_milli, cost_minor, price_minor
           FROM variants WHERE tenant_id = ? AND product_id = ANY(?) AND active = true
           ORDER BY product_id, created_at ASC`,
          [tenantId, productIds],
        )
      : [];
    const variantsByProduct = new Map<string, any[]>();
    for (const v of variantRows) {
      const pid = v.productId ?? v.product_id;
      if (!variantsByProduct.has(pid)) variantsByProduct.set(pid, []);
      variantsByProduct.get(pid)!.push(v);
    }
    const qLower = q;

    const items: any[] = [];
    for (const r of rows) {
      const base = {
        id: r.id,
        name: r.name,
        sku: r.sku || null,
        barcode: r.barcode || null,
        unit: r.unit || 'pcs',
        category: r.category || 'General',
        costMinor: Number(r.costMinor ?? r.cost_minor ?? 0),
        priceMinor: Number(r.priceMinor ?? r.price_minor ?? 0),
        trackBatch: Boolean(r.trackBatch ?? r.track_batch),
        availableStockMilli: Number(r.availableStockMilli ?? r.available_stock_milli ?? 0),
        availableStockUnits: Number(r.availableStockMilli ?? r.available_stock_milli ?? 0) / 1000,
        allItemIds: r.allItemIds ?? r.all_item_ids ?? [r.id],
        variantId: null as string | null,
        variantLabel: null as string | null,
        productName: r.name,
      };
      const vs = idsOf(r).flatMap((id) => variantsByProduct.get(id) ?? []);
      if (vs.length === 0) {
        items.push(base);
        continue;
      }
      const productMatches = !qLower
        || String(r.name ?? '').toLowerCase().includes(qLower)
        || String(r.sku ?? '').toLowerCase().includes(qLower)
        || String(r.category ?? '').toLowerCase().includes(qLower);
      for (const v of vs) {
        const label = variantLabelOf(v);
        const stockMilli = Number(v.stockMilli ?? v.stock_milli ?? 0);
        const vSku = v.sku || r.sku || null;
        const vBarcode = v.barcode || null;
        if (!productMatches && qLower
          && !String(vSku ?? '').toLowerCase().includes(qLower)
          && !String(vBarcode ?? '').toLowerCase().includes(qLower)
          && !label.toLowerCase().includes(qLower)) continue;
        if (availableOnly && stockMilli <= 0) continue;
        items.push({
          ...base,
          name: label ? `${r.name} (${label})` : r.name,
          sku: vSku,
          barcode: vBarcode,
          costMinor: Number(v.costMinor ?? v.cost_minor ?? base.costMinor),
          priceMinor: Number(v.priceMinor ?? v.price_minor ?? base.priceMinor),
          availableStockMilli: stockMilli,
          availableStockUnits: stockMilli / 1000,
          variantId: v.id,
          variantLabel: label || null,
        });
      }
    }

    return {
      branch: fb.code,
      items,
    };
  });

  // 4. Get single stock transfer details, lines, and stock movement records
  // What receiving will create at the destination branch: products / sizes it does not stock yet
  // (with the sender's prices, editable before accepting) and categories that will be created.
  r.get('/api/stock-transfers/:id/receive-preview', requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const st = await ctx.db.one<any>('SELECT * FROM stock_transfers WHERE tenant_id = ? AND id = ?', [tenantId, ctx.params.id]);
    if (!st) throw notFound('Stock transfer not found.');
    const tb = await resolveBranch(ctx.db, tenantId, st.toBranch ?? st.to_branch);
    const toBranchId = tb?.id || (st.toBranch ?? st.to_branch);
    const lineRows = await ctx.db.query<any>(
      'SELECT id, item_id, variant_id FROM stock_transfer_lines WHERE tenant_id = ? AND transfer_id = ? ORDER BY created_at ASC',
      [tenantId, st.id],
    );
    const out: any[] = [];
    for (const l of lineRows) {
      const src = await ctx.db.one<any>('SELECT * FROM items WHERE id = ? AND tenant_id = ?', [l.itemId ?? l.item_id, tenantId]);
      if (!src) continue;
      const variantId = l.variantId ?? l.variant_id ?? null;
      const sv = variantId ? await ctx.db.one<any>('SELECT * FROM variants WHERE id = ? AND tenant_id = ?', [variantId, tenantId]) : null;
      const destItem = await findDestinationItem(ctx.db, tenantId, toBranchId, src);
      const destVariant = sv && destItem
        ? ((sv.productId ?? sv.product_id) === destItem.id ? { id: sv.id } : await findDestinationVariant(ctx.db, tenantId, destItem.id, sv))
        : null;
      const isNewProduct = !destItem;
      const isNewSize = Boolean(sv) && !destVariant;
      if (!isNewProduct && !isNewSize) continue;
      const label = variantLabelOf(sv);
      const priceSrc = sv ?? src;
      const mrp = priceSrc.mrpMinor ?? priceSrc.mrp_minor;
      out.push({
        lineId: l.id,
        itemName: label ? `${src.name} (${label})` : src.name,
        productName: src.name,
        variantLabel: label || null,
        isNewProduct,
        isNewSize,
        costMinor: Number(priceSrc.costMinor ?? priceSrc.cost_minor ?? 0),
        priceMinor: Number(priceSrc.priceMinor ?? priceSrc.price_minor ?? 0),
        mrpMinor: mrp === null || mrp === undefined ? null : Number(mrp),
        missingCategories: isNewProduct ? await missingCategoryNames(ctx.db, tenantId, toBranchId, src) : [],
      });
    }
    return { toBranch: tb?.code ?? (st.toBranch ?? st.to_branch), newItems: out };
  });

  r.get('/api/stock-transfers/:id', requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const transferId = ctx.params.id;

    const row = await ctx.db.one<any>(
      `SELECT 
        st.id,
        st.tenant_id,
        st.transfer_number,
        st.from_branch,
        fb.name AS from_branch_name,
        st.to_branch,
        tb.name AS to_branch_name,
        st.status,
        st.transfer_date,
        st.requested_by,
        u_req.name AS requested_by_name,
        st.approved_by,
        u_app.name AS approved_by_name,
        st.approved_at,
        st.dispatched_by,
        u_disp.name AS dispatched_by_name,
        st.dispatched_at,
        st.received_by,
        u_rec.name AS received_by_name,
        st.received_at,
        st.notes,
        st.created_at,
        st.updated_at
       FROM stock_transfers st
       LEFT JOIN branches fb ON fb.tenant_id = st.tenant_id AND (fb.code = st.from_branch OR fb.id = st.from_branch)
       LEFT JOIN branches tb ON tb.tenant_id = st.tenant_id AND (tb.code = st.to_branch OR tb.id = st.to_branch)
       LEFT JOIN users u_req ON u_req.id = st.requested_by
       LEFT JOIN users u_app ON u_app.id = st.approved_by
       LEFT JOIN users u_disp ON u_disp.id = st.dispatched_by
       LEFT JOIN users u_rec ON u_rec.id = st.received_by
       WHERE st.tenant_id = ? AND st.id = ?`,
      [tenantId, transferId],
    );

    if (!row) throw notFound('Stock transfer not found');

    const fromBranch = row.fromBranch ?? row.from_branch;
    const toBranch = row.toBranch ?? row.to_branch;
    const transferNumber = row.transferNumber ?? row.transfer_number;

    const fb = await resolveBranch(ctx.db, tenantId, fromBranch);
    const fbId = fb?.id || fromBranch;
    const fbCode = fb?.code || fromBranch;

    const tb = await resolveBranch(ctx.db, tenantId, toBranch);

    // Fetch lines
    const lineRows = await ctx.db.query<any>(
      `SELECT 
        stl.id,
        stl.transfer_id,
        stl.item_id,
        stl.variant_id,
        v.size AS variant_size,
        v.colour AS variant_colour,
        v.stock_milli AS variant_stock_milli,
        i.name AS item_name,
        COALESCE(v.sku, i.sku) AS item_sku,
        COALESCE(v.barcode, i.barcode) AS item_barcode,
        stl.qty_milli,
        stl.received_qty_milli,
        stl.discrepancy_milli,
        stl.discrepancy_reason,
        stl.unit,
        stl.batch_no,
        stl.expiry,
        COALESCE((
          SELECT SUM(sm.qty_milli)
          FROM stock_moves sm
          JOIN items i_match ON i_match.id = sm.item_id AND i_match.tenant_id = sm.tenant_id
          WHERE sm.tenant_id = stl.tenant_id 
            AND (
              i_match.id = stl.item_id
              OR (i_match.sku IS NOT NULL AND i_match.sku != '' AND UPPER(TRIM(i_match.sku)) = UPPER(TRIM(i.sku)))
              OR (i_match.barcode IS NOT NULL AND i_match.barcode != '' AND TRIM(i_match.barcode) = TRIM(i.barcode))
              OR (LOWER(TRIM(i_match.name)) = LOWER(TRIM(i.name)))
            )
            AND (
              sm.branch_id = ?
              OR (sm.branch_id IS NULL AND (UPPER(sm.location) = UPPER(?) OR UPPER(sm.location) = UPPER(?)))
            )
        ), 0)::bigint AS available_stock_milli
       FROM stock_transfer_lines stl
       JOIN items i ON i.id = stl.item_id AND i.tenant_id = stl.tenant_id
       LEFT JOIN variants v ON v.id = stl.variant_id AND v.tenant_id = stl.tenant_id
       WHERE stl.tenant_id = ? AND stl.transfer_id = ?
       ORDER BY stl.created_at ASC`,
      [fbId, fbCode, fbId, tenantId, transferId],
    );

    const lines: StockTransferLine[] = lineRows.map((l) => {
      const variantId = l.variantId ?? l.variant_id ?? null;
      const label = variantLabelOf({ size: l.variantSize ?? l.variant_size, colour: l.variantColour ?? l.variant_colour });
      const baseName = l.itemName ?? l.item_name;
      return {
      id: l.id,
      transferId: l.transferId ?? l.transfer_id,
      itemId: l.itemId ?? l.item_id,
      variantId,
      variantLabel: label || null,
      itemName: label ? `${baseName} (${label})` : baseName,
      itemSku: l.itemSku ?? l.item_sku,
      itemBarcode: l.itemBarcode ?? l.item_barcode,
      qtyMilli: Number(l.qtyMilli ?? l.qty_milli ?? 0),
      receivedQtyMilli: Number(l.receivedQtyMilli ?? l.received_qty_milli ?? 0),
      discrepancyMilli: Number(l.discrepancyMilli ?? l.discrepancy_milli ?? 0),
      discrepancyReason: l.discrepancyReason ?? l.discrepancy_reason ?? null,
      unit: l.unit || 'pcs',
      batchNo: l.batchNo ?? l.batch_no ?? null,
      expiry: l.expiry ?? null,
      availableStockMilli: variantId
        ? Number(l.variantStockMilli ?? l.variant_stock_milli ?? 0)
        : Number(l.availableStockMilli ?? l.available_stock_milli ?? 0),
    };
    });

    // Fetch associated stock movements for both source and destination branches
    const moves = await ctx.db.query<any>(
      `SELECT 
        sm.id, sm.seq, sm.branch_id, sm.item_id, sm.location, sm.qty_milli, sm.kind,
        sm.ref_type, sm.ref_id, sm.ref_line_id, sm.batch_no, sm.expiry,
        sm.reason, sm.notes, sm.created_at,
        i.name AS item_name, i.sku AS item_sku, i.barcode AS item_barcode, i.unit AS item_unit
       FROM stock_moves sm
       JOIN items i ON i.id = sm.item_id AND i.tenant_id = sm.tenant_id
       WHERE sm.tenant_id = ? AND sm.ref_type = 'stock_transfer' AND sm.ref_id = ?
       ORDER BY sm.seq ASC`,
      [tenantId, transferId],
    );

    const sourceMoves: StockMove[] = [];
    const destinationMoves: StockMove[] = [];

    for (const m of moves) {
      const formatted: StockMove = {
        id: m.id,
        seq: Number(m.seq),
        itemId: m.itemId ?? m.item_id,
        itemName: m.itemName ?? m.item_name,
        sku: m.sku ?? m.item_sku,
        barcode: m.barcode ?? m.item_barcode,
        unit: m.unit ?? m.item_unit ?? 'pcs',
        location: m.location,
        qtyMilli: Number(m.qtyMilli ?? m.qty_milli),
        kind: m.kind,
        refType: m.refType ?? m.ref_type,
        refId: m.refId ?? m.ref_id,
        refLineId: m.refLineId ?? m.ref_line_id,
        refNumber: transferNumber,
        batchNo: m.batchNo ?? m.batch_no,
        expiry: m.expiry,
        reason: m.reason,
        notes: m.notes,
        createdAt: m.createdAt ?? m.created_at,
      };

      const mBranchId = m.branchId ?? m.branch_id;
      const isSource =
        (fb && (mBranchId === fb.id || m.location === fb.code || m.location === fb.id)) ||
        m.location === fromBranch ||
        Number(m.qtyMilli ?? m.qty_milli) < 0;

      if (isSource) {
        sourceMoves.push(formatted);
      } else {
        destinationMoves.push(formatted);
      }
    }

    // Activity log from audit_log
    const activityLog = await ctx.db.query<any>(
      `SELECT al.id, al.action, al.user_name, al.created_at, al.detail
       FROM audit_log al
       WHERE al.tenant_id = ? AND al.entity = 'stock_transfer' AND al.entity_id = ?
       ORDER BY al.created_at ASC`,
      [tenantId, transferId],
    );

    const transfer: StockTransfer = {
      id: row.id,
      tenantId: row.tenantId ?? row.tenant_id,
      transferNumber: row.transferNumber ?? row.transfer_number,
      fromBranch: row.fromBranch ?? row.from_branch,
      fromBranchName: row.fromBranchName ?? row.from_branch_name ?? row.fromBranch ?? row.from_branch,
      toBranch: row.toBranch ?? row.to_branch,
      toBranchName: row.toBranchName ?? row.to_branch_name ?? row.toBranch ?? row.to_branch,
      status: (row.status as StockTransferStatus),
      transferDate: row.transferDate ? String(row.transferDate).split('T')[0] : String(row.transfer_date).split('T')[0],
      requestedBy: row.requestedBy ?? row.requested_by,
      requestedByName: row.requestedByName ?? row.requested_by_name ?? 'Staff User',
      approvedBy: row.approvedBy ?? row.approved_by,
      approvedByName: row.approvedByName ?? row.approved_by_name,
      approvedAt: row.approvedAt ?? row.approved_at,
      dispatchedBy: row.dispatchedBy ?? row.dispatched_by,
      dispatchedByName: row.dispatchedByName ?? row.dispatched_by_name,
      dispatchedAt: row.dispatchedAt ?? row.dispatched_at,
      receivedBy: row.receivedBy ?? row.received_by,
      receivedByName: row.receivedByName ?? row.received_by_name,
      receivedAt: row.receivedAt ?? row.received_at,
      notes: row.notes || null,
      itemsCount: lines.length,
      lines,
      stockMoves: {
        source: sourceMoves,
        destination: destinationMoves,
      },
      createdAt: row.createdAt ?? row.created_at,
      updatedAt: row.updatedAt ?? row.updated_at,
    };

    return {
      transfer,
      lines,
      stockMoves: {
        source: sourceMoves,
        destination: destinationMoves,
      },
      activityLog,
    };
  });

  // 5. Create a new Stock Transfer
  r.post('/api/stock-transfers', requirePerm('stock.transfer'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const body = ctx.body ?? {};

    const fromBranchParam = V.str(body.fromBranch, 'Source Branch (From Branch)', { min: 1 }).trim();
    const toBranchParam = V.str(body.toBranch, 'Destination Branch (To Branch)', { min: 1 }).trim();
    const notes = typeof body.notes === 'string' ? body.notes.trim() : null;
    const transferDate = (body.transferDate ? String(body.transferDate).split('T')[0] : new Date().toISOString().split('T')[0]);
    const rawLines = Array.isArray(body.lines) ? body.lines : [];

    const fb = await resolveBranch(ctx.db, tenantId, fromBranchParam);
    if (!fb) {
      throw bad(`Source branch "${fromBranchParam}" does not exist in your store.`);
    }
    const tb = await resolveBranch(ctx.db, tenantId, toBranchParam);
    if (!tb) {
      throw bad(`Destination branch "${toBranchParam}" does not exist in your store.`);
    }
    if (fb.id === tb.id) {
      throw bad('Source branch and Destination branch cannot be the same. Please select different branches.');
    }

    if (rawLines.length === 0) {
      throw bad('Please add at least one product to the stock transfer.');
    }

    // Role & branch verification: Source branch must match active operating branch
    const isSuper = (ctx.user?.role as string) === 'owner' || (ctx.user?.role as string) === 'admin' || String(ctx.user?.role).toUpperCase() === 'SUPER_ADMIN';
    const activeBranch = await getActiveOperatingBranch(ctx.db, ctx);
    if (!isSuper) {
      if (activeBranch && fb.id !== activeBranch.id && fb.code !== activeBranch.code) {
        throw forbidden(`You do not have permission to transfer stock out of branch ${fb.name} (${fb.code}). You are assigned to ${activeBranch.name}.`);
      }
    } else {
      if (ctx.req?.headers?.['x-branch-id'] || ctx.query?.branch) {
        if (activeBranch && fb.id !== activeBranch.id && fb.code !== activeBranch.code) {
          throw forbidden(`Transfer must be created from your active branch (${activeBranch.name}).`);
        }
      }
    }

    // Execute creation in a transaction
    return await ctx.db.tx(async (q: Queryable) => {
      // 1. Atomically generate sequence transfer number: TRF-0001
      const fromBranchId = fb.id;
      const fromBranchCode = fb.code;
      const toBranchId = tb.id;
      const toBranchCode = tb.code;

      const primaryBranch = await q.one<{ id: string }>(
        `SELECT id FROM branches WHERE tenant_id = ? ORDER BY code = 'MAIN' DESC, created_at ASC LIMIT 1`,
        [tenantId],
      );
      const trfBranchId = primaryBranch?.id || fromBranchId;

      const seriesRow = await q.one<{ assignedNo?: number; assigned_no?: number }>(
        `INSERT INTO number_series (tenant_id, branch_id, series, next_no)
         VALUES (?, ?, 'TRF', 2)
         ON CONFLICT (tenant_id, branch_id, series) DO UPDATE SET next_no = number_series.next_no + 1
         RETURNING (next_no - 1) AS assigned_no`,
        [tenantId, trfBranchId],
      );
      let seqNo = Number(seriesRow?.assignedNo ?? seriesRow?.assigned_no ?? 1);
      let transferNumber = `TRF-${String(seqNo).padStart(4, '0')}`;

      // Prevent duplicate transfer_number collision across the tenant
      const existingTrf = await q.one(
        `SELECT id FROM stock_transfers WHERE tenant_id = ? AND transfer_number = ?`,
        [tenantId, transferNumber],
      );
      if (existingTrf) {
        const maxRow = await q.one<any>(
          `SELECT transfer_number FROM stock_transfers WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 1`,
          [tenantId],
        );
        const match = (maxRow?.transferNumber ?? maxRow?.transfer_number ?? '').match(/TRF-(\d+)/);
        const nextNum = match ? parseInt(match[1], 10) + 1 : seqNo + 1;
        transferNumber = `TRF-${String(nextNum).padStart(4, '0')}`;
        await q.exec(
          `INSERT INTO number_series (tenant_id, branch_id, series, next_no)
           VALUES (?, ?, 'TRF', ?)
           ON CONFLICT (tenant_id, branch_id, series) DO UPDATE SET next_no = GREATEST(number_series.next_no, ?)`,
          [tenantId, trfBranchId, nextNum + 1, nextNum + 1],
        );
      }

      // 2. Insert stock_transfers header
      const transferId = newId('trf');
      await q.exec(
        `INSERT INTO stock_transfers (
          id, tenant_id, transfer_number, from_branch, to_branch, status, transfer_date, requested_by, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, now(), now())`,
        [transferId, tenantId, transferNumber, fromBranchCode, toBranchCode, transferDate, ctx.user!.id, notes],
      );

      // 3. Validate products & available stock, then insert stock_transfer_lines
      const seenItems = new Set<string>();
      for (const item of rawLines) {
        const itemId = V.str(item.itemId ?? item.id, 'Product ID');

        const rawQty = item.qty ?? item.quantity ?? (item.qtyMilli ? item.qtyMilli / 1000 : 0);
        const qty = typeof rawQty === 'number' ? rawQty : Number(rawQty);
        if (!Number.isFinite(qty) || qty <= 0) {
          throw bad('Quantity must be greater than zero.', 'VALIDATION', { field: 'quantity' });
        }
        const qtyMilli = Math.round(qty * 1000);

        // Verify item exists and belongs to or has inventory in source branch
        const itemRow = await q.one<any>(
          `SELECT id, name, unit, sku, barcode, track_stock, track_batch, branch_id FROM items WHERE tenant_id = ? AND id = ? AND active = true`,
          [tenantId, itemId],
        );
        if (!itemRow) {
          throw bad(`Product with ID ${itemId} was not found or is inactive.`);
        }

        // Products with sizes / colours are transferred per variant (each size has its own stock).
        const variantId = item.variantId ? String(item.variantId).trim() : '';
        if (variantId) {
          const v = await q.one<any>(
            `SELECT v.id, v.product_id, v.size, v.colour, v.stock_milli, v.active, i.branch_id
             FROM variants v JOIN items i ON i.id = v.product_id AND i.tenant_id = v.tenant_id
             WHERE v.tenant_id = ? AND v.id = ?`,
            [tenantId, variantId],
          );
          if (!v || v.active === false) {
            throw bad(`The selected size of "${itemRow.name}" was not found or is inactive.`);
          }
          const label = variantLabelOf(v);
          const vName = label ? `${itemRow.name} (${label})` : itemRow.name;
          if ((v.branchId ?? v.branch_id) !== fromBranchId) {
            throw bad(`"${vName}" does not belong to source branch ${fb.name} (${fb.code}).`);
          }
          if (seenItems.has(`v:${variantId}`)) {
            throw bad(`Duplicate product "${vName}" in transfer list. Please consolidate quantities into one row.`);
          }
          seenItems.add(`v:${variantId}`);
          const vStock = Number(v.stockMilli ?? v.stock_milli ?? 0);
          if (vStock <= 0) {
            throw bad(`Cannot transfer "${vName}": 0 available stock at source branch ${fb.name} (${fb.code}).`);
          }
          if (vStock < qtyMilli) {
            throw bad(
              `Insufficient stock for "${vName}" at source branch ${fb.name} (${fb.code}). Available: ${(vStock / 1000).toLocaleString('en-IN')}, Requested: ${qty.toLocaleString('en-IN')}`,
            );
          }
          await q.exec(
            `INSERT INTO stock_transfer_lines (
              id, tenant_id, transfer_id, item_id, variant_id, qty_milli, received_qty_milli, discrepancy_milli, unit, batch_no, expiry, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, now())`,
            [newId('trfl'), tenantId, transferId, v.productId ?? v.product_id, variantId, qtyMilli, item.unit || itemRow.unit || 'pcs', item.batchNo || null, item.expiry || null],
          );
          continue;
        }

        const hasVariants = await q.one(
          'SELECT 1 FROM variants WHERE tenant_id = ? AND product_id = ? AND active = true LIMIT 1',
          [tenantId, itemId],
        );
        if (hasVariants) {
          throw bad(`"${itemRow.name}" has sizes / colours. Please choose which size to transfer.`, 'VARIANT_REQUIRED');
        }

        const productKey = itemRow.sku ? `sku:${String(itemRow.sku).trim().toUpperCase()}` : (itemRow.barcode ? `bc:${String(itemRow.barcode).trim()}` : `name:${String(itemRow.name).trim().toLowerCase()}`);
        if (seenItems.has(itemId) || seenItems.has(productKey)) {
          throw bad(`Duplicate product "${itemRow.name}" in transfer list. Please consolidate quantities into one row.`);
        }
        seenItems.add(itemId);
        seenItems.add(productKey);

        // Find all matching item IDs belonging to this product
        const matchingItems = await q.query<{ id: string }>(
          `SELECT id FROM items
           WHERE tenant_id = ? AND active = true AND (
             id = ?
             OR (sku IS NOT NULL AND sku != '' AND UPPER(TRIM(sku)) = UPPER(TRIM(?)))
             OR (barcode IS NOT NULL AND barcode != '' AND TRIM(barcode) = TRIM(?))
             OR (LOWER(TRIM(name)) = LOWER(TRIM(?)))
           )`,
          [tenantId, itemId, itemRow.sku || '', itemRow.barcode || '', itemRow.name],
        );
        const matchingIds = matchingItems.map((m) => m.id);

        const belongs = (itemRow.branchId ?? itemRow.branch_id) === fromBranchId || await q.one(
          `SELECT 1 FROM stock_moves WHERE tenant_id = ? AND item_id = ANY(?) AND (
             branch_id = ? OR (branch_id IS NULL AND (UPPER(location) = UPPER(?) OR UPPER(location) = UPPER(?)))
           ) LIMIT 1`,
          [tenantId, matchingIds, fromBranchId, fromBranchCode, fromBranchId],
        );
        if (!belongs) {
          throw bad(`Product "${itemRow.name}" does not belong to source branch ${fb.name} (${fb.code}).`);
        }

        // Available stock check across all consolidated item records for this product at fromBranch
        const stockRow = await q.one<{ stockMilli?: number; stock_milli?: number }>(
          `SELECT COALESCE(SUM(qty_milli), 0)::bigint AS stock_milli
           FROM stock_moves
           WHERE tenant_id = ? AND item_id = ANY(?) AND (
             branch_id = ? OR (branch_id IS NULL AND (UPPER(location) = UPPER(?) OR UPPER(location) = UPPER(?)))
           )`,
          [tenantId, matchingIds, fromBranchId, fromBranchCode, fromBranchId],
        );
        const availableStockMilli = Number(stockRow?.stockMilli ?? stockRow?.stock_milli ?? 0);

        if (availableStockMilli <= 0) {
          throw bad(`Cannot transfer "${itemRow.name}": 0 available stock at source branch ${fb.name} (${fb.code}).`);
        }

        if (availableStockMilli < qtyMilli) {
          throw bad(
            `Insufficient stock for "${itemRow.name}" at source branch ${fb.name} (${fb.code}). Available: ${(availableStockMilli / 1000).toLocaleString('en-IN')}, Requested: ${qty.toLocaleString('en-IN')}`,
          );
        }

        const lineId = newId('trfl');
        await q.exec(
          `INSERT INTO stock_transfer_lines (
            id, tenant_id, transfer_id, item_id, qty_milli, received_qty_milli, discrepancy_milli, unit, batch_no, expiry, created_at
          ) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, now())`,
          [lineId, tenantId, transferId, itemId, qtyMilli, item.unit || itemRow.unit || 'pcs', item.batchNo || null, item.expiry || null],
        );
      }

      await audit(q, ctx, {
        action: 'stock_transfer.create',
        entity: 'stock_transfer',
        entityId: transferId,
        detail: {
          transferNumber,
          fromBranch: fromBranchCode,
          toBranch: toBranchCode,
          itemsCount: rawLines.length,
          transferDate,
        },
      });

      return {
        success: true,
        transferId,
        transferNumber,
        message: `Stock transfer ${transferNumber} created successfully.`,
      };
    });
  });

  // 6. Dispatch stock transfer (reduces available stock at source branch and marks in_transit)
  r.post('/api/stock-transfers/:id/dispatch', requirePerm('stock.transfer'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const transferId = ctx.params.id;

    return await ctx.db.tx(async (q: Queryable) => {
      // 1. Lock transfer row
      const st = await q.one<any>(
        `SELECT * FROM stock_transfers WHERE tenant_id = ? AND id = ? FOR UPDATE`,
        [tenantId, transferId],
      );
      if (!st) throw notFound('Stock transfer not found.');

      if (st.status === 'in_transit') {
        throw conflict('This stock transfer is already in transit.', 'ALREADY_DISPATCHED');
      }
      if (st.status === 'completed' || st.status === 'received' || st.status === 'partially_received') {
        throw bad('Cannot dispatch a transfer that is already received or completed.', 'ALREADY_COMPLETED');
      }
      if (st.status === 'cancelled' || st.status === 'rejected') {
        throw bad('Cannot dispatch a cancelled or rejected transfer.', 'INVALID_STATUS');
      }
      if (!['draft', 'requested', 'approved', 'pending'].includes(st.status)) {
        throw bad(`Cannot dispatch transfer with status "${st.status}". Transfer must be in Pending status.`, 'INVALID_STATUS');
      }

      const fromBranch = st.fromBranch ?? st.from_branch;
      const toBranch = st.toBranch ?? st.to_branch;
      const transferNumber = st.transferNumber ?? st.transfer_number;

      const fb = await resolveBranch(q, tenantId, fromBranch);
      const fromBranchId = fb?.id || fromBranch;
      const fromBranchCode = fb?.code || fromBranch;

      const tb = await resolveBranch(q, tenantId, toBranch);
      const toBranchId = tb?.id || toBranch;
      const toBranchCode = tb?.code || toBranch;

      // Check user permissions: ONLY sending / source branch can dispatch
      const userRole = String(ctx.user?.role ?? '').toLowerCase();
      const isSuper = userRole === 'owner' || userRole === 'admin' || userRole === 'super_admin';
      const headerBranch = (ctx.req?.headers?.['x-branch-id'] as string || ctx.query?.branch as string || ctx.body?.branch as string || '').trim();

      if (isSuper) {
        if (headerBranch && headerBranch.toLowerCase() !== 'all') {
          const cb = await resolveBranch(q, tenantId, headerBranch);
          if (cb && cb.id !== fromBranchId && cb.code !== fromBranchCode) {
            throw forbidden(`Only source / sending branch (${fb?.name || fromBranchCode}) can dispatch this transfer.`);
          }
        }
      } else {
        const mgrBranch = ctx.user!.branchId || ctx.user!.assignedLocation;
        const cb = await resolveBranch(q, tenantId, mgrBranch);
        if (!cb || (cb.id !== fromBranchId && cb.code !== fromBranchCode)) {
          throw forbidden(`Only source / sending branch (${fb?.name || fromBranchCode}) can dispatch this transfer.`);
        }
      }

      // 2. Fetch lines
      const lines = await q.query<any>(
        `SELECT stl.*, i.name AS item_name
         FROM stock_transfer_lines stl
         JOIN items i ON i.id = stl.item_id AND i.tenant_id = stl.tenant_id
         WHERE stl.tenant_id = ? AND stl.transfer_id = ?`,
        [tenantId, transferId],
      );
      if (lines.length === 0) throw bad('Transfer has no line items.');

      // 3. Re-verify source branch stock with row-level safety and allocate across underlying product item records
      for (const line of lines) {
        const lineItemId = line.itemId ?? line.item_id;
        const lineItemName = line.itemName ?? line.item_name;
        const lineBatchNo = line.batchNo ?? line.batch_no ?? null;
        const lineExpiry = line.expiry ?? null;
        const required = Number(line.qtyMilli ?? line.qty_milli);
        const lineVariantId = line.variantId ?? line.variant_id ?? null;

        if (lineVariantId) {
          // Size / colour line: take the stock out of that variant at the source branch.
          const v = await q.one<any>(
            'SELECT id, product_id, size, colour, stock_milli FROM variants WHERE id = ? AND tenant_id = ? FOR UPDATE',
            [lineVariantId, tenantId],
          );
          const label = variantLabelOf(v);
          const vName = label ? `${lineItemName} (${label})` : lineItemName;
          const vStock = Number(v?.stockMilli ?? v?.stock_milli ?? 0);
          if (!v || vStock < required) {
            throw bad(
              `Cannot dispatch: stock for "${vName}" dropped below transfer quantity at ${fromBranchCode}. Available: ${vStock / 1000}, Required: ${required / 1000}`,
            );
          }
          await q.exec(
            `INSERT INTO stock_moves (
              id, tenant_id, branch_id, item_id, variant_id, location, qty_milli, kind, ref_type, ref_id, ref_line_id, batch_no, expiry, reason, notes, user_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'transfer', 'stock_transfer', ?, ?, ?, ?, 'Stock transfer dispatch out', ?, ?, now())`,
            [
              newId('sm'), tenantId, fromBranchId, v.productId ?? v.product_id, v.id, fromBranchCode, -required,
              transferId, line.id, lineBatchNo, lineExpiry, `Transferred to ${toBranchCode} (${transferNumber})`, ctx.user!.id,
            ],
          );
          await q.exec('UPDATE variants SET stock_milli = stock_milli - ?, updated_at = now() WHERE id = ? AND tenant_id = ?', [required, v.id, tenantId]);
          continue;
        }

        const lineItemRow = await q.one<any>(
          `SELECT sku, barcode, name FROM items WHERE id = ? AND tenant_id = ?`,
          [lineItemId, tenantId],
        );
        const matchingItems = await q.query<{ id: string }>(
          `SELECT id FROM items
           WHERE tenant_id = ? AND active = true AND (
             id = ?
             OR (sku IS NOT NULL AND sku != '' AND UPPER(TRIM(sku)) = UPPER(TRIM(?)))
             OR (barcode IS NOT NULL AND barcode != '' AND TRIM(barcode) = TRIM(?))
             OR (LOWER(TRIM(name)) = LOWER(TRIM(?)))
           )`,
          [tenantId, lineItemId, lineItemRow?.sku || '', lineItemRow?.barcode || '', lineItemRow?.name || ''],
        );
        const matchingIds = matchingItems.map((m) => m.id);

        const stockRows = await q.query<{ itemId?: string; item_id?: string; availableMilli?: number; available_milli?: number }>(
          `SELECT sm.item_id, COALESCE(SUM(sm.qty_milli), 0)::bigint AS available_milli
           FROM stock_moves sm
           WHERE sm.tenant_id = ? 
             AND sm.item_id = ANY(?) 
             AND (
               sm.branch_id = ? OR (sm.branch_id IS NULL AND (UPPER(sm.location) = UPPER(?) OR UPPER(sm.location) = UPPER(?)))
             )
           GROUP BY sm.item_id
           HAVING COALESCE(SUM(sm.qty_milli), 0) > 0
           ORDER BY (sm.item_id = ?) DESC, available_milli DESC`,
          [tenantId, matchingIds, fromBranchId, fromBranchCode, fromBranchId, lineItemId],
        );

        const totalAvailable = stockRows.reduce((acc, r) => acc + Number(r.availableMilli ?? r.available_milli ?? 0), 0);
        if (totalAvailable < required) {
          throw bad(
            `Cannot dispatch: stock for "${lineItemName}" dropped below transfer quantity at ${fromBranchCode}. Available: ${totalAvailable / 1000}, Required: ${required / 1000}`,
          );
        }

        let remainingToDeduct = required;
        for (const sr of stockRows) {
          if (remainingToDeduct <= 0) break;
          const targetItemId = sr.itemId ?? sr.item_id!;
          const avail = Number(sr.availableMilli ?? sr.available_milli ?? 0);
          const deductMilli = Math.min(remainingToDeduct, avail);
          if (deductMilli <= 0) continue;

          const moveId = newId('sm');
          await q.exec(
            `INSERT INTO stock_moves (
              id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, ref_line_id, batch_no, expiry, reason, notes, user_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'transfer', 'stock_transfer', ?, ?, ?, ?, 'Stock transfer dispatch out', ?, ?, now())`,
            [
              moveId,
              tenantId,
              fromBranchId,
              targetItemId,
              fromBranchCode,
              -deductMilli, // Negative movement at source branch
              transferId,
              line.id,
              lineBatchNo,
              lineExpiry,
              `Transferred to ${toBranchCode} (${transferNumber})`,
              ctx.user!.id,
            ],
          );

          remainingToDeduct -= deductMilli;
        }

        if (remainingToDeduct > 0) {
          const moveId = newId('sm');
          await q.exec(
            `INSERT INTO stock_moves (
              id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, ref_line_id, batch_no, expiry, reason, notes, user_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'transfer', 'stock_transfer', ?, ?, ?, ?, 'Stock transfer dispatch out', ?, ?, now())`,
            [
              moveId,
              tenantId,
              fromBranchId,
              lineItemId,
              fromBranchCode,
              -remainingToDeduct,
              transferId,
              line.id,
              lineBatchNo,
              lineExpiry,
              `Transferred to ${toBranchCode} (${transferNumber})`,
              ctx.user!.id,
            ],
          );
        }
      }

      // Synchronize product active status at source branch (deactivates if stock became 0)
      const dispatchedItemIds = lines.map((l: any) => l.itemId || l.item_id).filter(Boolean);
      if (dispatchedItemIds.length > 0) {
        await syncItemStockStatus(q, tenantId, dispatchedItemIds, fromBranchId);
      }

      // 4. Update transfer status
      await q.exec(
        `UPDATE stock_transfers
         SET status = 'in_transit',
             dispatched_by = ?,
             dispatched_at = now(),
             updated_at = now()
         WHERE id = ?`,
        [ctx.user!.id, transferId],
      );

      await audit(q, ctx, {
        action: 'stock_transfer.dispatch',
        entity: 'stock_transfer',
        entityId: transferId,
        detail: {
          transferNumber,
          fromBranch,
          toBranch,
          dispatchedItems: lines.length,
        },
      });

      return {
        success: true,
        status: 'in_transit',
        message: `Transfer ${transferNumber} dispatched. Stock successfully deducted from ${fromBranch} and marked in transit.`,
      };
    });
  });

  // 7. Accept / Receive stock transfer at destination branch
  const handleAcceptTransfer = async (ctx: any) => {
    const tenantId = ctx.user!.tenantId;
    const transferId = ctx.params.id;
    const body = ctx.body ?? {};
    const itemReceipts: any[] = Array.isArray(body.lines) ? body.lines : [];

    return await ctx.db.tx(async (q: Queryable) => {
      // 1. Lock transfer row
      const st = await q.one<any>(
        `SELECT * FROM stock_transfers WHERE tenant_id = ? AND id = ? FOR UPDATE`,
        [tenantId, transferId],
      );
      if (!st) throw notFound('Stock transfer not found.');

      // 2. Prevent duplicate acceptance or invalid status
      if (st.status === 'completed' || st.status === 'received') {
        throw conflict('This stock transfer has already been accepted and completed.', 'ALREADY_ACCEPTED');
      }
      if (st.status === 'cancelled' || st.status === 'rejected') {
        throw bad(`Cannot accept a transfer that is in "${st.status}" status.`, 'INVALID_STATUS');
      }
      if (['draft', 'requested', 'approved', 'pending'].includes(st.status)) {
        throw bad('Cannot receive transfer: Transfer is in Pending status and has not been dispatched by the sending branch yet.', 'NOT_DISPATCHED');
      }
      if (st.status !== 'in_transit' && st.status !== 'partially_received') {
        throw bad(`Cannot receive transfer with status "${st.status}". Only dispatched transfers can be received.`, 'INVALID_STATUS');
      }

      const fromBranch = st.fromBranch ?? st.from_branch;
      const toBranch = st.toBranch ?? st.to_branch;
      const transferNumber = st.transferNumber ?? st.transfer_number;

      const fb = await resolveBranch(q, tenantId, fromBranch);
      const fromBranchId = fb?.id || fromBranch;
      const fromBranchCode = fb?.code || fromBranch;

      const tb = await resolveBranch(q, tenantId, toBranch);
      const toBranchId = tb?.id || toBranch;
      const toBranchCode = tb?.code || toBranch;

      // 3. Destination branch authorization: ONLY destination branch can accept / receive
      // Sending branch cannot receive its own transfer
      const userRole = String(ctx.user?.role ?? '').toLowerCase();
      const isSuper = userRole === 'owner' || userRole === 'admin' || userRole === 'super_admin';
      const headerBranch = (ctx.req?.headers?.['x-branch-id'] as string || ctx.query?.branch as string || ctx.body?.branch as string || '').trim();

      if (isSuper) {
        // For Super Admin: if operating with an explicit branch scope (from header/query/body), that scope MUST match destination branch
        if (headerBranch && headerBranch.toLowerCase() !== 'all') {
          const cb = await resolveBranch(q, tenantId, headerBranch);
          if (cb && (cb.id === fromBranchId || cb.code === fromBranchCode)) {
            throw forbidden(`Sending branch (${fb?.name || fromBranchCode}) cannot receive its own transfer.`);
          }
          if (cb && cb.id !== toBranchId && cb.code !== toBranchCode) {
            throw forbidden(`Only destination branch (${tb?.name || toBranchCode}) can receive this transfer.`);
          }
        }
      } else {
        // For non-Super Admin (managers / staff): strictly check their assigned branch
        const mgrBranch = ctx.user!.branchId || ctx.user!.assignedLocation;
        const cb = await resolveBranch(q, tenantId, mgrBranch);
        if (cb && (cb.id === fromBranchId || cb.code === fromBranchCode)) {
          throw forbidden(`Sending branch (${fb?.name || fromBranchCode}) cannot receive its own transfer.`);
        }
        if (!cb || (cb.id !== toBranchId && cb.code !== toBranchCode)) {
          throw forbidden(`Only destination branch (${tb?.name || toBranchCode}) can receive this transfer.`);
        }
      }

      // 4. Fetch existing lines
      const lines = await q.query<any>(
        `SELECT stl.*, i.name AS item_name
         FROM stock_transfer_lines stl
         JOIN items i ON i.id = stl.item_id AND i.tenant_id = stl.tenant_id
         WHERE stl.tenant_id = ? AND stl.transfer_id = ?`,
        [tenantId, transferId],
      );
      if (lines.length === 0) throw bad('Transfer has no line items.');

      // 5. Verify that stock was already deducted from source branch during dispatch
      const existingSourceMoves = await q.query<any>(
        `SELECT id FROM stock_moves WHERE tenant_id = ? AND ref_type = 'stock_transfer' AND ref_id = ? AND qty_milli < 0`,
        [tenantId, transferId],
      );
      if (existingSourceMoves.length === 0) {
        throw bad('Integrity error: Source branch stock was not deducted during dispatch. Transfer cannot be received.', 'CORRUPTED_TRANSFER');
      }

      // 6. Check destination stock moves to prevent duplicate addition
      const existingDestMoves = await q.query<any>(
        `SELECT id FROM stock_moves WHERE tenant_id = ? AND ref_type = 'stock_transfer' AND ref_id = ? AND qty_milli > 0`,
        [tenantId, transferId],
      );
      if (existingDestMoves.length > 0) {
        throw conflict('Destination stock has already been credited for this transfer.', 'ALREADY_ACCEPTED');
      }

      let hasDiscrepancy = false;
      const receivedDestItemIds: string[] = [];
      // Prices the receiver confirmed for products / sizes that are new to the destination branch.
      const priceMap = new Map<string, NewItemPrices>();
      const toMinor = (v: unknown): number | undefined => {
        if (v === undefined || v === null || v === '') return undefined;
        const n = Math.round(Number(v));
        if (!Number.isFinite(n) || n < 0) throw bad('Prices for new products must be zero or more.');
        return n;
      };
      for (const p of Array.isArray(body.newItems) ? body.newItems : []) {
        if (!p?.lineId) continue;
        priceMap.set(String(p.lineId), {
          costMinor: toMinor(p.costMinor),
          priceMinor: toMinor(p.priceMinor),
          mrpMinor: p.mrpMinor === null ? null : toMinor(p.mrpMinor),
        });
      }
      const rc: ReceiveCtx = { usedBarcodes: await collectTenantBarcodes(q, tenantId), createdCategories: [] };

      // Products / sizes that the destination branch does not stock yet are only created after the
      // receiver has confirmed them (new barcodes, prices) in the receive screen. An older screen or
      // app that accepts in one click gets an error instead of silently creating products.
      const unconfirmed: string[] = [];
      for (const line of lines) {
        const src = await q.one<any>('SELECT * FROM items WHERE id = ? AND tenant_id = ?', [line.itemId ?? line.item_id, tenantId]);
        if (!src) continue;
        const lineVariantId = line.variantId ?? line.variant_id ?? null;
        const sv = lineVariantId ? await q.one<any>('SELECT * FROM variants WHERE id = ? AND tenant_id = ?', [lineVariantId, tenantId]) : null;
        const destItem = await findDestinationItem(q, tenantId, toBranchId, src);
        const destVariant = sv && destItem
          ? ((sv.productId ?? sv.product_id) === destItem.id ? { id: sv.id } : await findDestinationVariant(q, tenantId, destItem.id, sv))
          : null;
        const isNew = !destItem || (Boolean(sv) && !destVariant);
        if (isNew && !priceMap.has(line.id)) {
          const label = variantLabelOf(sv);
          unconfirmed.push(label ? `${src.name} (${label})` : src.name);
        }
      }
      if (unconfirmed.length > 0) {
        throw conflict(
          `${unconfirmed.join(', ')} ${unconfirmed.length === 1 ? 'is' : 'are'} new to ${tb?.name || toBranchCode}. Please refresh the page and click Receive Stock again to confirm the new barcodes and prices.`,
          'NEW_ITEMS_CONFIRMATION_REQUIRED',
          { items: unconfirmed },
        );
      }
      const receiptMap = new Map<string, { receivedQtyMilli: number; discrepancyReason?: string }>();

      for (const rItem of itemReceipts) {
        const lineId = rItem.lineId ?? rItem.id;
        if (lineId) {
          const recQty = rItem.receivedQty !== undefined
            ? Math.round(Number(rItem.receivedQty) * 1000)
            : (rItem.receivedQtyMilli !== undefined ? Number(rItem.receivedQtyMilli) : undefined);
          receiptMap.set(lineId, {
            receivedQtyMilli: recQty ?? 0,
            discrepancyReason: rItem.discrepancyReason ? String(rItem.discrepancyReason).trim() : undefined,
          });
        }
      }

      for (const line of lines) {
        const lineItemId = line.itemId ?? line.item_id;
        const lineItemName = line.itemName ?? line.item_name;
        const lineBatchNo = line.batchNo ?? line.batch_no ?? null;
        const lineExpiry = line.expiry ?? null;
        const lineDispatchedMilli = Number(line.qtyMilli ?? line.qty_milli);
        const previouslyReceivedMilli = Number(line.receivedQtyMilli ?? line.received_qty_milli ?? 0);

        // If specific line receipt was passed in request, use it; otherwise default to full receipt
        let newReceivedMilli: number;
        let lineReason = line.discrepancyReason ?? line.discrepancy_reason ?? null;

        if (receiptMap.has(line.id)) {
          const entry = receiptMap.get(line.id)!;
          newReceivedMilli = entry.receivedQtyMilli;
          if (entry.discrepancyReason) lineReason = entry.discrepancyReason;
        } else {
          // Default: receive remaining dispatched quantity in full
          newReceivedMilli = lineDispatchedMilli;
        }

        if (newReceivedMilli < 0) {
          throw bad(`Received quantity cannot be negative for ${lineItemName}.`);
        }
        if (newReceivedMilli > lineDispatchedMilli) {
          throw bad(
            `Received quantity (${newReceivedMilli / 1000}) cannot exceed dispatched quantity (${lineDispatchedMilli / 1000}) for ${lineItemName}.`,
          );
        }

        const discrepancyMilli = lineDispatchedMilli - newReceivedMilli;
        if (discrepancyMilli > 0) {
          hasDiscrepancy = true;
          if (!lineReason) {
            throw bad(
              `Shortage discrepancy detected for "${lineItemName}" (${discrepancyMilli / 1000} ${line.unit} missing). A discrepancy reason is required.`,
            );
          }
        }

        // Calculate delta to add to destination branch
        const deltaToAddMilli = newReceivedMilli - previouslyReceivedMilli;

        // Received stock always goes into the DESTINATION branch's own product record (and its own
        // size / colour variant), never under the source branch's ids. Records that the destination
        // does not have yet are created with NEW barcodes, so a barcode never points at two branches.
        const lineVariantId = line.variantId ?? line.variant_id ?? null;
        const linePrices = priceMap.get(line.id);
        const destItem = await resolveDestinationItem(q, tenantId, toBranchId, lineItemId, rc, lineVariantId ? undefined : linePrices);
        const destItemId = destItem.id;
        const destVariant = lineVariantId
          ? await resolveDestinationVariant(q, tenantId, toBranchId, destItemId, lineVariantId, rc, linePrices)
          : null;
        const destVariantId = destVariant?.id ?? null;
        receivedDestItemIds.push(destItemId);

        if (deltaToAddMilli > 0) {
          // Append positive stock movement at destination branch
          const moveId = newId('sm');
          await q.exec(
            `INSERT INTO stock_moves (
              id, tenant_id, branch_id, item_id, variant_id, location, qty_milli, kind, ref_type, ref_id, ref_line_id, batch_no, expiry, reason, notes, user_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'transfer', 'stock_transfer', ?, ?, ?, ?, 'Stock transfer accepted - received at destination', ?, ?, now())`,
            [
              moveId,
              tenantId,
              toBranchId,
              destItemId,
              destVariantId,
              toBranchCode,
              deltaToAddMilli, // Positive movement at destination branch
              transferId,
              line.id,
              lineBatchNo,
              lineExpiry,
              `Received from ${fromBranchCode} (${transferNumber})`,
              ctx.user!.id,
            ],
          );
        }

        if (destVariantId && deltaToAddMilli > 0) {
          await q.exec('UPDATE variants SET stock_milli = stock_milli + ?, updated_at = now() WHERE id = ? AND tenant_id = ?', [deltaToAddMilli, destVariantId, tenantId]);
        }

        // Update line record
        await q.exec(
          `UPDATE stock_transfer_lines
           SET received_qty_milli = ?,
               discrepancy_milli = ?,
               discrepancy_reason = ?,
               dest_item_id = ?,
               dest_variant_id = ?
           WHERE id = ?`,
          [newReceivedMilli, discrepancyMilli, lineReason, destItemId, destVariantId, line.id],
        );
      }

      // Synchronize product active status at destination branch (reactivates if restocked)
      const receivedItemIds = [...new Set(receivedDestItemIds.filter(Boolean))];
      if (receivedItemIds.length > 0) {
        await syncItemStockStatus(q, tenantId, receivedItemIds, toBranchId);
      }

      const finalStatus: StockTransferStatus = hasDiscrepancy ? 'partially_received' : 'completed';

      await q.exec(
        `UPDATE stock_transfers
         SET status = ?,
             received_by = ?,
             received_at = now(),
             updated_at = now()
         WHERE id = ?`,
        [finalStatus, ctx.user!.id, transferId],
      );

      await audit(q, ctx, {
        action: 'stock_transfer.accept',
        entity: 'stock_transfer',
        entityId: transferId,
        detail: {
          transferNumber,
          fromBranch: fromBranchCode,
          toBranch: toBranchCode,
          finalStatus,
          hasDiscrepancy,
          createdCategories: rc.createdCategories,
        },
      });

      return {
        success: true,
        status: finalStatus,
        createdCategories: rc.createdCategories,
        message: hasDiscrepancy
          ? `Transfer ${transferNumber} accepted with shortages recorded.`
          : `Transfer ${transferNumber} accepted in full. Stock updated for both branches.`,
      };
    });
  };

  r.post('/api/stock-transfers/:id/accept', requirePerm('stock.transfer'), handleAcceptTransfer);
  r.post('/api/stock-transfers/:id/receive', requirePerm('stock.transfer'), handleAcceptTransfer);

  // 8. Cancel a stock transfer (if in-transit, reverses deducted stock back to source)
  r.post('/api/stock-transfers/:id/cancel', requirePerm('stock.transfer'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const transferId = ctx.params.id;
    const reason = typeof ctx.body?.reason === 'string' ? ctx.body.reason.trim() : 'Cancelled by user';

    return await ctx.db.tx(async (q: Queryable) => {
      const st = await q.one<any>(
        `SELECT * FROM stock_transfers WHERE tenant_id = ? AND id = ? FOR UPDATE`,
        [tenantId, transferId],
      );
      if (!st) throw notFound('Stock transfer not found.');

      if (st.status === 'completed' || st.status === 'received') {
        throw bad('Cannot cancel a completed stock transfer.');
      }
      if (st.status === 'cancelled') {
        throw bad('Transfer is already cancelled.');
      }

      const fromBranch = st.fromBranch ?? st.from_branch;
      const transferNumber = st.transferNumber ?? st.transfer_number;

      const fb = await resolveBranch(q, tenantId, fromBranch);
      const fromBranchIdRev = fb?.id || fromBranch;
      const fromBranchCodeRev = fb?.code || fromBranch;

      // If it was in transit, restore deducted stock to source branch
      if (st.status === 'in_transit') {
        const dispatchMoves = await q.query<any>(
          `SELECT * FROM stock_moves 
           WHERE tenant_id = ? AND ref_type = 'stock_transfer' AND ref_id = ? AND qty_milli < 0`,
          [tenantId, transferId],
        );

        for (const dm of dispatchMoves) {
          const moveId = newId('sm');
          const dmVariantId = dm.variantId ?? dm.variant_id ?? null;
          const restoreMilli = Math.abs(Number(dm.qtyMilli ?? dm.qty_milli)); // Re-credit source branch exactly what was deducted
          await q.exec(
            `INSERT INTO stock_moves (
              id, tenant_id, branch_id, item_id, variant_id, location, qty_milli, kind, ref_type, ref_id, ref_line_id, reason, notes, user_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'transfer', 'stock_transfer_reversal', ?, ?, 'Stock transfer cancellation reversal', ?, ?, now())`,
            [
              moveId,
              tenantId,
              dm.branchId ?? dm.branch_id ?? fromBranchIdRev,
              dm.itemId ?? dm.item_id,
              dmVariantId,
              dm.location ?? fromBranchCodeRev,
              restoreMilli,
              transferId,
              dm.refLineId ?? dm.ref_line_id,
              `Reversal due to cancellation of ${transferNumber}`,
              ctx.user!.id,
            ],
          );
          if (dmVariantId) {
            await q.exec('UPDATE variants SET stock_milli = stock_milli + ?, updated_at = now() WHERE id = ? AND tenant_id = ?', [restoreMilli, dmVariantId, tenantId]);
          }
        }

        const cancelledItemIds = dispatchMoves.map((dm: any) => dm.itemId ?? dm.item_id).filter(Boolean);
        if (cancelledItemIds.length > 0) {
          await syncItemStockStatus(q, tenantId, cancelledItemIds, fromBranchIdRev);
        }
      }

      await q.exec(
        `UPDATE stock_transfers
         SET status = 'cancelled',
             notes = COALESCE(notes || ' | ', '') || 'Cancelled: ' || ?,
             updated_at = now()
         WHERE id = ?`,
        [reason, transferId],
      );

      await audit(q, ctx, {
        action: 'stock_transfer.cancel',
        entity: 'stock_transfer',
        entityId: transferId,
        detail: {
          transferNumber,
          previousStatus: st.status,
          reason,
        },
      });

      return {
        success: true,
        status: 'cancelled',
        message: `Stock transfer ${transferNumber} cancelled successfully.`,
      };
    });
  });
}
