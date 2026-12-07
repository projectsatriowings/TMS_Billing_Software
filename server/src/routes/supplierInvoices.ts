import { requireFeature, requirePerm } from '../auth.ts';
import { bad, notFound, FileResponse, V, type Router } from '../http.ts';
import { newId } from '../security.ts';
import { audit } from '../audit.ts';
import { j } from '../db/index.ts';
import { decodeBase64Upload, extractTextWithGoogleVision, resolveGoogleCredentialsPath } from '../services/googleVisionOcrService.ts';
import {
  extractTextFromInvoice,
  parseInvoiceMetadata,
  detectTableColumns,
  parseLineItems,
  enrichWithCatalog,
  generateTemplateExcel,
  isValidProductRow,
  type ColumnMapping,
  type ExtractedProductItem,
} from '../services/supplierInvoiceParser.ts';
import { parseImportNumeric } from '../../../shared/bulkImport.ts';

export function registerSupplierInvoices(r: Router): void {
  // ── 1. EXTRACT INVOICE DATA (Google Vision OCR + Local Fallback) ─────────────
  r.post('/api/supplier-invoices/extract', requireFeature('photo_to_excel'), requirePerm('items.view'), async (ctx) => {
    const b = ctx.body || {};
    const tenantId = ctx.user!.tenantId;

    const fileName = V.str(b.fileName, 'File name', { required: true, max: 255 });
    if (typeof b.fileData !== 'string' || !b.fileData.trim()) {
      throw bad('File data is required', 'VALIDATION', { field: 'fileData' });
    }
    const mimeType = typeof b.mimeType === 'string' ? b.mimeType : undefined;
    const supplierId = typeof b.supplierId === 'string' ? b.supplierId : undefined;

    const buffer = decodeBase64Upload(b.fileData);

    // Check for saved supplier mapping if supplierId was chosen
    let savedMapping: any = null;
    if (supplierId) {
      savedMapping = await ctx.db.one(
        'SELECT * FROM supplier_invoice_mappings WHERE tenant_id = ? AND supplier_id = ? LIMIT 1',
        [tenantId, supplierId]
      );
    }

    // Try Google Cloud Vision OCR first; fall back to local extraction only when Vision credentials are missing/invalid
    let text = '';
    let pages = 1;
    let isOcr = false;
    let tableData: string[][] | undefined;
    let sparseText: string | undefined = undefined;

    const isPlainTextUpload = Boolean(mimeType?.startsWith('text/') || fileName.toLowerCase().endsWith('.txt'));

    if (isPlainTextUpload || !resolveGoogleCredentialsPath()) {
      const localRes = await extractTextFromInvoice(buffer, fileName, mimeType);
      text = localRes.text;
      pages = localRes.pages;
      isOcr = localRes.isOcr;
      tableData = localRes.tableData;
      sparseText = localRes.sparseText;
    } else {
      try {
        const visionRes = await extractTextWithGoogleVision({
          buffer,
          fileName,
          mimeType,
          languageHints: ['en'],
          cacheScope: tenantId,
          maxPdfPages: 15,
        });
        text = visionRes.layoutLines.length > 0 ? visionRes.layoutLines.join('\n') : visionRes.rawText;
        pages = visionRes.pages;
        tableData = visionRes.tableData;
        isOcr = true;
      } catch (err: any) {
        if (err?.code === 'OCR_NOT_CONFIGURED' || err?.code === 'OCR_INVALID_CREDENTIALS') {
          const localRes = await extractTextFromInvoice(buffer, fileName, mimeType);
          text = localRes.text;
          pages = localRes.pages;
          isOcr = localRes.isOcr;
          tableData = localRes.tableData;
          sparseText = localRes.sparseText;
        } else {
          throw err;
        }
      }
    }

    if (!text || text.trim().length === 0) {
      throw bad(
        'Unable to recognize text in this invoice. The document may be blurry, blank, or protected. Please try a clearer scan or enter details manually.',
        'OCR_EMPTY'
      );
    }

    // Parse metadata (Supplier name, GSTIN, Inv No, Date, Total)
    const metadata = parseInvoiceMetadata(text, sparseText);

    // If no saved mapping by supplierId, attempt match by extracted GSTIN or Name
    if (!savedMapping && metadata.supplierGstin) {
      savedMapping = await ctx.db.one(
        'SELECT * FROM supplier_invoice_mappings WHERE tenant_id = ? AND lower(supplier_gstin) = lower(?) LIMIT 1',
        [tenantId, metadata.supplierGstin]
      );
    }
    if (!savedMapping && metadata.supplierName) {
      savedMapping = await ctx.db.one(
        'SELECT * FROM supplier_invoice_mappings WHERE tenant_id = ? AND lower(supplier_name) = lower(?) LIMIT 1',
        [tenantId, metadata.supplierName]
      );
    }

    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

    // Detect columns and map headers
    const initialMapping: ColumnMapping = savedMapping?.mapping
      ? (typeof savedMapping.mapping === 'string' ? JSON.parse(savedMapping.mapping) : savedMapping.mapping)
      : undefined;

    const { headers, columnMap, dataLines } = detectTableColumns(lines, initialMapping);

    // Parse product items (supports both tableData from PDF and text lines)
    let rawProducts = parseLineItems(dataLines, columnMap, headers, sparseText, tableData);

    // If line parsing yielded 0 items but we have tableData from PDF, attempt tableData mapping
    if (rawProducts.length === 0 && tableData && tableData.length > 1) {
      const tableLines = tableData.map((row) => row.join('\t'));
      const colDet = detectTableColumns(tableLines, initialMapping);
      rawProducts = parseLineItems(colDet.dataLines, colDet.columnMap, colDet.headers, sparseText, tableData);
    }

    rawProducts = rawProducts.filter(isValidProductRow);

    // Cross-reference existing items in catalog to fill Selling Price
    const catalogRows = await ctx.db.query<{
      name: string;
      sku: string;
      barcode: string;
      hsn: string;
      spMinor: number;
      costMinor: number;
    }>(
      'SELECT name, sku, barcode, hsn, price_minor as "spMinor", cost_minor as "costMinor" FROM items WHERE tenant_id = ? AND active = true',
      [tenantId]
    );

    const enrichedProducts = enrichWithCatalog(rawProducts, catalogRows);

    // Calculate sum of extracted item costs & line item tax (Cost Price is inclusive of GST)
    let calculatedTotalCost = 0;
    let calculatedItemTax = 0;
    for (const p of enrichedProducts) {
      const cp = parseImportNumeric(p.costPrice) || 0;
      const qty = parseImportNumeric(p.openingStock) || 0;
      const gstNum = parseImportNumeric(p.gstRate ? p.gstRate.replace('%', '') : null);
      const rateBp = gstNum !== null ? Math.round(gstNum * 100) : 500;
      if (cp > 0 && qty > 0) {
        const lineCost = cp * qty;
        calculatedTotalCost += lineCost;
        const lineTaxable = rateBp > 0 ? lineCost / (1 + rateBp / 10000) : lineCost;
        calculatedItemTax += lineCost - lineTaxable;
      }
    }

    const invoiceTaxSummary = (metadata.cgstAmount ?? 0) + (metadata.sgstAmount ?? 0) + (metadata.igstAmount ?? 0);
    if (invoiceTaxSummary > 0 && Math.abs(invoiceTaxSummary - calculatedItemTax) > 1.5) {
      metadata.discrepancyWarning = `Tax discrepancy: Calculated item tax (₹${calculatedItemTax.toFixed(2)}) differs from invoice tax summary (₹${invoiceTaxSummary.toFixed(2)}) by ₹${Math.abs(invoiceTaxSummary - calculatedItemTax).toFixed(2)}. Please verify.`;
    } else if (metadata.totalAmount && Math.abs(metadata.totalAmount - calculatedTotalCost) > 1.5) {
      metadata.discrepancyWarning = `Total discrepancy: Calculated items total (₹${calculatedTotalCost.toFixed(2)}) differs from invoice grand total (₹${metadata.totalAmount.toFixed(2)}) by ₹${Math.abs(metadata.totalAmount - calculatedTotalCost).toFixed(2)}. Please verify.`;
    }

    await audit(ctx.db, ctx, {
      action: 'extract_supplier_invoice',
      entity: 'supplier_invoices',
      entityId: metadata.invoiceNumber || fileName,
      detail: { fileName, pages, isOcr, itemCount: enrichedProducts.length },
    });

    return {
      ok: true,
      metadata,
      headers,
      detectedColumns: headers,
      columnMap,
      savedMapping: savedMapping
        ? {
          id: savedMapping.id,
          supplierId: savedMapping.supplier_id,
          supplierName: savedMapping.supplier_name,
          supplierGstin: savedMapping.supplier_gstin,
          mapping: typeof savedMapping.mapping === 'string' ? JSON.parse(savedMapping.mapping) : savedMapping.mapping,
        }
        : null,
      pageCount: pages,
      isOcr,
      products: enrichedProducts,
      calculatedTotalCost: Math.round(calculatedTotalCost * 100) / 100,
      dataLinesPreview: dataLines.slice(0, 100),
    };
  });

  // ── 2. REPARSE WITH UPDATED COLUMN MAPPING ──────────────────────────────────
  r.post('/api/supplier-invoices/reparse', requireFeature('photo_to_excel'), requirePerm('items.view'), async (ctx) => {
    const b = ctx.body || {};
    const tenantId = ctx.user!.tenantId;

    const dataLines = Array.isArray(b.dataLines) ? (b.dataLines as string[]) : [];
    const headers = Array.isArray(b.headers) ? (b.headers as string[]) : [];
    const columnMap = (b.columnMap || {}) as ColumnMapping;

    if (!dataLines.length) {
      throw bad('No data lines provided to reparse', 'NO_DATA');
    }

    const rawProducts = parseLineItems(dataLines, columnMap, headers);

    const catalogRows = await ctx.db.query<{
      name: string;
      sku: string;
      barcode: string;
      hsn: string;
      spMinor: number;
      costMinor: number;
    }>(
      'SELECT name, sku, barcode, hsn, price_minor as "spMinor", cost_minor as "costMinor" FROM items WHERE tenant_id = ? AND active = true',
      [tenantId]
    );

    const enrichedProducts = enrichWithCatalog(rawProducts, catalogRows);

    let calculatedTotalCost = 0;
    for (const p of enrichedProducts) {
      const cp = parseImportNumeric(p.costPrice) || 0;
      const qty = parseImportNumeric(p.openingStock) || 0;
      if (cp > 0 && qty > 0) {
        calculatedTotalCost += cp * qty;
      }
    }

    return {
      ok: true,
      products: enrichedProducts,
      calculatedTotalCost: Math.round(calculatedTotalCost * 100) / 100,
      columnMap,
    };
  });

  // ── 3. GET SAVED SUPPLIER MAPPINGS ──────────────────────────────────────────
  r.get('/api/supplier-invoices/mappings', requireFeature('photo_to_excel'), requirePerm('items.view'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;

    const mappings = await ctx.db.query(
      `SELECT id, supplier_id as "supplierId", supplier_name as "supplierName",
              supplier_gstin as "supplierGstin", mapping, header_sample as "headerSample",
              created_at as "createdAt", updated_at as "updatedAt"
       FROM supplier_invoice_mappings
       WHERE tenant_id = ?
       ORDER BY supplier_name ASC`,
      [tenantId]
    );

    return {
      ok: true,
      mappings: mappings.map((m: any) => ({
        ...m,
        mapping: typeof m.mapping === 'string' ? JSON.parse(m.mapping) : m.mapping,
      })),
    };
  });

  // ── 4. SAVE / UPDATE SUPPLIER MAPPING ───────────────────────────────────────
  r.post('/api/supplier-invoices/mappings', requireFeature('photo_to_excel'), requirePerm('items.write'), async (ctx) => {
    const b = ctx.body || {};
    const tenantId = ctx.user!.tenantId;

    const supplierName = V.str(b.supplierName, 'Supplier name', { required: true });
    const supplierGstin = typeof b.supplierGstin === 'string' ? b.supplierGstin.trim().toUpperCase() : null;
    const supplierId = typeof b.supplierId === 'string' ? b.supplierId.trim() : null;
    const mapping = (b.mapping && typeof b.mapping === 'object') ? b.mapping : {};
    const headerSample = Array.isArray(b.headerSample) ? b.headerSample : [];

    // Check if mapping for this supplier already exists
    let existing: any = null;
    if (b.id) {
      existing = await ctx.db.one(
        'SELECT id FROM supplier_invoice_mappings WHERE tenant_id = ? AND id = ?',
        [tenantId, b.id]
      );
    }
    if (!existing && supplierId) {
      existing = await ctx.db.one(
        'SELECT id FROM supplier_invoice_mappings WHERE tenant_id = ? AND supplier_id = ?',
        [tenantId, supplierId]
      );
    }
    if (!existing && supplierGstin) {
      existing = await ctx.db.one(
        'SELECT id FROM supplier_invoice_mappings WHERE tenant_id = ? AND lower(supplier_gstin) = lower(?)',
        [tenantId, supplierGstin]
      );
    }

    if (existing) {
      await ctx.db.exec(
        `UPDATE supplier_invoice_mappings
         SET supplier_name = ?, supplier_gstin = ?, supplier_id = ?, mapping = ?::jsonb,
             header_sample = ?, updated_at = now()
         WHERE tenant_id = ? AND id = ?`,
        [supplierName, supplierGstin, supplierId, j(mapping), headerSample, tenantId, existing.id]
      );
      return { ok: true, id: existing.id, updated: true };
    }

    const id = newId('sim');
    await ctx.db.exec(
      `INSERT INTO supplier_invoice_mappings
       (id, tenant_id, supplier_id, supplier_name, supplier_gstin, mapping, header_sample, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?::jsonb, ?, now(), now())`,
      [id, tenantId, supplierId, supplierName, supplierGstin, j(mapping), headerSample]
    );

    return { ok: true, id, created: true };
  });

  // ── 5. DELETE SUPPLIER MAPPING ──────────────────────────────────────────────
  r.delete('/api/supplier-invoices/mappings/:id', requireFeature('photo_to_excel'), requirePerm('items.write'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const id = ctx.params.id;

    const count = await ctx.db.exec(
      'DELETE FROM supplier_invoice_mappings WHERE tenant_id = ? AND id = ?',
      [tenantId, id]
    );

    if (count === 0) {
      throw notFound('Supplier mapping');
    }

    return { ok: true, deleted: true };
  });

  // ── 6. EXPORT EXACT 8-COLUMN EXCEL TEMPLATE (ExcelJS) ───────────────────────
  r.post('/api/supplier-invoices/export-excel', requireFeature('photo_to_excel'), requirePerm('items.view'), async (ctx) => {
    const b = ctx.body || {};
    const products: ExtractedProductItem[] = Array.isArray(b.products) ? b.products : [];

    if (products.length === 0) {
      throw bad('No products provided for Excel export', 'EMPTY_PRODUCTS');
    }

    const buffer = await generateTemplateExcel(products);

    const invoiceNum = (b.invoiceNumber || 'INV').replace(/[^\w-]/g, '_');
    const dateStr = new Date().toISOString().slice(0, 10);
    const filename = `Supplier_Product_Import_${invoiceNum}_${dateStr}.xlsx`;

    return new FileResponse(
      buffer,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename
    );
  });
}
