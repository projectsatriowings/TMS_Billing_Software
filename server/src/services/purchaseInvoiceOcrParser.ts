import type { OcrExtractionResult } from './googleVisionOcrService.ts';
import {
  detectTableColumns,
  isValidProductRow,
  parseInvoiceMetadata,
  parseLineItems,
} from './supplierInvoiceParser.ts';

export interface PurchaseOcrSupplierRef {
  id: string;
  name: string;
  phone?: string | null;
  email?: string | null;
  gstin?: string | null;
  address?: string | null;
  stateCode?: string | null;
}

export interface PurchaseOcrCatalogItemRef {
  id: string;
  name: string;
  sku?: string | null;
  barcode?: string | null;
  hsn?: string | null;
  unit?: string | null;
  priceMinor: number;
  costMinor: number;
  taxRateBp: number;
  trackBatch?: boolean;
}

export interface ParsedPurchaseOcrItem {
  name: string;
  matchedItemId: string | null;
  matchedItemName: string | null;
  sku: string | null;
  hsn: string;
  unit: string;
  qty: number;
  costRupees: number;
  discountRupees: number;
  taxRateBp: number;
  trackBatch: boolean;
  confidence: 'high' | 'medium' | 'low';
}

export interface PurchaseInvoiceOcrResult {
  provider: 'google_vision';
  pages: number;
  confidence: number | null;
  deduplicated: boolean;
  rawText: string;
  supplier: {
    matchedSupplierId: string | null;
    matchedSupplierName: string | null;
    extractedName: string;
    extractedGstin: string;
  };
  invoice: {
    invoiceNumber: string;
    invoiceDate: string;
    totalRupees: number | null;
    subtotalRupees: number | null;
    cgstRupees: number | null;
    sgstRupees: number | null;
    igstRupees: number | null;
    otherChargesRupees: number;
    discountRupees: number;
  };
  items: ParsedPurchaseOcrItem[];
  warnings: string[];
}

function normalizeDateToIso(raw: string): string {
  const s = (raw || '').trim();
  if (!s) return new Date().toISOString().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = s.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})$/);
  if (dmy) {
    const day = dmy[1].padStart(2, '0');
    const month = dmy[2].padStart(2, '0');
    const yr = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    return `${yr}-${month}-${day}`;
  }
  const parsed = Date.parse(s);
  if (!Number.isNaN(parsed)) return new Date(parsed).toISOString().slice(0, 10);
  return new Date().toISOString().slice(0, 10);
}

function findMatchingSupplier(
  extractedName: string,
  extractedGstin: string,
  suppliers: PurchaseOcrSupplierRef[]
): PurchaseOcrSupplierRef | null {
  if (extractedGstin) {
    const g = extractedGstin.trim().toUpperCase();
    const byGstin = suppliers.find((s) => s.gstin && s.gstin.trim().toUpperCase() === g);
    if (byGstin) return byGstin;
  }
  if (extractedName) {
    const clean = extractedName.trim().toLowerCase();
    const exact = suppliers.find((s) => s.name.trim().toLowerCase() === clean);
    if (exact) return exact;
    const partial = suppliers.find(
      (s) => s.name.trim().toLowerCase().includes(clean) || clean.includes(s.name.trim().toLowerCase())
    );
    if (partial) return partial;
  }
  return null;
}

function findMatchingCatalogItem(
  name: string,
  hsn: string,
  catalog: PurchaseOcrCatalogItemRef[]
): PurchaseOcrCatalogItemRef | null {
  const cleanName = (name || '').trim().toLowerCase();
  if (!cleanName) return null;

  const exactSkuOrBarcode = catalog.find(
    (c) =>
      (c.sku && c.sku.trim().toLowerCase() === cleanName) ||
      (c.barcode && c.barcode.trim().toLowerCase() === cleanName)
  );
  if (exactSkuOrBarcode) return exactSkuOrBarcode;

  const exactName = catalog.find((c) => c.name.trim().toLowerCase() === cleanName);
  if (exactName) return exactName;

  const tokens = cleanName.split(/\s+/).filter((t) => t.length >= 3);
  if (tokens.length > 0) {
    let best: PurchaseOcrCatalogItemRef | null = null;
    let bestScore = 0;
    for (const c of catalog) {
      const cname = c.name.toLowerCase();
      let matches = 0;
      for (const tok of tokens) {
        if (cname.includes(tok)) matches++;
      }
      if (hsn && c.hsn && c.hsn.trim() === hsn.trim()) matches += 0.5;
      const score = matches / tokens.length;
      if (score >= 0.6 && score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    if (best) return best;
  }
  return null;
}

export function parsePurchaseInvoiceOcr(
  ocrResult: OcrExtractionResult,
  suppliers: PurchaseOcrSupplierRef[],
  catalogItems: PurchaseOcrCatalogItemRef[]
): PurchaseInvoiceOcrResult {
  const text = ocrResult.layoutLines.length > 0 ? ocrResult.layoutLines.join('\n') : ocrResult.rawText;
  const meta = parseInvoiceMetadata(text);

  const matchedSupplier = findMatchingSupplier(meta.supplierName, meta.supplierGstin, suppliers);

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const { headers, columnMap, dataLines } = detectTableColumns(lines);
  const rawProducts = parseLineItems(dataLines, columnMap, headers, '', ocrResult.tableData).filter(isValidProductRow);

  const items: ParsedPurchaseOcrItem[] = rawProducts.map((p) => {
    const matched = findMatchingCatalogItem(p.name, p.hsn || '', catalogItems);
    const qty = Math.max(1, Number(p.openingStock || p.rawQty || 1) || 1);
    const costRupees = Math.max(0, Number(p.costPrice || p.rawRate || (matched ? matched.costMinor / 100 : 0)) || 0);
    const discountRupees = Math.max(0, Number(p.rawDiscount || 0) || 0);
    const gstPct = Number(p.gstRate || (matched ? matched.taxRateBp / 100 : 0)) || 0;

    return {
      name: p.name,
      matchedItemId: matched?.id ?? null,
      matchedItemName: matched?.name ?? null,
      sku: matched?.sku ?? null,
      hsn: p.hsn || matched?.hsn || '',
      unit: p.uom || matched?.unit || 'pcs',
      qty,
      costRupees,
      discountRupees,
      taxRateBp: Math.round(gstPct * 100),
      trackBatch: Boolean(matched?.trackBatch),
      confidence: matched ? 'high' : p.confidence || 'medium',
    };
  });

  const warnings: string[] = [];
  if (!matchedSupplier) warnings.push('Supplier not matched automatically — please select or create supplier.');
  if (items.length === 0) warnings.push('No line items detected automatically — you can add items manually.');
  if (meta.discrepancyWarning) warnings.push(meta.discrepancyWarning);

  return {
    provider: 'google_vision',
    pages: ocrResult.pages,
    confidence: ocrResult.confidence,
    deduplicated: Boolean(ocrResult.deduplicated),
    rawText: ocrResult.rawText,
    supplier: {
      matchedSupplierId: matchedSupplier?.id ?? null,
      matchedSupplierName: matchedSupplier?.name ?? null,
      extractedName: meta.supplierName || '',
      extractedGstin: meta.supplierGstin || '',
    },
    invoice: {
      invoiceNumber: meta.invoiceNumber || '',
      invoiceDate: normalizeDateToIso(meta.invoiceDate),
      totalRupees: meta.totalAmount ?? null,
      subtotalRupees: meta.subtotalAmount ?? null,
      cgstRupees: meta.cgstAmount ?? null,
      sgstRupees: meta.sgstAmount ?? null,
      igstRupees: meta.igstAmount ?? null,
      otherChargesRupees: 0,
      discountRupees: 0,
    },
    items,
    warnings,
  };
}
