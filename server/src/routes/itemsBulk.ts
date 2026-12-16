import { requirePerm } from '../auth.ts';
import { resolveBranchScope } from '../branchScope.ts';
import { bad, conflict, HttpError, type Router } from '../http.ts';
import { newId } from '../security.ts';
import { audit } from '../audit.ts';
import { generateUniqueShortSku, generateUniqueInternalBarcode, parseImportNumeric } from '../../../shared/bulkImport.ts';
import { syncItemStockStatus } from '../services/stockStatus.ts';
import { assertTenantCapacity } from '../services/subscriptionService.ts';

// ── Supported GST rates (basis points) ──────────────────────────────────────
const VALID_GST_RATES_BP = new Set([0, 250, 500, 1200, 1800, 2800]);

export interface AdditionalBarcode {
  barcode: string;
  barcodeType?: 'INTERNAL' | 'MANUFACTURER' | null;
}

export interface BulkImportRow {
  name: string;
  sku?: string | null;
  barcode?: string | null;
  barcodeType?: 'INTERNAL' | 'MANUFACTURER' | null;
  additionalBarcodes?: (string | AdditionalBarcode)[] | null;
  productNature?: 'BRANDED' | 'SHOP_PRODUCT' | null;
  productType?: 'retail' | 'wholesale' | 'Retail' | 'Wholesale' | string | null;
  size?: string | null;
  colour?: string | null;
  purchaseDate?: string | null;
  material?: string | null;
  designPattern?: string | null;
  description?: string | null;
  imageUrl?: string | null;
  hsn?: string | null;
  unit?: string | null;
  categoryId?: string | null;
  category?: string | null;
  subcategoryId?: string | null;
  subcategory?: string | null;
  priceMinor: number;          // selling price in paise
  costMinor?: number | null;
  mrpMinor?: number | null;
  offerPercentage?: number | null;
  supplierId?: string | null;
  supplier?: string | null;
  taxRateBp?: number | null;
  taxInclusive?: boolean | null;
  openingQtyMilli?: number | null; // quantity supplied in this import
  reorderMilli?: number | null;
  reorderLevel?: number | null;
  parentProductId?: string | null;

  // Restock & matching fields
  isRestock?: boolean;
  isNewVariant?: boolean;
  status?: string;
  matchedItemId?: string | null;
  updatePrices?: boolean;
  reconciledReplacementQtyMilli?: number | null;
  replacementId?: string | null;
}

interface ValidatedRow extends Omit<BulkImportRow, 'additionalBarcodes'> {
  _rowIndex: number;            // 1-based
  /** User explicitly chose "Create New Product" (isRestock === false sent by the client). */
  userChoseNew?: boolean;
  additionalBarcodes?: { barcode: string; barcodeType: 'INTERNAL' | 'MANUFACTURER' }[];
  imageUrl?: string | null;
  reorderMilli?: number | null;
}

interface RowResult {
  rowIndex: number;
  status: 'created' | 'restocked' | 'skipped';
  name?: string;
  itemId?: string;
  reason?: string;
}

/** Coerce a value to number or null (handles direct numbers, formatted strings with commas/lakhs, etc.). */
function toNum(v: unknown): number | null {
  return parseImportNumeric(v);
}

/** Trim string or return null. */
function toStr(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

/**
 * Validate a single raw row from the payload.
 * Returns { errors } when invalid, or { row } when valid.
 */
function validateRow(raw: Record<string, unknown>, rowIndex: number): { errors: string[] } | { row: ValidatedRow } {
  const errors: string[] = [];

  const name = toStr(raw.name);
  if (!name) errors.push('Product name is required');
  else if (name.length > 120) errors.push('Product name is too long (max 120 characters)');

  const priceRaw = toNum(raw.priceMinor);
  if (priceRaw === null) errors.push('Selling price is required and must be a number');
  else if (priceRaw < 0) errors.push('Selling price cannot be negative');

  const costRaw = toNum(raw.costMinor);
  if (costRaw !== null && costRaw < 0) errors.push('Cost price cannot be negative');

  let openingQtyRaw = toNum(raw.openingQtyMilli ?? raw.openingStockMilli);
  if (openingQtyRaw === null && (raw.openingStock !== undefined || raw.incomingStock !== undefined)) {
    const parsedUnits = toNum(raw.openingStock ?? raw.incomingStock);
    if (parsedUnits !== null) openingQtyRaw = Math.round(parsedUnits * 1000);
  }
  if (openingQtyRaw !== null && openingQtyRaw < 0) errors.push('Stock quantity cannot be negative');

  const reorderRaw = toNum(raw.reorderMilli ?? raw.reorderLevel);
  if (reorderRaw !== null && reorderRaw < 0) errors.push('Reorder level cannot be negative');

  const taxRateBpRaw = toNum(raw.taxRateBp);
  if (taxRateBpRaw !== null && !VALID_GST_RATES_BP.has(taxRateBpRaw)) {
    errors.push(`GST rate ${(taxRateBpRaw / 100).toFixed(1)}% is not a supported rate (valid: 0%, 2.5%, 5%, 12%, 18%, 28%)`);
  }

  const sku = toStr(raw.sku);
  if (sku && sku.length > 60) errors.push('SKU is too long (max 60 characters)');

  let barcode = toStr(raw.barcode);
  let imageUrl = toStr(raw.imageUrl);

  // If barcode is a Drive link or web URL, move it to imageUrl and clear barcode
  if (barcode && (/^https?:\/\//i.test(barcode) || /drive\.google\.com/i.test(barcode) || /googleusercontent\.com/i.test(barcode))) {
    if (!imageUrl) imageUrl = barcode;
    barcode = null;
  }
  if (barcode && barcode.length > 60) errors.push('Barcode is too long (max 60 characters)');

  const rawBarcodeType = toStr(raw.barcodeType);
  const barcodeType: 'INTERNAL' | 'MANUFACTURER' | null =
    rawBarcodeType === 'INTERNAL' || rawBarcodeType === 'MANUFACTURER'
      ? rawBarcodeType
      : null;

  const SCIENTIFIC_NOTATION_RE = /^[0-9]+(\.[0-9]+)?[eE]\+[0-9]+$/;
  if (barcode && SCIENTIFIC_NOTATION_RE.test(barcode)) {
    errors.push('Barcode looks like Excel scientific notation (e.g. 8.9E+12). Format the column as Text and re-export.');
  }
  if (sku && SCIENTIFIC_NOTATION_RE.test(sku)) {
    errors.push('SKU looks like Excel scientific notation. Format the column as Text and re-export.');
  }

  const hsn = toStr(raw.hsn);
  if (hsn && hsn.length > 20) errors.push('HSN code is too long (max 20 characters)');

  const categoryId = toStr(raw.categoryId);
  const category = toStr(raw.category);
  if (category && category.length > 60) errors.push('Category name is too long (max 60 characters)');

  const unit = toStr(raw.unit) || 'pcs';
  if (unit.length > 20) errors.push('Unit is too long (max 20 characters)');

  const isNewVariant = Boolean(raw.isNewVariant || raw.status === 'NEW_VARIANT');
  const matchedItemId = toStr(raw.matchedItemId || raw.parentProductId);
  let isRestock = false;
  if (!isNewVariant) {
    if (typeof raw.isRestock === 'boolean') {
      isRestock = raw.isRestock;
    } else if (matchedItemId && raw.isRestock !== false) {
      isRestock = true;
    }
  }

  if (isRestock && !matchedItemId) {
    errors.push('Matched product ID is required for restock');
  }

  const additionalBarcodes: { barcode: string; barcodeType: 'INTERNAL' | 'MANUFACTURER' }[] = [];
  if (Array.isArray(raw.additionalBarcodes)) {
    for (const item of raw.additionalBarcodes) {
      if (!item) continue;
      const bStr = typeof item === 'string' ? toStr(item) : toStr((item as any).barcode);
      if (!bStr) continue;
      if (bStr.length > 60) {
        errors.push(`Additional barcode "${bStr}" is too long (max 60 characters)`);
      }
      const bTypeStr = typeof item === 'object' && item !== null ? toStr((item as any).barcodeType) : null;
      const bType: 'INTERNAL' | 'MANUFACTURER' =
        bTypeStr === 'INTERNAL' || bTypeStr === 'MANUFACTURER'
          ? bTypeStr
          : (bStr.startsWith('20') && bStr.length === 13 ? 'INTERNAL' : 'MANUFACTURER');
      additionalBarcodes.push({ barcode: bStr, barcodeType: bType });
    }
  }

  const rawNature = toStr(raw.productNature);
  const productNature: 'BRANDED' | 'SHOP_PRODUCT' | null =
    rawNature === 'BRANDED' || rawNature === 'SHOP_PRODUCT' ? rawNature : null;

  const rawProductType = toStr(raw.productType);
  const productType = rawProductType && rawProductType.toLowerCase() === 'wholesale' ? 'wholesale' : 'retail';
  const size = toStr(raw.size);
  const colour = toStr(raw.colour ?? (raw as any).color);
  const material = toStr(raw.material);
  const designPattern = toStr(raw.designPattern ?? raw.design_pattern);
  const description = toStr(raw.description);
  const mrpRaw = toNum(raw.mrpMinor ?? raw.mrp);
  const mrpMinor = mrpRaw !== null && mrpRaw >= 0 ? Math.round(mrpRaw) : Math.round(priceRaw!);
  const offerRaw = toNum(raw.offerPercentage ?? raw.offer_percentage ?? raw.offer);
  const offerPercentage = offerRaw !== null ? Math.max(0, Math.min(100, offerRaw)) : 0;
  const subcategoryId = toStr(raw.subcategoryId);
  const subcategory = toStr(raw.subcategory);
  const supplierId = toStr(raw.supplierId ?? raw.supplier_id);
  const supplier = toStr(raw.supplier ?? raw.supplierName);
  const parentProductId = toStr(raw.parentProductId ?? raw.parent_product_id);
  const purchaseDate = toStr(raw.purchaseDate ?? raw.purchase_date);

  if (errors.length > 0) return { errors };

  return {
    row: {
      _rowIndex: rowIndex,
      name: name!,
      sku,
      barcode,
      barcodeType,
      additionalBarcodes,
      productNature,
      productType,
      size,
      colour: colour || null,
      material,
      designPattern,
      description,
      mrpMinor,
      offerPercentage,
      subcategoryId,
      subcategory,
      supplierId,
      supplier,
      parentProductId: toStr(raw.parentProductId || raw.matchedItemId) || parentProductId,
      purchaseDate: purchaseDate || null,
      hsn,
      unit,
      categoryId,
      category,
      priceMinor: Math.round(priceRaw!),
      costMinor: costRaw !== null ? Math.round(costRaw) : 0,
      taxRateBp: taxRateBpRaw ?? 0,
      taxInclusive: false,
      openingQtyMilli: openingQtyRaw !== null ? Math.round(openingQtyRaw) : 0,
      reorderMilli: reorderRaw !== null ? Math.round(reorderRaw) : null,
      isRestock,
      isNewVariant,
      status: toStr(raw.status) ?? (isNewVariant ? 'NEW_VARIANT' : (isRestock ? 'RESTOCK' : 'NEW_PRODUCT')),
      matchedItemId,
      // The client sends isRestock:false explicitly when the user chose "Create New Product" for a
      // row that matched an existing product (or for any brand-new row). Undefined = legacy caller.
      userChoseNew: raw.isRestock === false && !matchedItemId,
      updatePrices: isRestock ? Boolean(raw.updatePrices) : false,
      reconciledReplacementQtyMilli: toNum(raw.reconciledReplacementQtyMilli) !== null ? Math.round(toNum(raw.reconciledReplacementQtyMilli)!) : null,
      replacementId: toStr(raw.replacementId) || null,
      imageUrl: imageUrl || null,
    },
  };
}

async function batchInsert(
  q: any,
  table: string,
  columns: string[],
  rows: unknown[][],
  chunkSize = 100,
  onConflictClause = '',
) {
  if (rows.length === 0) return;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const rowPlaceholder = `(${columns.map(() => '?').join(', ')})`;
    const placeholders = chunk.map(() => rowPlaceholder).join(', ');
    const params: unknown[] = [];
    for (const r of chunk) {
      for (const val of r) {
        params.push(val);
      }
    }
    await q.exec(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${placeholders}${onConflictClause ? ` ${onConflictClause}` : ''}`,
      params,
    );
  }
}

export function registerItemsBulk(r: Router) {
  /**
   * POST /api/items/bulk-import
   *
   * Optimized high-throughput bulk import API.
   * Executes in parallel pre-fetch + single atomic batch write transaction.
   */
  r.post('/api/items/bulk-import', requirePerm('items.write'), async (ctx) => {
    try {
      const b = ctx.body ?? {};
    const tenantId = ctx.user!.tenantId;

    if (!Array.isArray(b.rows)) throw bad('rows must be an array', 'VALIDATION', { field: 'rows' });
    if (b.rows.length === 0) throw bad('rows array is empty', 'VALIDATION', { field: 'rows' });
    if (b.rows.length > 500) throw bad('Cannot import more than 500 products at a time', 'VALIDATION', { field: 'rows' });

    // ── Supplier validation / resolution (Optional: ID or free-text Supplier Name) ────────
    let supplierId = toStr(b.supplierId || b.partyId);
    const inputSupplierName = toStr(b.supplierName || b.supplier);
    const supplierInvoiceNumber = (typeof b.supplierInvoiceNumber === 'string' && b.supplierInvoiceNumber.trim())
      ? b.supplierInvoiceNumber.trim().toUpperCase()
      : (typeof b.invoiceNumber === 'string' && b.invoiceNumber.trim())
        ? b.invoiceNumber.trim().toUpperCase()
        : null;
    const gstAmountMinor = typeof b.gstAmountMinor === 'number' && !isNaN(b.gstAmountMinor) && b.gstAmountMinor >= 0
      ? Math.round(b.gstAmountMinor)
      : (typeof b.gstAmountRupees === 'number' && !isNaN(b.gstAmountRupees) && b.gstAmountRupees >= 0
        ? Math.round(b.gstAmountRupees * 100)
        : 0);

    // ── Idempotency check ───────────────────────────────────────────────────
    const importBatchId = b.importBatchId ? String(b.importBatchId).trim() : null;
    const importId = importBatchId || newId('imp');

    // ── Step 1: Validate all rows up-front (pure CPU, zero DB) ──────────────
    const validRows: ValidatedRow[] = [];
    const results: RowResult[] = [];

    for (let i = 0; i < b.rows.length; i++) {
      const raw = b.rows[i];
      if (typeof raw !== 'object' || raw === null) {
        results.push({ rowIndex: i + 1, status: 'skipped', reason: 'Row is not a valid object' });
        continue;
      }
      const validated = validateRow(raw as Record<string, unknown>, i + 1);
      if ('errors' in validated) {
        results.push({ rowIndex: i + 1, status: 'skipped', name: toStr((raw as any).name) ?? undefined, reason: validated.errors.join('; ') });
      } else {
        validRows.push(validated.row);
      }
    }

    const categoryIds = [...new Set(validRows.map((r) => r.categoryId).filter(Boolean))] as string[];
    const categoryNames = [...new Set(validRows.map((r) => r.category).filter(Boolean))] as string[];

    // ── Step 2: Parallel Pre-Flight Queries ─────────────────────────────────
    const scope = await resolveBranchScope(ctx);
    const rawBranch = (typeof b.branchId === 'string' && b.branchId.trim()) ? b.branchId.trim() : scope.branchId;

    const [brRow, supplierRow, existingImport, shopRow, catsByIdRows, catsByNameRows] = await Promise.all([
      (rawBranch && rawBranch.toLowerCase() !== 'all')
        ? ctx.db.one<{ id: string }>(
            'SELECT id FROM branches WHERE tenant_id = ? AND (id = ? OR UPPER(code) = UPPER(?)) AND deleted_at IS NULL LIMIT 1',
            [tenantId, rawBranch, rawBranch],
          )
        : Promise.resolve(null),
      supplierId
        ? ctx.db.one<{ id: string; name: string; type: string; active: boolean; gstin: string | null }>(
            `SELECT id, name, type, active, gstin FROM parties WHERE id = ? AND tenant_id = ? AND type = 'supplier'`,
            [supplierId, tenantId],
          )
        : Promise.resolve(null),
      importBatchId
        ? ctx.db.one<{ id: string; status: string }>(
            `SELECT id, status FROM imports WHERE id = ? AND tenant_id = ? AND status = 'committed'`,
            [importBatchId, tenantId],
          )
        : Promise.resolve(null),
      ctx.db.one<{ locations: unknown }>('SELECT locations FROM tenants WHERE id = ?', [tenantId]),
      categoryIds.length > 0
        ? ctx.db.query<{ id: string; name: string; active: boolean }>(
            `SELECT id, name, active FROM categories WHERE tenant_id = ? AND id IN (${categoryIds.map(() => '?').join(', ')})`,
            [tenantId, ...categoryIds],
          )
        : Promise.resolve([]),
      categoryNames.length > 0
        ? ctx.db.query<{ id: string; name: string; active: boolean }>(
            `SELECT id, name, active FROM categories WHERE tenant_id = ? AND lower(name) IN (${categoryNames.map(() => '?').join(', ')})`,
            [tenantId, ...categoryNames.map((c) => c.toLowerCase())],
          )
        : Promise.resolve([]),
    ]);

    let branchId = brRow?.id || (scope.branchId && scope.branchId.toLowerCase() !== 'all' ? scope.branchId : null);
    if (!branchId || branchId.toLowerCase() === 'all') {
      const fallbackBr = await ctx.db.one<{ id: string }>(
        "SELECT id FROM branches WHERE tenant_id = ? AND deleted_at IS NULL ORDER BY (code = 'MAIN') DESC, created_at ASC LIMIT 1",
        [tenantId],
      );
      branchId = fallbackBr?.id || null;
    }
    branchId = branchId || null;

    let supplier: { id: string; name: string; type: string; active: boolean; gstin: string | null } | null = null;
    if (supplierId) {
      supplier = supplierRow ?? null;
      if (!supplier) {
        throw bad('Selected supplier was not found or is invalid', 'VALIDATION', { field: 'supplierId' });
      }
      if (!supplier.active) {
        throw bad(`Supplier "${supplier.name}" is deactivated. Please select an active supplier.`, 'VALIDATION', { field: 'supplierId' });
      }
    } else if (inputSupplierName) {
      const existingSup = await ctx.db.one<{ id: string; name: string; type: string; active: boolean; gstin: string | null }>(
        `SELECT id, name, type, active, gstin
         FROM parties
         WHERE tenant_id = ? AND type = 'supplier' AND lower(trim(name)) = lower(trim(?))
         LIMIT 1`,
        [tenantId, inputSupplierName],
      );
      if (existingSup) {
        if (!existingSup.active) {
          throw bad(`Supplier "${existingSup.name}" is deactivated. Please select an active supplier.`, 'VALIDATION', { field: 'supplierName' });
        }
        supplier = existingSup;
        supplierId = existingSup.id;
      } else {
        const newSupId = newId('pty');
        await ctx.db.exec(
          `INSERT INTO parties (id, tenant_id, branch_id, type, name, active)
           VALUES (?, ?, ?, 'supplier', ?, true)`,
          [newSupId, tenantId, branchId, inputSupplierName],
        );
        supplier = { id: newSupId, name: inputSupplierName, type: 'supplier', active: true, gstin: null };
        supplierId = newSupId;
      }
    }

    if (existingImport) {
      throw conflict('This import batch has already been processed and committed.', 'CONFLICT', { importBatchId });
    }

    let firstLocation = 'MAIN';
    if (shopRow?.locations) {
      const locs = typeof shopRow.locations === 'string' ? JSON.parse(shopRow.locations) : shopRow.locations;
      if (Array.isArray(locs) && locs.length > 0 && typeof locs[0] === 'string' && locs[0].trim()) {
        firstLocation = locs[0].trim();
      }
    }

    const catById = new Map<string, { id: string; name: string; active: boolean }>();
    const catByName = new Map<string, { id: string; name: string; active: boolean }>();
    for (const c of catsByIdRows) {
      catById.set(c.id, c);
      catByName.set(c.name.toLowerCase(), c);
    }
    for (const c of catsByNameRows) {
      catById.set(c.id, c);
      catByName.set(c.name.toLowerCase(), c);
    }

    const rowsReady: ValidatedRow[] = [];
    for (const row of validRows) {
      if (row.categoryId) {
        const resolved = catById.get(row.categoryId);
        if (resolved && resolved.active) {
          row.categoryId = resolved.id;
          row.category = resolved.name;
        }
      } else if (row.category) {
        const resolved = catByName.get(row.category.toLowerCase());
        if (resolved && resolved.active) {
          row.categoryId = resolved.id;
          row.category = resolved.name;
        } else {
          const catName = row.category.trim();
          const newCatId = newId('cat');
          try {
            await ctx.db.exec(
              'INSERT INTO categories (id, tenant_id, branch_id, name, active) VALUES (?, ?, ?, ?, true)',
              [newCatId, tenantId, branchId, catName],
            );
            const createdCat = { id: newCatId, name: catName, active: true };
            catById.set(newCatId, createdCat);
            catByName.set(catName.toLowerCase(), createdCat);
            row.categoryId = newCatId;
            row.category = catName;
          } catch {
            const existingCat = await ctx.db.one<{ id: string; name: string; active: boolean }>(
              'SELECT id, name, active FROM categories WHERE tenant_id = ? AND lower(name) = lower(?) LIMIT 1',
              [tenantId, catName],
            );
            if (existingCat) {
              row.categoryId = existingCat.id;
              row.category = existingCat.name;
              catById.set(existingCat.id, existingCat);
              catByName.set(catName.toLowerCase(), existingCat);
            }
          }
        }
      }
      rowsReady.push(row);
    }

    // ── Step 3: Intra-batch Barcode & Variant Duplicate Checks ────────────────
    const barcodesInPayload = new Map<string, number>();
    const variantsInPayload = new Map<string, number>();
    const deduplicatedRows: ValidatedRow[] = [];

    for (const row of rowsReady) {
      const normName = row.name.trim().toLowerCase();
      const normSize = (row.size || '').trim().toLowerCase() || 'free size';
      const barcodePart = row.barcode ? row.barcode.trim() : '';
      const pricePart = `${row.priceMinor}:${row.costMinor ?? 0}`;
      const varKey = barcodePart
        ? `${normName}:${normSize}:${barcodePart}`
        : `${normName}:${normSize}:${pricePart}`;

      if (variantsInPayload.has(varKey)) {
        const first = variantsInPayload.get(varKey)!;
        results.push({
          rowIndex: row._rowIndex,
          status: 'skipped',
          name: row.name,
          reason: `Duplicate variant "${row.size || 'Free Size'}" for product "${row.name}" — already present in row ${first}`,
        });
        continue;
      }
      variantsInPayload.set(varKey, row._rowIndex);

      if (row.barcode) {
        const bc = row.barcode.trim();
        if (barcodesInPayload.has(bc)) {
          const first = barcodesInPayload.get(bc)!;
          results.push({
            rowIndex: row._rowIndex,
            status: 'skipped',
            name: row.name,
            reason: `Duplicate barcode "${bc}" — already present in row ${first}`,
          });
          continue;
        }
        barcodesInPayload.set(bc, row._rowIndex);
      }
      deduplicatedRows.push(row);
    }

    if (deduplicatedRows.length === 0) {
      return {
        importId,
        purchaseId: null,
        purchaseNumber: null,
        supplierId,
        supplierName: supplier?.name || null,
        totalRows: b.rows.length,
        created: 0,
        restocked: 0,
        skipped: results.filter((r) => r.status === 'skipped').length,
        barcodesSaved: 0,
        results,
      };
    }

    const newProductRowsCount = deduplicatedRows.filter((r) => !r.isRestock && !r.matchedItemId).length;
    if (newProductRowsCount > 0) {
      await assertTenantCapacity(ctx.masterDb, ctx.db, tenantId, 'product', { increment: newProductRowsCount });
    }

    // ── Step 4: Batch Pre-Fetching for Candidates (Zero N+1 Queries) ──────────
    const normParentNames = [...new Set(deduplicatedRows.map((r) => r.name.trim().toLowerCase()))];
    const matchedItemIds = [...new Set(deduplicatedRows.map((r) => r.matchedItemId).filter(Boolean))] as string[];
    const batchBarcodes = [...new Set(deduplicatedRows.map((r) => r.barcode?.trim()).filter(Boolean))] as string[];

    const candidateBaseSkus = deduplicatedRows.map((r) => {
      if (r.sku && r.sku.trim()) return r.sku.trim().toLowerCase();
      return generateUniqueShortSku(r.name, new Set(), new Set()).toLowerCase();
    });
    const skusToCheck = new Set<string>();
    for (const bSku of candidateBaseSkus) {
      skusToCheck.add(bSku);
      skusToCheck.add(`${bSku}-2`);
      skusToCheck.add(`${bSku}-3`);
      skusToCheck.add(`${bSku}-4`);
    }
    const skusToCheckList = [...skusToCheck];

    const [
      existingSkusResult,
      maxBcItemResult,
      maxBcVariantResult,
      maxBcProductResult,
      existingProductBarcodesResult,
      existingItemsBarcodesResult,
      parentItemsResult,
      variantsByBcResult,
      tempSalesResult,
      maxPurNumResult,
      supplierReplacementsResult,
    ] = await Promise.all([
      skusToCheckList.length > 0
        ? ctx.db.query<{ sku: string }>(
            `SELECT lower(sku) as sku FROM items WHERE tenant_id = ? AND lower(sku) IN (${skusToCheckList.map(() => '?').join(', ')})`,
            [tenantId, ...skusToCheckList],
          )
        : Promise.resolve([]),
      ctx.db.one<any>(
        `SELECT max(barcode) as max_bc FROM items WHERE tenant_id = ? AND barcode LIKE '20%' AND length(barcode) = 13`,
        [tenantId],
      ),
      ctx.db.one<any>(
        `SELECT max(barcode) as max_bc FROM variants WHERE tenant_id = ? AND barcode LIKE '20%' AND length(barcode) = 13`,
        [tenantId],
      ),
      ctx.db.one<any>(
        `SELECT max(barcode) as max_bc FROM product_barcodes WHERE tenant_id = ? AND barcode LIKE '20%' AND length(barcode) = 13`,
        [tenantId],
      ),
      batchBarcodes.length > 0
        ? ctx.db.query<{ id: string; product_id: string; barcode: string; barcode_type: string }>(
            `SELECT id, product_id, barcode, barcode_type FROM product_barcodes WHERE tenant_id = ? AND barcode IN (${batchBarcodes.map(() => '?').join(', ')})`,
            [tenantId, ...batchBarcodes],
          )
        : Promise.resolve([]),
      batchBarcodes.length > 0
        ? ctx.db.query<{ barcode: string }>(
            `SELECT barcode FROM items WHERE tenant_id = ? AND barcode IN (${batchBarcodes.map(() => '?').join(', ')})`,
            [tenantId, ...batchBarcodes],
          )
        : Promise.resolve([]),
      ctx.db.query<{
        id: string;
        name: string;
        sku: string | null;
        barcode: string | null;
        barcode_type: string | null;
        category: string | null;
        unit: string | null;
        hsn: string | null;
        price_minor: number;
        cost_minor: number;
      }>(
        `SELECT id, name, sku, barcode, barcode_type, category, unit, hsn, price_minor, cost_minor
         FROM items
         WHERE tenant_id = ? AND (
           lower(trim(name)) IN (${normParentNames.map(() => '?').join(', ')})
           ${matchedItemIds.length > 0 ? `OR id IN (${matchedItemIds.map(() => '?').join(', ')})` : ''}
         )`,
        matchedItemIds.length > 0
          ? [tenantId, ...normParentNames, ...matchedItemIds]
          : [tenantId, ...normParentNames],
      ),
      batchBarcodes.length > 0
        ? ctx.db.query<{ product_id: string; barcode: string }>(
            `SELECT product_id, barcode FROM variants WHERE tenant_id = ? AND barcode IN (${batchBarcodes.map(() => '?').join(', ')})`,
            [tenantId, ...batchBarcodes],
          )
        : Promise.resolve([]),
      supplierInvoiceNumber
        ? ctx.db.query<any>(
            `SELECT * FROM temporary_product_sales
             WHERE tenant_id = ?
               AND upper(trim(supplier_invoice_number)) = ?
               AND reconciliation_status != 'reconciled'
             ORDER BY created_at ASC`,
            [tenantId, supplierInvoiceNumber],
          )
        : Promise.resolve([]),
      ctx.db.one<{ maxNo?: string | number }>(
        `SELECT COALESCE(MAX(NULLIF(regexp_replace(purchase_number, '^PO-IMP-', ''), '')::bigint), 0) AS max_no
         FROM purchases WHERE tenant_id = ? AND purchase_number LIKE 'PO-IMP-%'`,
        [tenantId],
      ),
      supplierInvoiceNumber
        ? ctx.db.query<any>(
            `SELECT srep.*, i.name AS item_name
             FROM supplier_replacements srep
             LEFT JOIN items i ON i.id = srep.replacement_item_id AND i.tenant_id = srep.tenant_id
             WHERE srep.tenant_id = ?
               AND upper(trim(srep.supplier_invoice_no)) = upper(trim(?))
               AND (srep.total_saleable_qty_milli - COALESCE(srep.reconciled_qty_milli, 0)) > 0
             ORDER BY srep.created_at ASC`,
            [tenantId, supplierInvoiceNumber],
          )
        : Promise.resolve([]),
    ]);

    const pendingReplacements = [...(supplierReplacementsResult || [])];
    const replacementsToUpdate: { sql: string; params: unknown[] }[] = [];

    const knownParentMapById = new Map<string, any>();
    const knownParentMapByName = new Map<string, any>();
    for (const p of parentItemsResult) {
      knownParentMapById.set(p.id, p);
      knownParentMapByName.set(p.name.trim().toLowerCase(), p);
    }

    const missingParentIdsFromBc = variantsByBcResult
      .map((v: any) => v.productId ?? v.product_id)
      .filter((pid: string) => pid && !knownParentMapById.has(pid));

    if (missingParentIdsFromBc.length > 0) {
      const extraParents = await ctx.db.query<any>(
        `SELECT id, name, sku, barcode, barcode_type, category, unit, hsn, price_minor, cost_minor FROM items WHERE tenant_id = ? AND id IN (${missingParentIdsFromBc.map(() => '?').join(', ')})`,
        [tenantId, ...missingParentIdsFromBc],
      );
      for (const p of extraParents) {
        knownParentMapById.set(p.id, p);
        knownParentMapByName.set(p.name.trim().toLowerCase(), p);
      }
    }

    const allKnownParentIds = [...knownParentMapById.keys()];
    const existingVariantsUnderParents = allKnownParentIds.length > 0
      ? await ctx.db.query<any>(
          `SELECT id, product_id, size, sku, barcode, stock_milli, cost_minor, price_minor, mrp_minor
           FROM variants
           WHERE tenant_id = ? AND product_id IN (${allKnownParentIds.map(() => '?').join(', ')})`,
          [tenantId, ...allKnownParentIds],
        )
      : [];

    const variantsByParentAndSize = new Map<string, any[]>();
    const variantsByParentAndBarcode = new Map<string, any>();
    for (const v of existingVariantsUnderParents) {
      const pId = v.productId ?? v.product_id;
      const normSize = (v.size || 'free size').trim().toLowerCase();
      const sizeKey = `${pId}:${normSize}`;
      const list = variantsByParentAndSize.get(sizeKey) || [];
      list.push(v);
      variantsByParentAndSize.set(sizeKey, list);
      if (v.barcode) {
        variantsByParentAndBarcode.set(`${pId}:${v.barcode.trim()}`, v);
      }
    }

    const existingPbMap = new Map<string, any>();
    for (const pb of existingProductBarcodesResult) {
      existingPbMap.set(pb.barcode, pb);
    }

    const variantByBcMap = new Map<string, any>();
    for (const v of variantsByBcResult as any[]) {
      variantByBcMap.set(v.barcode, { productId: v.productId ?? v.product_id, barcode: v.barcode });
    }

    let maxSeq = 0;
    const checkBc = (bc?: string | null) => {
      if (bc && bc.startsWith('20') && bc.length === 13) {
        const numPart = parseInt(bc.slice(2, 12), 10);
        if (Number.isFinite(numPart) && numPart > maxSeq) {
          maxSeq = numPart;
        }
      }
    };
    checkBc(maxBcItemResult?.maxBc ?? maxBcItemResult?.max_bc);
    checkBc(maxBcVariantResult?.maxBc ?? maxBcVariantResult?.max_bc);
    checkBc(maxBcProductResult?.maxBc ?? maxBcProductResult?.max_bc);

    const allBranchBarcodes = new Set<string>();
    for (const pb of existingProductBarcodesResult) allBranchBarcodes.add(pb.barcode);
    for (const ib of existingItemsBarcodesResult) if (ib.barcode) allBranchBarcodes.add(ib.barcode);
    for (const v of variantsByBcResult) allBranchBarcodes.add(v.barcode);
    for (const v of existingVariantsUnderParents) {
      if (v.barcode) allBranchBarcodes.add(v.barcode);
    }
    const seenImportBarcodes = new Set<string>();

    const allBranchSkus = new Set(existingSkusResult.map((r) => r.sku));
    const seenImportSkus = new Set<string>();

    // ── Step 5: In-Memory Processing & Batch Assembly ─────────────────────────
    const todayStr = new Date().toISOString().slice(0, 10);
    let purchaseId: string | null = newId('pur');
    let nextSeq = Number(maxPurNumResult?.maxNo ?? 0) + 1;
    let purchaseNumber: string | null = `PO-IMP-${String(nextSeq).padStart(4, '0')}`;
    while (await ctx.db.one('SELECT id FROM purchases WHERE tenant_id = ? AND purchase_number = ? LIMIT 1', [tenantId, purchaseNumber])) {
      nextSeq++;
      purchaseNumber = `PO-IMP-${String(nextSeq).padStart(4, '0')}`;
    }

    const pendingTempSales = [...(tempSalesResult || [])];
    const resolvedRestockParents = new Map<string, { id: string; name: string; sku: string; isNew: boolean }>();
    const resolvedNewParents = new Map<string, { id: string; name: string; sku: string; isNew: boolean }>();
    const affectedParentIds = new Set<string>();

    const newParentsToInsert: unknown[][] = [];
    const existingParentsToUpdate = new Map<string, { sql: string; params: unknown[] }>();

    const newVariantsToInsert: unknown[][] = [];
    const restockVariantUpdates: { sql: string; params: unknown[] }[] = [];

    const productBarcodesToInsert: unknown[][] = [];
    const productBarcodesToUpdate: { sql: string; params: unknown[] }[] = [];
    const seenPbBarcodes = new Set<string>();

    interface PurchaseLineData {
      id: string;
      parentId: string;
      variantId: string;
      name: string;
      hsn: string | null;
      unit: string;
      qtyMilli: number;
      costMinor: number;
      taxRateBp: number;
      taxableMinor: number;
      taxMinor: number;
      cgstMinor: number;
      sgstMinor: number;
      totalMinor: number;
    }
    const purchaseLinesData: PurchaseLineData[] = [];
    const stockMovesToInsert: unknown[][] = [];

    const tempSalesToUpdate: { sql: string; params: unknown[] }[] = [];
    const invoiceLinesToUpdate: { sql: string; params: unknown[] }[] = [];

    let created = 0;
    let restocked = 0;
    let barcodesSaved = 0;
    let purchaseSubtotal = 0;
    let purchaseTaxable = 0;
    let purchaseTax = 0;
    let purchaseCgst = 0;
    let purchaseSgst = 0;
    let purchaseTotal = 0;

    for (const row of deduplicatedRows) {
      const normParentName = row.name.trim().toLowerCase();
      const normSize = (row.size || '').trim() || 'Free Size';
      const isRestock = Boolean(row.isRestock);

      // 1. Resolve or Create Parent Product in `items`
      let parentInfo: { id: string; name: string; sku: string; isNew: boolean } | null = null;
      if (row.matchedItemId) {
        parentInfo = resolvedRestockParents.get(row.matchedItemId) || null;
        if (!parentInfo) {
          const existingParent = knownParentMapById.get(row.matchedItemId);
          if (existingParent) {
            parentInfo = { id: existingParent.id, name: existingParent.name, sku: existingParent.sku || '', isNew: false };
            resolvedRestockParents.set(row.matchedItemId, parentInfo);
            resolvedRestockParents.set(normParentName, parentInfo);
          }
        }
      } else if (isRestock) {
        parentInfo = resolvedRestockParents.get(normParentName) || null;
        if (!parentInfo) {
          let existingParent = knownParentMapByName.get(normParentName);
          if (!existingParent && row.barcode) {
            const bcMatch = variantByBcMap.get(row.barcode.trim());
            if (bcMatch) {
              existingParent = knownParentMapById.get(bcMatch.productId ?? bcMatch.product_id);
            }
          }
          if (existingParent) {
            parentInfo = { id: existingParent.id, name: existingParent.name, sku: existingParent.sku || '', isNew: false };
            resolvedRestockParents.set(normParentName, parentInfo);
          }
        }
      } else {
        // Explicitly creating a new product
        parentInfo = resolvedNewParents.get(normParentName) || null;
      }

      if (parentInfo && !parentInfo.isNew) {
        const parentId = parentInfo.id;
        const prevUpdate = existingParentsToUpdate.get(parentId);
        const updatePrices = !row.isNewVariant && isRestock && (Boolean(row.updatePrices) || Boolean(prevUpdate?.params?.[0]));
        existingParentsToUpdate.set(parentId, {
          sql: `UPDATE items
                SET item_type = 'variant',
                    price_minor = CASE WHEN (?::boolean) THEN ? ELSE price_minor END,
                    cost_minor = CASE WHEN (?::boolean) THEN ? ELSE cost_minor END,
                    tax_rate_bp = CASE WHEN (?::boolean) THEN ? ELSE tax_rate_bp END,
                    barcode = COALESCE(barcode, ?),
                    barcode_type = COALESCE(barcode_type, ?),
                    category = COALESCE(category, ?),
                    category_id = COALESCE(?, category_id),
                    subcategory_id = COALESCE(?, subcategory_id),
                    product_type = COALESCE(NULLIF(?, ''), product_type),
                    material = COALESCE(NULLIF(?, ''), material),
                    design_pattern = COALESCE(NULLIF(?, ''), design_pattern),
                    description = COALESCE(NULLIF(?, ''), description),
                    image_url = COALESCE(NULLIF(?, ''), image_url),
                    preferred_supplier_id = COALESCE(preferred_supplier_id, ?),
                    unit = COALESCE(unit, ?),
                    hsn = COALESCE(hsn, ?),
                    active = true,
                    updated_at = now()
                WHERE id = ? AND tenant_id = ?`,
          params: [
            updatePrices,
            row.priceMinor,
            updatePrices,
            row.costMinor ?? 0,
            updatePrices,
            row.taxRateBp ?? 0,
            row.barcode ? row.barcode.trim() : null,
            row.barcodeType || null,
            row.category || null,
            row.categoryId || null,
            row.subcategoryId || null,
            row.productType || null,
            row.material || null,
            row.designPattern || null,
            row.description || null,
            row.imageUrl || null,
            supplierId || null,
            row.unit || null,
            row.hsn || null,
            parentId,
            tenantId,
          ],
        });
      } else if (!parentInfo) {
        const parentId = newId('item');
        let parentSku = (row.sku && row.sku.trim()) ? row.sku.trim() : generateUniqueShortSku(row.name, allBranchSkus, seenImportSkus);
        if (allBranchSkus.has(parentSku.toLowerCase()) || seenImportSkus.has(parentSku.toLowerCase())) {
          parentSku = generateUniqueShortSku(row.name, allBranchSkus, seenImportSkus);
        }
        allBranchSkus.add(parentSku.toLowerCase());
        seenImportSkus.add(parentSku.toLowerCase());

        let initialBarcode = row.barcode ? row.barcode.trim() : null;
        if (initialBarcode && (allBranchBarcodes.has(initialBarcode) || seenImportBarcodes.has(initialBarcode))) {
          initialBarcode = null;
        }
        const initialBarcodeType = row.barcodeType || (initialBarcode?.startsWith('20') && initialBarcode.length === 13 ? 'INTERNAL' : (initialBarcode ? 'MANUFACTURER' : null));

        newParentsToInsert.push([
          parentId,
          tenantId,
          branchId,
          row.name.trim(),
          parentSku,
          initialBarcode,
          initialBarcodeType,
          row.category || null,
          row.categoryId || null,
          row.subcategoryId || null,
          row.productType || 'Retail',
          row.material || null,
          row.designPattern || null,
          row.description || null,
          'variant',
          row.priceMinor,
          row.costMinor ?? 0,
          row.mrpMinor ?? row.priceMinor,
          row.offerPercentage ?? 0,
          row.taxRateBp ?? 0,
          false,
          true,
          row.reorderMilli ?? 0,
          supplierId || null,
          row.unit || 'pcs',
          row.hsn || null,
          true,
          row.imageUrl || null,
          row.purchaseDate || todayStr,
          todayStr,
        ]);
        parentInfo = { id: parentId, name: row.name.trim(), sku: parentSku, isNew: true };
        resolvedNewParents.set(normParentName, parentInfo);
        knownParentMapById.set(parentId, parentInfo);
      }

      const parentId = parentInfo.id;
      affectedParentIds.add(parentId);

      // 2. Check if Variant exists under this Parent Product
      let existingVariant: any = null;
      if (isRestock && !row.isNewVariant) {
        if (row.barcode && row.barcode.trim()) {
          existingVariant = variantsByParentAndBarcode.get(`${parentId}:${row.barcode.trim()}`) || null;
        }
        if (!existingVariant) {
          const variantsOfSize = variantsByParentAndSize.get(`${parentId}:${normSize.toLowerCase()}`) || [];
          for (const cand of variantsOfSize) {
            const candBarcode = cand.barcode ? cand.barcode.trim() : '';
            const incomingBarcode = row.barcode ? row.barcode.trim() : '';
            // If both have barcodes and they don't match, do not match as same variant
            if (candBarcode && incomingBarcode && candBarcode !== incomingBarcode) {
              continue;
            }
            const candCost = Number(cand.costMinor ?? cand.cost_minor ?? 0);
            const candPrice = Number(cand.priceMinor ?? cand.price_minor ?? 0);
            const priceMatches = (row.costMinor === null || row.costMinor === undefined || candCost === row.costMinor) &&
                                 (row.priceMinor === null || row.priceMinor === undefined || candPrice === row.priceMinor);

            if (priceMatches || row.updatePrices) {
              existingVariant = cand;
              break;
            }
          }
        }
      }

      const qtyMilli = row.openingQtyMilli ?? 0;
      const costMinor = row.costMinor ?? 0;
      const taxRateBp = row.taxRateBp ?? 0;

      // Check temporary sales reconciliation
      let tempSaleToReconcile: any = null;
      if (pendingTempSales.length > 0) {
        const matchIdx = pendingTempSales.findIndex((ts: any) => {
          const tsNorm = (ts.normalizedName || ts.normalized_name || ts.productName || ts.product_name || '')
            .trim().toLowerCase().replace(/[^a-z0-9]/g, '');
          const rowNorm = normParentName.replace(/[^a-z0-9]/g, '');
          return tsNorm === rowNorm;
        });
        if (matchIdx !== -1) {
          tempSaleToReconcile = pendingTempSales[matchIdx];
          pendingTempSales.splice(matchIdx, 1);
        }
      }

      let effectiveStockMilli = qtyMilli;
      if (tempSaleToReconcile) {
        const prevSoldQty = Number(tempSaleToReconcile.remainingQuantity ?? tempSaleToReconcile.remaining_quantity ?? 0);
        const importedQty = qtyMilli / 1000;
        const netQty = Math.max(0, importedQty - prevSoldQty);
        effectiveStockMilli = Math.round(netQty * 1000);
      }

      // Check supplier replacement reconciliation for this invoice
      let replacementToReconcile: any = null;
      let replacementReconciledMilli = 0;

      if (row.reconciledReplacementQtyMilli !== undefined && row.reconciledReplacementQtyMilli !== null && row.reconciledReplacementQtyMilli > 0) {
        replacementReconciledMilli = row.reconciledReplacementQtyMilli;
        if (row.replacementId) {
          replacementsToUpdate.push({
            sql: `UPDATE supplier_replacements
                  SET reconciled_qty_milli = COALESCE(reconciled_qty_milli, 0) + ?,
                      import_batch_id = COALESCE(?, import_batch_id),
                      reconciled_at = now(),
                      updated_at = now()
                  WHERE id = ? AND tenant_id = ?`,
            params: [replacementReconciledMilli, importId, row.replacementId, tenantId],
          });
        }
      } else if (pendingReplacements.length > 0) {
        const repIdx = pendingReplacements.findIndex((rep: any) => {
          const repNorm = (rep.itemName || rep.item_name || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
          const rowNorm = normParentName.replace(/[^a-z0-9]/g, '');
          const idMatches = Boolean(parentId && rep.replacement_item_id && rep.replacement_item_id === parentId);
          const nameMatches = Boolean(repNorm && rowNorm && (repNorm === rowNorm || rowNorm.includes(repNorm) || repNorm.includes(rowNorm)));
          if (!idMatches && !nameMatches) return false;

          const repSize = (rep.size || '').trim().toLowerCase();
          const rowSize = normSize.trim().toLowerCase();
          if (repSize && rowSize && repSize !== rowSize && repSize !== 'free size' && rowSize !== 'free size') {
            return false;
          }
          return true;
        });

        if (repIdx !== -1) {
          replacementToReconcile = pendingReplacements[repIdx];
          const remainingReconcilableMilli = Number(
            replacementToReconcile.remaining_reconcilable_qty_milli ??
            (Number(replacementToReconcile.total_saleable_qty_milli || 0) - Number(replacementToReconcile.reconciled_qty_milli || 0))
          );
          replacementReconciledMilli = Math.min(effectiveStockMilli, Math.max(0, remainingReconcilableMilli));
          effectiveStockMilli = Math.max(0, effectiveStockMilli - replacementReconciledMilli);

          const newRemaining = remainingReconcilableMilli - replacementReconciledMilli;
          replacementToReconcile.reconciled_qty_milli = Number(replacementToReconcile.reconciled_qty_milli || 0) + replacementReconciledMilli;
          replacementToReconcile.remaining_reconcilable_qty_milli = newRemaining;
          if (newRemaining <= 0) {
            pendingReplacements.splice(repIdx, 1);
          }

          if (replacementReconciledMilli > 0) {
            replacementsToUpdate.push({
              sql: `UPDATE supplier_replacements
                    SET reconciled_qty_milli = COALESCE(reconciled_qty_milli, 0) + ?,
                        import_batch_id = COALESCE(?, import_batch_id),
                        reconciled_at = now(),
                        updated_at = now()
                    WHERE id = ? AND tenant_id = ?`,
              params: [replacementReconciledMilli, importId, replacementToReconcile.id, tenantId],
            });
          }
        }
      }

      if (isRestock && existingVariant) {
        // ── Case A: Restock existing variant ──────────────────────────────────
        const variantId = existingVariant.id;
        const finalVariantBarcode = existingVariant.barcode || (row.barcode ? row.barcode.trim() : null);

        if (row.updatePrices) {
          restockVariantUpdates.push({
            sql: `UPDATE variants
                  SET cost_minor = ?, price_minor = ?, mrp_minor = COALESCE(?, mrp_minor),
                      offer_percentage = COALESCE(?, offer_percentage),
                      purchase_date = COALESCE(?, (CASE WHEN (?::bigint) > 0 THEN now()::text ELSE purchase_date END)),
                      stock_milli = stock_milli + ?,
                      barcode = COALESCE(barcode, ?),
                      active = true,
                      updated_at = now()
                  WHERE id = ? AND tenant_id = ?`,
            params: [
              costMinor,
              row.priceMinor,
              row.mrpMinor ?? null,
              row.offerPercentage ?? null,
              row.purchaseDate || null,
              effectiveStockMilli,
              effectiveStockMilli,
              finalVariantBarcode,
              variantId,
              tenantId,
            ],
          });
        } else {
          restockVariantUpdates.push({
            sql: `UPDATE variants
                  SET purchase_date = COALESCE(?, (CASE WHEN (?::bigint) > 0 THEN now()::text ELSE purchase_date END)),
                      stock_milli = stock_milli + ?,
                      barcode = COALESCE(barcode, ?),
                      active = true,
                      updated_at = now()
                  WHERE id = ? AND tenant_id = ?`,
            params: [
              row.purchaseDate || null,
              effectiveStockMilli,
              effectiveStockMilli,
              finalVariantBarcode,
              variantId,
              tenantId,
            ],
          });
        }

        let lineId: string | null = null;
        if (qtyMilli > 0 && purchaseId) {
          lineId = newId('prl');
          const lineSubtotal = Math.round((costMinor * qtyMilli) / 1000);
          let lineTaxable = lineSubtotal;
          let lineTax = 0;
          if (taxRateBp > 0) {
            lineTaxable = lineSubtotal;
            lineTax = Math.round((lineTaxable * taxRateBp) / 10000);
          }
          const lineTotal = lineTaxable + lineTax;
          const lineCgst = Math.round(lineTax / 2);
          const lineSgst = lineTax - lineCgst;

          purchaseLinesData.push({
            id: lineId,
            parentId,
            variantId,
            name: `${row.name} (${normSize})`,
            hsn: row.hsn || null,
            unit: row.unit || 'pcs',
            qtyMilli,
            costMinor,
            taxRateBp,
            taxableMinor: lineTaxable,
            taxMinor: lineTax,
            cgstMinor: lineCgst,
            sgstMinor: lineSgst,
            totalMinor: lineTotal,
          });

          purchaseSubtotal += lineSubtotal;
          purchaseTaxable += lineTaxable;
          purchaseTax += lineTax;
          purchaseCgst += lineCgst;
          purchaseSgst += lineSgst;
          purchaseTotal += lineTotal;
        }

        if (effectiveStockMilli > 0) {
          stockMovesToInsert.push([
            newId('sm'),
            tenantId,
            branchId,
            parentId,
            variantId,
            firstLocation,
            effectiveStockMilli,
            'purchase',
            'purchase',
            purchaseId || importId,
            lineId,
            costMinor,
            'Bulk import restock shipment',
            supplier ? `Supplier: ${supplier.name}` : 'Direct Stock Import',
            ctx.user!.id,
          ]);
        }

        if (tempSaleToReconcile) {
          const prevSoldQty = Number(tempSaleToReconcile.remainingQuantity ?? tempSaleToReconcile.remaining_quantity ?? 0);
          const importedQty = qtyMilli / 1000;
          const reconciledQty = Math.min(importedQty, prevSoldQty);
          const remainingUnreconciled = Math.max(0, prevSoldQty - importedQty);
          const newStatus = remainingUnreconciled <= 0 ? 'reconciled' : 'partially_reconciled';

          tempSalesToUpdate.push({
            sql: `UPDATE temporary_product_sales
                  SET reconciled_quantity = reconciled_quantity + ?,
                      remaining_quantity = ?,
                      reconciliation_status = ?,
                      matched_item_id = ?,
                      matched_variant_id = ?,
                      reconciled_purchase_id = COALESCE(?, reconciled_purchase_id),
                      reconciled_at = now(),
                      updated_at = now()
                  WHERE id = ? AND tenant_id = ?`,
            params: [reconciledQty, remainingUnreconciled, newStatus, parentId, variantId, purchaseId, tempSaleToReconcile.id, tenantId],
          });

          if (tempSaleToReconcile.invoiceLineId || tempSaleToReconcile.invoice_line_id) {
            invoiceLinesToUpdate.push({
              sql: `UPDATE invoice_lines
                    SET item_id = COALESCE(item_id, ?),
                        variant_id = COALESCE(variant_id, ?)
                    WHERE id = ? AND tenant_id = ?`,
              params: [parentId, variantId, tempSaleToReconcile.invoiceLineId ?? tempSaleToReconcile.invoice_line_id, tenantId],
            });
          }
        }

        results.push({ rowIndex: row._rowIndex, status: 'restocked', name: row.size ? `${row.name} (${normSize})` : row.name, itemId: parentId });
        restocked++;
      } else {
        // ── Case B: Create new variant under Parent Product ───────────────────
        const variantId = newId('var');
        const cleanBase = (parentInfo.sku || row.name.replace(/[^A-Za-z0-9]/g, '').slice(0, 5)).toUpperCase();
        const cleanSize = normSize.toUpperCase().replace(/[^A-Za-z0-9]/g, '').slice(0, 4) || 'FS';
        let variantSku = (row.sku && row.sku.trim()) ? row.sku.trim() : `${cleanBase}-${cleanSize}`;
        if (allBranchSkus.has(variantSku.toLowerCase()) || seenImportSkus.has(variantSku.toLowerCase())) {
          variantSku = `${cleanBase}-${cleanSize}-${Math.floor(100 + Math.random() * 900)}`;
        }
        allBranchSkus.add(variantSku.toLowerCase());
        seenImportSkus.add(variantSku.toLowerCase());

        let finalBarcode = row.barcode ? row.barcode.trim() : '';
        let barcodeType: 'INTERNAL' | 'MANUFACTURER' = 'INTERNAL';
        if (!isRestock && (!finalBarcode || allBranchBarcodes.has(finalBarcode) || seenImportBarcodes.has(finalBarcode))) {
          finalBarcode = generateUniqueInternalBarcode(allBranchBarcodes, seenImportBarcodes, maxSeq + 1);
          barcodeType = 'INTERNAL';
        } else if (finalBarcode) {
          barcodeType = row.barcodeType || (finalBarcode.startsWith('20') && finalBarcode.length === 13 ? 'INTERNAL' : 'MANUFACTURER');
        } else {
          finalBarcode = generateUniqueInternalBarcode(allBranchBarcodes, seenImportBarcodes, maxSeq + 1);
          barcodeType = 'INTERNAL';
        }
        if (finalBarcode) {
          checkBc(finalBarcode);
          allBranchBarcodes.add(finalBarcode);
          seenImportBarcodes.add(finalBarcode);
        }

        newVariantsToInsert.push([
          variantId,
          tenantId,
          parentId,
          normSize,
          null, // colour
          row.designPattern || null,
          variantSku,
          finalBarcode,
          row.priceMinor,
          costMinor,
          row.mrpMinor ?? row.priceMinor,
          row.offerPercentage ?? 0,
          effectiveStockMilli,
          row.reorderMilli ?? 0,
          row.purchaseDate || todayStr,
          row.unit || 'pcs',
          true, // active
        ]);

        if (finalBarcode && !seenPbBarcodes.has(finalBarcode)) {
          seenPbBarcodes.add(finalBarcode);
          const existingPb = existingPbMap.get(finalBarcode);
          if (existingPb) {
            productBarcodesToUpdate.push({
              sql: 'UPDATE product_barcodes SET product_id = ?, barcode_type = ? WHERE id = ?',
              params: [parentId, barcodeType, existingPb.id],
            });
          } else {
            productBarcodesToInsert.push([
              newId('bc'),
              tenantId,
              branchId,
              parentId,
              finalBarcode,
              barcodeType,
            ]);
          }
          barcodesSaved++;
        }

        if (Array.isArray(row.additionalBarcodes)) {
          for (const ab of row.additionalBarcodes) {
            if (ab.barcode && !seenPbBarcodes.has(ab.barcode)) {
              seenPbBarcodes.add(ab.barcode);
              productBarcodesToInsert.push([
                newId('bc'),
                tenantId,
                branchId,
                parentId,
                ab.barcode,
                ab.barcodeType || 'MANUFACTURER',
              ]);
              barcodesSaved++;
            }
          }
        }

        let lineId: string | null = null;
        if (qtyMilli > 0 && purchaseId) {
          lineId = newId('prl');
          const lineSubtotal = Math.round((costMinor * qtyMilli) / 1000);
          let lineTaxable = lineSubtotal;
          let lineTax = 0;
          if (taxRateBp > 0) {
            lineTaxable = lineSubtotal;
            lineTax = Math.round((lineTaxable * taxRateBp) / 10000);
          }
          const lineTotal = lineTaxable + lineTax;
          const lineCgst = Math.round(lineTax / 2);
          const lineSgst = lineTax - lineCgst;

          purchaseLinesData.push({
            id: lineId,
            parentId,
            variantId,
            name: `${row.name} (${normSize})`,
            hsn: row.hsn || null,
            unit: row.unit || 'pcs',
            qtyMilli,
            costMinor,
            taxRateBp,
            taxableMinor: lineTaxable,
            taxMinor: lineTax,
            cgstMinor: lineCgst,
            sgstMinor: lineSgst,
            totalMinor: lineTotal,
          });

          purchaseSubtotal += lineSubtotal;
          purchaseTaxable += lineTaxable;
          purchaseTax += lineTax;
          purchaseCgst += lineCgst;
          purchaseSgst += lineSgst;
          purchaseTotal += lineTotal;
        }

        if (effectiveStockMilli > 0) {
          stockMovesToInsert.push([
            newId('sm'),
            tenantId,
            branchId,
            parentId,
            variantId,
            firstLocation,
            effectiveStockMilli,
            isRestock ? 'purchase' : 'opening',
            'purchase',
            purchaseId || importId,
            lineId,
            costMinor,
            isRestock ? 'Bulk import restock shipment' : 'Bulk import opening stock',
            supplier ? `Supplier: ${supplier.name}` : 'Direct Stock Import',
            ctx.user!.id,
          ]);
        }

        if (tempSaleToReconcile) {
          const prevSoldQty = Number(tempSaleToReconcile.remainingQuantity ?? tempSaleToReconcile.remaining_quantity ?? 0);
          const importedQty = qtyMilli / 1000;
          const reconciledQty = Math.min(importedQty, prevSoldQty);
          const remainingUnreconciled = Math.max(0, prevSoldQty - importedQty);
          const newStatus = remainingUnreconciled <= 0 ? 'reconciled' : 'partially_reconciled';

          tempSalesToUpdate.push({
            sql: `UPDATE temporary_product_sales
                  SET reconciled_quantity = reconciled_quantity + ?,
                      remaining_quantity = ?,
                      reconciliation_status = ?,
                      matched_item_id = ?,
                      matched_variant_id = ?,
                      reconciled_purchase_id = COALESCE(?, reconciled_purchase_id),
                      reconciled_at = now(),
                      updated_at = now()
                  WHERE id = ? AND tenant_id = ?`,
            params: [reconciledQty, remainingUnreconciled, newStatus, parentId, variantId, purchaseId, tempSaleToReconcile.id, tenantId],
          });

          if (tempSaleToReconcile.invoiceLineId || tempSaleToReconcile.invoice_line_id) {
            invoiceLinesToUpdate.push({
              sql: `UPDATE invoice_lines
                    SET item_id = COALESCE(item_id, ?),
                        variant_id = COALESCE(variant_id, ?)
                    WHERE id = ? AND tenant_id = ?`,
              params: [parentId, variantId, tempSaleToReconcile.invoiceLineId ?? tempSaleToReconcile.invoice_line_id, tenantId],
            });
          }
        }

        if (isRestock) {
          results.push({ rowIndex: row._rowIndex, status: 'restocked', name: row.size ? `${row.name} (${normSize})` : row.name, itemId: parentId });
          restocked++;
        } else {
          results.push({ rowIndex: row._rowIndex, status: 'created', name: row.size ? `${row.name} (${normSize})` : row.name, itemId: parentId });
          created++;
        }
      }
    }

    // Pre-apportion purchase invoice GST tax if entered at header level
    const finalTaxMinor = gstAmountMinor > 0 ? gstAmountMinor : purchaseTax;
    if (gstAmountMinor > 0 && purchaseTax === 0 && purchaseTaxable > 0 && purchaseLinesData.length > 0) {
      let allocatedTax = 0;
      for (let idx = 0; idx < purchaseLinesData.length; idx++) {
        const pl = purchaseLinesData[idx];
        const isLast = idx === purchaseLinesData.length - 1;
        const plTax = isLast
          ? finalTaxMinor - allocatedTax
          : Math.round((pl.taxableMinor / purchaseTaxable) * finalTaxMinor);
        allocatedTax += plTax;
        const plCgst = Math.round(plTax / 2);
        const plSgst = plTax - plCgst;
        const plTotal = pl.taxableMinor + plTax;
        const effectiveBp = pl.taxableMinor > 0 ? Math.round((plTax / pl.taxableMinor) * 10000) : 0;

        pl.taxRateBp = effectiveBp;
        pl.taxMinor = plTax;
        pl.cgstMinor = plCgst;
        pl.sgstMinor = plSgst;
        pl.totalMinor = plTotal;
      }
    }

    const purchaseLineRows: unknown[][] = purchaseLinesData.map((pl) => [
      pl.id,
      tenantId,
      branchId,
      purchaseId,
      pl.parentId,
      pl.variantId,
      pl.name,
      pl.hsn,
      pl.unit,
      pl.qtyMilli,
      pl.qtyMilli,
      pl.qtyMilli,
      pl.costMinor,
      0,
      pl.taxRateBp,
      pl.taxableMinor,
      pl.taxMinor,
      pl.cgstMinor,
      pl.sgstMinor,
      0,
      pl.totalMinor,
    ]);

    // ── Step 6: Atomic Batch Write Execution ──────────────────────────────────
    const itemColumns = [
      'id', 'tenant_id', 'branch_id', 'name', 'sku', 'barcode', 'barcode_type',
      'category', 'category_id', 'subcategory_id', 'product_type', 'material',
      'design_pattern', 'description', 'item_type', 'price_minor', 'cost_minor',
      'mrp_minor', 'offer_percentage', 'tax_rate_bp', 'tax_inclusive', 'track_stock',
      'reorder_milli', 'preferred_supplier_id', 'unit', 'hsn', 'active',
      'image_url', 'purchase_date', 'imported_date',
    ];

    const variantColumns = [
      'id', 'tenant_id', 'product_id', 'size', 'colour', 'pattern', 'sku', 'barcode',
      'price_minor', 'cost_minor', 'mrp_minor', 'offer_percentage', 'stock_milli',
      'reorder_level_milli', 'purchase_date', 'uom', 'active',
    ];

    const productBarcodeColumns = [
      'id', 'tenant_id', 'branch_id', 'product_id', 'barcode', 'barcode_type',
    ];

    const purchaseLineColumns = [
      'id', 'tenant_id', 'branch_id', 'purchase_id', 'item_id', 'variant_id', 'name', 'hsn', 'unit',
      'qty_milli', 'billed_qty_milli', 'received_qty_milli',
      'cost_minor', 'discount_minor', 'tax_rate_bp',
      'taxable_minor', 'tax_minor', 'cgst_minor', 'sgst_minor', 'igst_minor', 'total_minor',
    ];

    const stockMoveColumns = [
      'id', 'tenant_id', 'branch_id', 'item_id', 'variant_id', 'location',
      'qty_milli', 'kind', 'ref_type', 'ref_id', 'ref_line_id',
      'unit_cost_minor', 'reason', 'notes', 'user_id',
    ];

    await ctx.db.tx(async (q) => {
      // 1. Create purchase header (records inward goods even if supplier is not selected)
      if (purchaseId) {
        await q.exec(
          `INSERT INTO purchases (
            id, tenant_id, branch_id, purchase_number, supplier_id,
            supplier_invoice_number, bdate, purchase_date, status,
            subtotal_minor, taxable_minor, tax_minor, cgst_minor, sgst_minor, igst_minor,
            total_minor, paid_minor, balance_minor, note, created_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'posted', 0, 0, 0, 0, 0, 0, 0, 0, 0, ?, ?)`,
          [
            purchaseId,
            tenantId,
            branchId,
            purchaseNumber,
            supplier?.id || null,
            supplierInvoiceNumber || importId,
            todayStr,
            todayStr,
            supplier?.name ? `Generated from Bulk Product Import (${supplier.name})` : 'Generated from Bulk Product Import (Direct Stock Inward)',
            ctx.user!.id,
          ],
        );
      }

      // 2. Batch insert new parent items
      if (newParentsToInsert.length > 0) {
        await batchInsert(q, 'items', itemColumns, newParentsToInsert);
      }

      // 3. Update existing parent items (once per unique parent)
      if (existingParentsToUpdate.size > 0) {
        for (const u of existingParentsToUpdate.values()) {
          await q.exec(u.sql, u.params);
        }
      }

      // 4. Batch insert new variants
      if (newVariantsToInsert.length > 0) {
        await batchInsert(q, 'variants', variantColumns, newVariantsToInsert);
      }

      // 5. Execute restock variant updates
      if (restockVariantUpdates.length > 0) {
        for (const u of restockVariantUpdates) {
          await q.exec(u.sql, u.params);
        }
      }

      // 6. Batch insert product barcodes
      if (productBarcodesToInsert.length > 0) {
        await batchInsert(
          q,
          'product_barcodes',
          productBarcodeColumns,
          productBarcodesToInsert,
          100,
          "ON CONFLICT (tenant_id, branch_id, barcode) WHERE barcode_type = 'INTERNAL' DO UPDATE SET product_id = EXCLUDED.product_id",
        );
      }

      // 7. Execute barcode updates
      if (productBarcodesToUpdate.length > 0) {
        for (const u of productBarcodesToUpdate) {
          await q.exec(u.sql, u.params);
        }
      }

      // 8. Batch insert purchase lines
      if (purchaseLineRows.length > 0) {
        await batchInsert(q, 'purchase_lines', purchaseLineColumns, purchaseLineRows);
      }

      // 9. Batch insert stock moves
      if (stockMovesToInsert.length > 0) {
        await batchInsert(q, 'stock_moves', stockMoveColumns, stockMovesToInsert);
      }

      // 10. Execute temporary sales, invoice lines & supplier replacement updates
      for (const u of tempSalesToUpdate) {
        await q.exec(u.sql, u.params);
      }
      for (const u of invoiceLinesToUpdate) {
        await q.exec(u.sql, u.params);
      }
      for (const u of replacementsToUpdate) {
        await q.exec(u.sql, u.params);
      }

      // 11. Synchronize affected parent items active status
      if (affectedParentIds.size > 0) {
        const pIds = [...affectedParentIds];
        await q.exec(
          `UPDATE items SET active = true, updated_at = now() WHERE tenant_id = ? AND id IN (${pIds.map(() => '?').join(', ')})`,
          [tenantId, ...pIds],
        );
      }

      // 12. Finalize purchase header
      if (purchaseId) {
        if (purchaseLineRows.length > 0) {
          const finalCgstMinor = Math.round(finalTaxMinor / 2);
          const finalSgstMinor = finalTaxMinor - finalCgstMinor;
          const finalTotalMinor = purchaseTaxable + finalTaxMinor;

          await q.exec(
            `UPDATE purchases
             SET subtotal_minor = ?, taxable_minor = ?, tax_minor = ?,
                 cgst_minor = ?, sgst_minor = ?, itc_minor = ?, total_minor = ?, balance_minor = ?
             WHERE id = ?`,
            [purchaseSubtotal, purchaseTaxable, finalTaxMinor, finalCgstMinor, finalSgstMinor, finalTaxMinor, finalTotalMinor, finalTotalMinor, purchaseId],
          );
        } else {
          await q.exec('DELETE FROM purchases WHERE id = ?', [purchaseId]);
          purchaseId = null;
          purchaseNumber = null;
        }
      }

      // 13. Record in imports audit
      const totalSkipped = b.rows.length - (created + restocked);
      await q.exec(
        `INSERT INTO imports (id, tenant_id, kind, total_rows, accepted, rejected, status, created_by)
         VALUES (?, ?, 'items', ?, ?, ?, 'committed', ?)`,
        [importId, tenantId, b.rows.length, created + restocked, totalSkipped, ctx.user!.id],
      );

      // 14. Audit log
      await audit(q, ctx, {
        action: 'item.bulk_import',
        entity: 'item',
        entityId: importId,
        detail: {
          totalRows: b.rows.length,
          createdVariants: created,
          restockedVariants: restocked,
          skippedVariants: totalSkipped,
          purchaseId,
          supplierId,
        },
      });
    });

      return {
        importId,
        purchaseId,
        purchaseNumber,
        supplierId,
        supplierName: supplier?.name || null,
        totalRows: b.rows.length,
        created,
        restocked,
        skipped: results.filter((r) => r.status === 'skipped').length,
        barcodesSaved,
        results,
      };
    } catch (err: any) {
      if (err instanceof HttpError) throw err;
      console.error('[Bulk Import Error]', err);
      if (err?.code === '23505') {
        let msg = 'Duplicate record conflict detected during import';
        if (err.constraint === 'items_sku_uq' || err.constraint === 'items_branch_sku_uq') {
          msg = 'One or more items has a SKU that already exists.';
        } else if (err.constraint === 'items_barcode_uq' || err.constraint === 'items_branch_barcode_uq' || err.constraint === 'product_barcodes_internal_uq' || err.constraint === 'product_barcodes_internal_branch_uq' || err.constraint === 'product_barcodes_uq') {
          msg = 'One or more items has a barcode that already exists in the catalog.';
        }
        throw conflict(msg, 'DUPLICATE', { detail: err.detail, constraint: err.constraint });
      }
      throw bad(err?.message || 'Bulk product import failed', 'IMPORT_FAILED');
    }
  });
}
