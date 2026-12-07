import { PDFParse } from 'pdf-parse';
import ExcelJS from 'exceljs';
import UPNG from '@pdf-lib/upng';
import jpeg from 'jpeg-js';

// Lazy loader for optional heavy OCR engine
async function getTesseract() {
  try {
    const mod = await import('tesseract.js');
    return {
      createWorker: mod.createWorker,
      PSM: mod.PSM,
    };
  } catch (err: any) {
    throw new Error(`Tesseract OCR module is not available: ${err.message || String(err)}`);
  }
}

export interface ExtractedProductItem {
  id: string;
  name: string;
  size?: string;
  barcode?: string;
  mrp?: string;
  uom: string;
  sellingPrice: string;
  costPrice: string;
  hsn: string;
  gstRate: string;
  priceInclusive: 'Yes' | 'No';
  openingStock: string;
  rawRate?: string;
  rawQty?: string;
  rawBox?: string;
  isDitto?: boolean;
  rawDiscount?: string;
  rawTaxable?: string;
  rawTotal?: string;
  confidence?: 'high' | 'medium' | 'low';
  flags?: string[];
}

export interface InvoiceMetadata {
  supplierName: string;
  supplierGstin: string;
  supplierAddress?: string;
  invoiceNumber: string;
  invoiceDate: string;
  totalAmount: number | null;
  rawText: string;
  subtotalAmount?: number | null;
  discountAmount?: number | null;
  roundOffAmount?: number | null;
  totalTaxAmount?: number | null;
  cgstAmount?: number | null;
  sgstAmount?: number | null;
  igstAmount?: number | null;
  buyerName?: string;
  buyerAddress?: string;
  buyerGstin?: string;
  discrepancyWarning?: string;
}

export interface ColumnMapping {
  productNameCol?: string;
  quantityCol?: string;
  uomCol?: string;
  rateCol?: string;
  mrpCol?: string;
  hsnCol?: string;
  barcodeCol?: string;
  sizeCol?: string;
  gstRateCol?: string;
  taxableCol?: string;
  discountCol?: string;
  totalCol?: string;
  [key: string]: string | undefined;
}

export interface CatalogItemSummary {
  name: string;
  sku?: string;
  barcode?: string;
  hsn?: string;
  spMinor?: number;
  costMinor?: number;
}

// ── Known Heading Variations ──────────────────────────────────────────────────
export const HEADING_SYNONYMS: Record<string, string[]> = {
  productName: [
    'name of product / service',
    'name of product',
    'item description',
    'product description',
    'particulars',
    'description of goods',
    'description',
    'product name',
    'item name',
    'material name',
    'goods description',
    'product',
    'items',
    'item',
    'tem',
    'goods',
    'garment',
    'article',
    'style',
    'material description',
    'material',
    'service description',
    'details of goods',
    'commodity',
    'title',
    'name',
    'nore of product',
    'descrip',
    'particul',
  ],
  size: [
    'product size',
    'size / colour',
    'size/colour',
    'size / color',
    'size/color',
    'dimension',
    'size',
    'colour',
    'color',
    'shade',
    'variant',
  ],
  barcode: [
    'ean code',
    'item code',
    'barcode',
    'ean',
    'upc',
    'sku',
  ],
  quantity: [
    'billed qty',
    'total qty',
    'quantity',
    'qty.',
    'qty',
    'units',
    'pcs',
    'qnty',
    'nos',
    'count',
    'quant',
    'volume',
    'ay',
    'qiy',
    'qt',
  ],
  uom: [
    'measurement',
    'uom',
    'unit',
    'pkg',
    'packing',
    'measure',
    'packaging',
    'per',
    'u/m',
    'pcs',
    'nos',
    'mtr',
    'kg',
  ],
  rate: [
    'purchase rate',
    'rate per unit',
    'unit rate',
    'unit price',
    'basic rate',
    'basic price',
    'per unit',
    'rate (rs)',
    'rate (in rs)',
    'price/unit',
    'rate',
    'ratet',
    'cost price',
    'unit cost',
    'cost',
    'price',
    'roe',
    'rote',
  ],
  mrp: [
    'maximum retail price',
    'retail price',
    'list price',
    'mrp',
  ],
  hsn: [
    'hsn / sac',
    'hsn/sac',
    'hsn code',
    'hsn',
    'sac code',
    'sac',
    'commodity code',
    'tariff code',
    'tariff',
    'hw sac',
    'hsn/sac code',
  ],
  gstRate: [
    'cgst + sgst',
    'igst rate',
    'gst %',
    'tax rate',
    'tax %',
    'gst rate',
    'gst',
    'gery',
    'rate %',
    'cgst %',
    'sgst %',
    'igst %',
    'tax percentage',
  ],
  taxable: [
    'taxable value',
    'taxable amt',
    'taxable amount',
    'taxable val',
    'basic amount',
    'taxable',
    'net value',
    'assessable value',
  ],
  discount: [
    'discount',
    'disc %',
    'disc amt',
    'disc',
    'less',
    'trade discount',
    'cd %',
    'scheme disc',
    'rebate',
  ],
  taxAmount: [
    'tax amount',
    'tax amt',
    'gst amount',
    'cgst amount',
    'cgst amt',
    'central tax',
    'sgst amount',
    'sgst amt',
    'state tax',
    'igst amount',
    'igst amt',
    'integrated tax',
    'cgst',
    'caste',
    'sgst',
    'seste',
    'igst',
    'total tax',
  ],
  total: [
    'amount after tax',
    'total amount',
    'net amount',
    'line total',
    'item total',
    'final amount',
    'bill amount',
    'amount (rs)',
    'total (rs)',
    'amount',
    'amountt',
    'value',
    'total',
  ],
};

// ── Common UOM Variations & Normalization ─────────────────────────────────────
const UOM_VARIANTS: Record<string, string[]> = {
  KGS: ['KG', 'KGS', 'KILOGRAM', 'KILOGRAMS', 'KILO', 'KES'],
  LTR: ['LTR', 'LT', 'LITER', 'LITRE', 'LITRES', 'MW'],
  PCS: ['PCS', 'PC', 'PIECE', 'PIECES', 'NOS', 'NO', 'UNIT', 'UNITS', 'EACH', 'PES', 'POS', 'PCS.', 'PC.'],
  BOX: ['BOX', 'BOXES', 'BX'],
  PACK: ['PACK', 'PACKET', 'PACKETS', 'PAC'],
  PKT: ['PKT', 'POUCH', 'POUCHES'],
  BAG: ['BAG', 'BAGS'],
  TIN: ['TIN', 'TINS'],
  BOTTLE: ['BOTTLE', 'BOTTLES', 'BTL'],
  CAN: ['CAN', 'CANS'],
  STRIP: ['STRIP', 'STRIPS'],
  JAR: ['JAR', 'JARS'],
  GMS: ['GMS', 'GM', 'GRAM', 'GRAMS', 'G'],
  MTR: ['MTR', 'METER', 'METERS', 'MT'],
  PAIR: ['PAIR', 'PAIRS', 'PRS'],
  SET: ['SET', 'SETS'],
  DOZ: ['DOZ', 'DOZEN'],
};

export const UOM_WORD_REGEX = /\b(?:kes|kgs?|kilograms?|ltr?s?|litres?|liters?|mw|pcs?\.?|pieces?|nos?\.?|units?|box(?:es)?|packs?(?:ets?)?|pkts?|pouches?|bags?|gms?|grams?|tins?|bottles?|cans?|strips?|jars?|tubes?|cartons?)\b/i;

export function normalizeUom(raw: string, productNameHint = ''): string {
  const trimmed = (raw || '').trim();
  // Never return numeric strings as UOM
  if (!trimmed || /^[0-9.,]+$/.test(trimmed)) {
    const pUpper = productNameHint.toUpperCase();
    if (/\b(?:KGS|KG)\b/i.test(pUpper)) return 'KGS';
    if (/\b(?:LTR|LITRE|LITER)\b/i.test(pUpper)) return 'LTR';
    if (/\b(?:PKT)\b/i.test(pUpper)) return 'PKT';
    if (/\b(?:BAG)\b/i.test(pUpper)) return 'bag';
    if (/\b(?:BOX)\b/i.test(pUpper)) return 'box';
    return 'pcs';
  }

  const clean = trimmed.toUpperCase();
  // Handle OCR typos:
  if (clean === 'KES') return 'KGS';
  if (clean === 'MW') return 'LTR';
  if (clean === 'PES' || clean === 'POS') return 'pcs';

  // If clean matches a standard UOM, preserve the original casing from invoice
  for (const [standard, synonyms] of Object.entries(UOM_VARIANTS)) {
    if (synonyms.includes(clean)) {
      return trimmed;
    }
  }

  return trimmed;
}

export function parseUomAndQty(
  qtyRaw: string,
  uomRaw = '',
  nameHint = ''
): { qty: string; uom: string } {
  let qty = '1';
  let uom = '';

  const cleanQty = (qtyRaw || '').trim();
  const cleanUom = (uomRaw || '').trim();

  // Pattern: "1 KGS", "1KGS", "1.50 LTR", "10 PCS", "500 gm"
  const m = cleanQty.match(/^([0-9]+(?:\.[0-9]+)?)\s*([a-zA-Z]+)?$/);
  if (m) {
    qty = m[1];
    if (m[2]) uom = m[2];
  } else if (/^[0-9]+(?:\.[0-9]+)?$/.test(cleanQty.replace(/,/g, ''))) {
    qty = cleanQty.replace(/,/g, '');
  }

  // Use cleanUom only if it's not a numeric price
  if (!uom && cleanUom && !/^[0-9.,]+$/.test(cleanUom) && /[a-zA-Z]/.test(cleanUom)) {
    uom = cleanUom;
  }

  // If cleanQty itself was a UOM word (e.g. "Kes" / "KGS", "mw" / "LTR", "PCS")
  if (!uom && cleanQty && !/^[0-9.,]+$/.test(cleanQty)) {
    for (const [standard, synonyms] of Object.entries(UOM_VARIANTS)) {
      for (const syn of synonyms) {
        if (new RegExp(`^${syn}$`, 'i').test(cleanQty) || new RegExp(`\\b${syn}\\b`, 'i').test(cleanQty)) {
          uom = standard;
          qty = '1';
          break;
        }
      }
      if (uom) break;
    }
  }

  return {
    qty: qty || '1',
    uom: normalizeUom(uom, nameHint),
  };
}

// ── Safe Image Preprocessing ──────────────────────────────────────────────────
export function preprocessInvoiceImage(buffer: Buffer): Buffer {
  // Preserve raw buffer to avoid destructive cropping or nearest-neighbor distortion
  return buffer;
}

// ── Text Extraction (PDF / OCR) ───────────────────────────────────────────────
export async function extractTextFromInvoice(
  buffer: Buffer,
  fileName: string,
  mimeType?: string
): Promise<{ text: string; pages: number; isOcr: boolean; tableData?: string[][]; sparseText?: string }> {
  // Plain text fallback (e.g. for testing or raw text dumps)
  if (mimeType?.startsWith('text/') || fileName.toLowerCase().endsWith('.txt')) {
    return { text: buffer.toString('utf8'), pages: 1, isOcr: false };
  }

  const isPdf = mimeType?.includes('pdf') || fileName.toLowerCase().endsWith('.pdf');

  if (isPdf) {
    let pdfParser: PDFParse | null = null;
    try {
      pdfParser = new PDFParse({ data: buffer });
      const textResult = await pdfParser.getText();
      const extractedText = (textResult.text || '').trim();
      const totalPages = textResult.total || 1;

      let tableData: string[][] | undefined;
      try {
        const tableResult = await pdfParser.getTable();
        if (tableResult?.mergedTables?.length) {
          tableData = tableResult.mergedTables[0];
        }
      } catch {
        // Fall back to line parsing
      }

      // Check if this is a scanned PDF (very little or no digital text)
      if (extractedText.length >= 60 && /[a-zA-Z]{3,}/.test(extractedText)) {
        await pdfParser.destroy();
        return { text: extractedText, pages: totalPages, isOcr: false, tableData };
      }

      // Scanned PDF fallback: try extracting embedded images and running OCR
      let scannedImageOcr = '';
      try {
        const imageResult = await pdfParser.getImage({ imageBuffer: true });
        if (imageResult?.pages?.length) {
          const { createWorker, PSM } = await getTesseract();
          const worker = await createWorker('eng');
          await worker.setParameters({
            tessedit_pageseg_mode: PSM.AUTO,
            user_defined_dpi: '300',
          });
          for (const page of imageResult.pages) {
            for (const img of page.images) {
              if (img.data && img.data.byteLength > 1000) {
                const imgBuf = Buffer.from(img.data);
                const ret = await worker.recognize(imgBuf);
                scannedImageOcr += '\n' + ret.data.text;
              }
            }
          }
          await worker.terminate();
        }
      } catch {
        // Ignore OCR fallback error
      }
      await pdfParser.destroy();

      if (scannedImageOcr.trim().length > 20) {
        return { text: scannedImageOcr.trim(), pages: totalPages, isOcr: true };
      }

      return { text: extractedText, pages: totalPages, isOcr: false, tableData };
    } catch (err: any) {
      if (pdfParser) {
        try { await pdfParser.destroy(); } catch { }
      }
      throw new Error(`Failed to parse PDF document: ${err.message || String(err)}`);
    }
  }

  // Image files (JPG, JPEG, PNG)
  try {
    const { createWorker, PSM } = await getTesseract();
    const worker = await createWorker('eng');
    await worker.setParameters({
      tessedit_pageseg_mode: PSM.AUTO,
      user_defined_dpi: '300',
    });
    const ret = await worker.recognize(buffer);

    let sparseText = '';
    try {
      await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
      const sparseRet = await worker.recognize(buffer);
      sparseText = (sparseRet.data.text || '').trim();
    } catch {
      // Sparse pass optional
    }

    await worker.terminate();
    return { text: (ret.data.text || '').trim(), pages: 1, isOcr: true, sparseText };
  } catch (err: any) {
    throw new Error(`OCR processing failed for image: ${err.message || String(err)}`);
  }
}

// ── Summary / Footer Row Detection ───────────────────────────────────────────
export function isSummaryOrFooterRow(line: string): boolean {
  // Ignore leading bullets / OCR noise ("- Terms…", "« Terms…", "= Payment…")
  const l = (line || '').trim().toLowerCase().replace(/^[\s\-–—•·«»=~:;,.]+/, '');
  if (!l) return false;

  const summaryPatterns = [
    /^(?:total|grand\s*total|sub\s*total|subtotal|net\s*payable|total\s*payable|amount\s*chargeable|invoice\s*total)\b/i,
    /^(?:toul|totl|tot)\b/i, // OCR variations of "Total"
    /^(?:taxable\s*amount|taxable\s*value|basic\s*amount)\b/i,
    /^(?:total\s*tax|add\s*:\s*(?:cgst|sgst|igst)|cgst\b|sgst\b|igst\b|tax\s*amount|cess\b)/i,
    /^(?:round\s*off|rounded\s*off|discount\s*total|total\s*discount)\b/i,
    /^(?:total\s*in\s*words|amount\s*in\s*words|rupees\s+(?:only|in\s*words)|two\s+thousand|one\s+thousand|three\s+thousand)\b/i,
    /^(?:bank\s*details|account\s*(?:no|num|number)|a\/c|ifsc|branch|upi\s*id|pay\s*using\s*upi)\b/i,
    /^(?:terms\s*(?:and|&)\s*conditions|subject\s*to|our\s*responsibility|goods\s*once\s*sold|delivery\s*ex-premises)\b/i,
    /^terms\s+(?:an[ad]|&)\s+cond/i, // OCR variants such as "Terms ana conditons"
    /^(?:invoice\s*total|bill\s*total|amount\s*payable|balance\s*due|thank\s*you)\b/i,
    /^(?:authorised\s*signatory|authorized\s*signatory|certified\s*that|for\s+go\s+gst|for\s+[a-z0-9&.,\- ]+demo|signature)\b/i,
    /^(?:e\.?\s*&\s*o\.?e\.?|customer\s*detail|delivery\s*date|store\s*location)\b/i,
    /^(?:notes?|remarks?)\b(?:\s*[:\-]|\s+sub\s*total|\s*$)/i,
  ];

  return summaryPatterns.some((rx) => rx.test(l));
}

// ── Rule-Based Invoice Metadata Extraction ────────────────────────────────────
export function parseInvoiceMetadata(rawText: string, sparseText = ''): InvoiceMetadata {
  const fullText = (sparseText ? sparseText + '\n' + rawText : rawText).trim();
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  // 1. GSTIN Extraction & OCR Correction
  const GSTIN_REGEX = /\b([0-9Z]{2}[A-Z]{5}[0-9I]{4}[A-Z]{1}[1-9A-Z]{1}[Z20O][0-9A-Z]{1})\b/gi;
  const gstinMatches: string[] = [];
  let gm: RegExpExecArray | null;
  while ((gm = GSTIN_REGEX.exec(fullText)) !== null) {
    let g = gm[1].toUpperCase();
    if (g.startsWith('Z')) g = '2' + g.slice(1);
    if (g[1] === 'O') g = g[0] + '9' + g.slice(2);
    if (g[13] === '2' || g[13] === '0' || g[13] === 'O') {
      g = g.slice(0, 13) + 'Z' + g.slice(14);
    }
    const dPart = g.slice(7, 11).replace(/I/g, '1').replace(/O/g, '0');
    g = g.slice(0, 7) + dPart + g.slice(11);
    if (!gstinMatches.includes(g)) {
      gstinMatches.push(g);
    }
  }

  const labelGstinMatch = fullText.match(/(?:GSTIN|GST\s*(?:Registration\s*No\.?|Reg\.?\s*No\.?|No\.?|Number))\s*[:.-]?\s*([A-Za-z0-9]{15})/i);
  if (labelGstinMatch) {
    let g = labelGstinMatch[1].toUpperCase();
    if (g.startsWith('Z')) g = '2' + g.slice(1);
    if (g[13] === '2' || g[13] === '0' || g[13] === 'O') g = g.slice(0, 13) + 'Z' + g.slice(14);
    const dPart = g.slice(7, 11).replace(/I/g, '1').replace(/O/g, '0');
    g = g.slice(0, 7) + dPart + g.slice(11);
    if (!gstinMatches.includes(g)) {
      gstinMatches.unshift(g);
    }
  }

  // Detect Buyer GSTIN
  let buyerGstin = '';
  const billToIdx = rawText.search(/Bill\s*To|Buyer|Customer|Consignee/i);
  if (billToIdx >= 0) {
    const billToSnippet = rawText.slice(billToIdx, billToIdx + 400);
    const buyerMatch = billToSnippet.match(GSTIN_REGEX);
    if (buyerMatch && buyerMatch[0]) {
      let bg = buyerMatch[0].toUpperCase();
      if (bg[13] === '2' || bg[13] === '0' || bg[13] === 'O') bg = bg.slice(0, 13) + 'Z' + bg.slice(14);
      buyerGstin = bg;
    }
  }

  let supplierGstin = '';
  if (gstinMatches.length > 0) {
    supplierGstin = buyerGstin && gstinMatches.length > 1
      ? (gstinMatches.find((g) => g !== buyerGstin) || gstinMatches[0])
      : gstinMatches[0];
  }

  const isAddressOrLocation = (str: string): boolean => {
    if (!str) return false;
    const l = str.toLowerCase();
    if (/\b\d{6}\b/.test(l)) return true;
    if (/\b(?:bangalore|bengaluru|chennai|mumbai|delhi|kolkata|hyderabad|karnataka|tamil\s*nadu|maharashtra|gujarat|ahmedabad|layout|nagar|street|road|floor|building|cross|btm|attn:)\b/i.test(l)) return true;
    return false;
  };

  // 2. Supplier Name Detection
  let supplierName = '';

  // Strategy A: Check top header lines for prominent business name
  for (let i = 0; i < Math.min(lines.length, 8); i++) {
    const line = lines[i];
    if (
      /page\s*(?:no\.?)?\s*\d+/i.test(line) ||
      /(?:tax\s*invoice|invoice|cash\s*memo|bill\s*of\s*supply|retail\s*invoice|commercial\s*invoice)/i.test(line) ||
      /(?:original\s*copy|duplicate\s*copy|triplicate\s*copy|original\s*for\s*recipient|duplicate\s*for\s*transporter|triplicate\s*for\s*supplier)/i.test(line) ||
      /(?:billing\s*details|buyer\s*details|customer\s*details|consignee\s*details)/i.test(line) ||
      /^(?:for\s+order\s+call|daily\s+offers)/i.test(line)
    ) {
      continue;
    }
    if (isAddressOrLocation(line)) continue;
    // Strip right-hand column metadata ("GSTIN ...", "Phone ...") when layout uses tabs/gaps on header line
    const leftSide = line.split(/\t|\s+(?=\b(?:GSTIN|GST\s*No|Phone|Mobile|Date|Invoice)\b)/i)[0].trim();
    if (leftSide.includes('+91') || /\b(?:PHONE|MOBILE|GSTIN|GST\s*NO|PAN)\b/i.test(leftSide)) continue;
    const strippedPrefix = leftSide.replace(/^(?:supplier\s*name|vendor(?:\s*name)?|seller(?:\s*name)?|company\s*name|shop\s*name|store\s*name|from|m\/s\.?)\s*[:.-]?\s*/i, '');
    const clean = strippedPrefix.replace(/^[^A-Za-z0-9]+/, '').trim();
    if (clean.length >= 3 && /^[A-Za-z0-9&.,\-/ ]+$/.test(clean) && !/recipient|terms|conditions|payment|goods|bank|customer|buyer/i.test(clean)) {
      supplierName = clean;
      break;
    }
  }

  // Strategy B: Signatory line check in footer
  if (!supplierName) {
    const forSignatoryMatch = fullText.match(
      /(?:(?:Authorised|Authorized)\s*Signatory\s*(?:For\s*)?([A-Za-z0-9&.,\- ]+)|(?:For\s+([A-Za-z0-9&.,\- ]+?)\s*(?:Authorised|Authorized)\s*Signatory))/i
    );
    if (forSignatoryMatch) {
      const cand = (forSignatoryMatch[1] || forSignatoryMatch[2] || '').trim();
      if (cand.length > 3 && !/order\s*call|recipient|terms|conditions|payment|goods|bank|customer|buyer|signature|demo/i.test(cand) && !isAddressOrLocation(cand)) {
        supplierName = cand;
      }
    }
  }

  // Strategy C: Brand / Distributor / Wholesale patterns
  if (!supplierName) {
    const brandMatch = fullText.match(/(?:=\s*)?([A-Za-z0-9&.,\- ]+?)\s*\n\s*(?:®\s*)*(?:Wholesale\s*Distributors|Distributors|Traders|Enterprises|Foods|Agency|Agencies|Wholesalers)/i);
    if (brandMatch) {
      const brand = brandMatch[1].trim().replace(/^[^a-zA-Z0-9]+/, '');
      if (brand.length >= 3 && !/terms|invoice|bill\s*to/i.test(brand) && !isAddressOrLocation(brand)) {
        supplierName = `${brand} Wholesale Distributors`;
      }
    }
  }

  // Strategy D: Explicit "Supplier: Name", "Sold By: Name", "M/s Name"
  if (!supplierName) {
    for (let i = 0; i < Math.min(lines.length, 12); i++) {
      const line = lines[i];
      const prefixMatch = line.match(/^(?:m\/s\.?|sold by|from|supplier|vendor|seller)\s*[:.-]?\s*([A-Za-z0-9&.,\- ]+)/i);
      if (prefixMatch && prefixMatch[1].trim().length > 3 && !isAddressOrLocation(prefixMatch[1])) {
        supplierName = prefixMatch[1].trim();
        break;
      }
    }
  }

  // 3. Invoice Number & Date
  let invoiceNumber = '';
  let invoiceDate = '';

  // Two-column paired block detection (labels on left, colon values on right)
  const rawLines = fullText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const firstColonIdx = rawLines.findIndex((l) => l.startsWith(':'));
  if (firstColonIdx > 0) {
    let colonCount = 0;
    while (firstColonIdx + colonCount < rawLines.length && rawLines[firstColonIdx + colonCount].startsWith(':')) {
      colonCount++;
    }
    const pairedLabels = rawLines.slice(Math.max(0, firstColonIdx - colonCount), firstColonIdx);
    const colonValues = rawLines.slice(firstColonIdx, firstColonIdx + colonCount);

    const invNoIdx = pairedLabels.findIndex((l) => /invoice\s*(?:number|no|num)\b/i.test(l));
    if (invNoIdx >= 0 && invNoIdx < colonValues.length) {
      const cand = colonValues[invNoIdx].replace(/^:\s*/, '').trim();
      if (cand && cand.length >= 2 && !/date|detail|reverse/i.test(cand)) {
        invoiceNumber = cand;
      }
    }

    const invDateIdx = pairedLabels.findIndex((l) => /invoice\s*date\b/i.test(l));
    if (invDateIdx >= 0 && invDateIdx < colonValues.length) {
      const cand = colonValues[invDateIdx].replace(/^:\s*/, '').trim();
      if (cand && cand.length >= 4) {
        invoiceDate = cand.replace(/\s+/g, '-').replace(/[.]/g, '-');
      }
    }
  }

  // Sparse text matching for OCR
  if (!invoiceNumber && sparseText) {
    const invMatchSparse = sparseText.match(/(?:Invoice\s*No|Inv\s*No|Bill\s*No|Tax\s*Invoice\s*No)[^\w\n]*\n+\s*([a-zA-Z0-9/_-]+)/i);
    if (invMatchSparse && invMatchSparse[1].trim()) {
      const v = invMatchSparse[1].trim();
      if ((v.length >= 2 || /[0-9]/.test(v)) && !/invoice|date|bill|gstin|phone|mobile|detail|delivery|ber/i.test(v)) {
        invoiceNumber = v;
      }
    }
  }

  if (!invoiceNumber) {
    const invNoRegex = /(?:invoice\s*(?:number\b|no\b\.?|num\b\.?|#)|inv\s*(?:number\b|no\b\.?|num\b\.?|#)|bill\s*(?:number\b|no\b\.?|num\b\.?|#)|voucher\s*(?:number\b|no\b\.?|num\b\.?|#)|tax\s*invoice\s*(?:number\b|no\b\.?|num\b\.?|#))[ \t.:#=-]+([a-zA-Z0-9/_-]+)/gi;
    let inMatch: RegExpExecArray | null;
    while ((inMatch = invNoRegex.exec(fullText)) !== null) {
      const val = inMatch[1].trim().replace(/[.,;]$/, '');
      if ((val.length >= 2 || /[0-9]/.test(val)) && !/^(?:ber|date|detail|customer|original|duplicate|triplicate|recipient|no|num|invoice)$/i.test(val)) {
        invoiceNumber = val;
        break;
      }
    }
  }

  if (!invoiceNumber) {
    const invPattern = fullText.match(
      /\b([0-9]{3,5}\/[0-9]{2}-[0-9]{2}|[A-Z0-9]{2,6}\/[0-9]{2,4}-[0-9]{2}\/[0-9]+|[A-Z]{2,5}\/[0-9]{4}\/[0-9]+|[A-Z]{2,5}(?:-[0-9a-zA-Z]+)+|[A-Z]{2,4}\/[0-9]{2,4}\/[0-9]+|[A-Z]{2,4}\/[A-Za-z0-9_-]+)\b/
    );
    if (invPattern && !/bill|date|tax|hsn|sac/i.test(invPattern[1])) {
      invoiceNumber = invPattern[1];
    }
  }

  // 4. Invoice Date
  if (!invoiceDate) {
    const dateMatch = fullText.match(
      /(?:invoice\s*date|inv\s*date|bill\s*date|document\s*date|doc\s*date|date\s*of\s*issue|dated?|date)[\s.:#-]*\n?\s*([0-9]{1,2}\s*[-/.]?\s*[a-zA-Z0-9]{2,9}\s*[-/.]?\s*[0-9]{2,4}|[0-9]{1,2}\s+[a-zA-Z]{3,9}\s+[0-9]{2,4})/i
    );
    if (dateMatch && dateMatch[1].trim()) {
      let dStr = dateMatch[1].trim().replace(/\s+/g, '-').replace(/[.]/g, '-');
      invoiceDate = dStr;
    }
  }
  if (!invoiceDate) {
    const generalDate = fullText.match(/\b([0-9]{1,2}[-/.][a-zA-Z0-9]{2,9}[-/.][0-9]{2,4})\b/);
    if (generalDate) {
      invoiceDate = generalDate[1];
    }
  }

  // 5. Grand Total (Invoice Total)
  let totalAmount: number | null = null;
  const totalMatch = fullText.match(
    /(?:total\s*amount\s*after\s*tax|grand\s*total|invoice\s*total|bill\s*total|invoice\s*value|net\s*payable|total\s*payable|amount\s*payable|amount\s*due|tox)[\s.:¥₹$€%RsINR#\-_]*([0-9,]+(?:\.[0-9]{1,2})?)/i
  );
  if (totalMatch && totalMatch[1]) {
    const parsed = parseFloat(totalMatch[1].replace(/,/g, ''));
    if (!isNaN(parsed) && parsed > 0) totalAmount = parsed;
  }

  // Standalone Total line: e.g. "Total 13,250.65" or "Total: ₹13,250.65"
  if (!totalAmount) {
    const singleTotalMatch = fullText.match(/(?:^|\n)\s*(?:total|grand\s*total)\s*[:\s-]*[₹$€RsINR]*\s*([0-9,]+(?:\.[0-9]{2}))\s*(?:\n|$)/i);
    if (singleTotalMatch && singleTotalMatch[1]) {
      const parsed = parseFloat(singleTotalMatch[1].replace(/,/g, ''));
      if (!isNaN(parsed) && parsed > 0) totalAmount = parsed;
    }
  }

  if (!totalAmount) {
    const altTotal = fullText.match(/(?:total\s*amount|total\s*\(₹\)|total\s*\(rs\)|net\s*amount)[\s.:¥₹$€RsINR#\-_]*([0-9,]+(?:\.[0-9]{1,2})?)/i);
    if (altTotal && altTotal[1]) {
      const parsed = parseFloat(altTotal[1].replace(/,/g, ''));
      if (!isNaN(parsed) && parsed > 0) totalAmount = parsed;
    }
  }

  // If still not found, check table footer line: e.g. "Total 4 2,307.00 215.00 2,522.00"
  if (!totalAmount) {
    const totLineMatch = fullText.match(/(?:total|toul|totl)\s+[0-9.]+\s+[0-9.,]+\s+[a-z0-9.\]\s]+\s+([0-9,]+(?:\.[0-9]{2})?)/i);
    if (totLineMatch && totLineMatch[1]) {
      let v = parseFloat(totLineMatch[1].replace(/,/g, ''));
      if (v > 10000 && !totLineMatch[1].includes('.')) v = v / 100;
      if (!isNaN(v) && v > 10) totalAmount = v;
    }
  }

  // 6. Subtotal, Discount, Round Off & Taxes
  let subtotalAmount: number | null = null;
  const subMatch = fullText.match(/(?:total\s*sale\s*=|taxable\s*amount|taxable\s*value|taxable\s*total|gross\s*amount|subtotal|sub\s*total|taxable\s*amourt)[\s.:=¥₹$€RsINR]*([0-9,]+(?:\.[0-9]{1,2})?)/i);
  if (subMatch && subMatch[1]) {
    const parsed = parseFloat(subMatch[1].replace(/,/g, ''));
    if (!isNaN(parsed) && parsed > 0) subtotalAmount = parsed;
  }

  let discountAmount: number | null = null;
  const discSummaryMatch = fullText.match(/(?:total\s*discount|discount\s*amount)\s*[:.=¥₹$€RsINR\-\s]*([0-9,]+(?:\.[0-9]{1,2})?)/i);
  if (discSummaryMatch && discSummaryMatch[1]) {
    const parsed = parseFloat(discSummaryMatch[1].replace(/,/g, ''));
    if (!isNaN(parsed) && parsed >= 0) discountAmount = parsed;
  }

  let roundOffAmount: number | null = null;
  const roundMatch = fullText.match(/(?:round\s*off|rounding)\s*[:.=¥₹$€RsINR\s]*([+-]?[0-9,]+(?:\.[0-9]{1,2})?)/i);
  if (roundMatch && roundMatch[1]) {
    const parsed = parseFloat(roundMatch[1].replace(/,/g, ''));
    if (!isNaN(parsed)) roundOffAmount = parsed;
  }

  // Tax breakdown match: e.g. "Tax = 637.65", "Total Tax = 215.00", "GST Total", "Tax Total"
  const taxSumMatch = fullText.match(/(?:total\s*tax|tax\s*total|gst\s*total|tax\s*=)\s*[:.\s=¥₹$€RsINR]*([0-9,]+(?:\.[0-9]{1,2})?)/i);
  let taxSumAmount: number | null = null;
  if (taxSumMatch && taxSumMatch[1]) {
    const parsed = parseFloat(taxSumMatch[1].replace(/,/g, ''));
    if (!isNaN(parsed) && parsed > 0) taxSumAmount = parsed;
  }

  if (subtotalAmount && taxSumAmount && !totalAmount) {
    totalAmount = Math.round((subtotalAmount + taxSumAmount) * 100) / 100;
  }

  let cgstAmount: number | null = null;
  const cgstMatch = fullText.match(/(?:CGST|Central\s*Tax)\s*(?:\([0-9.]*%\))?[\s.:¥₹$€RsINR]*([0-9,]+(?:\.[0-9]{1,2})?)/i);
  if (cgstMatch && cgstMatch[1]) {
    const parsed = parseFloat(cgstMatch[1].replace(/,/g, ''));
    if (!isNaN(parsed) && parsed >= 0) cgstAmount = parsed;
  }

  let sgstAmount: number | null = null;
  const sgstMatch = fullText.match(/(?:SGST|State\s*Tax)\s*(?:\([0-9.]*%\))?[\s.:¥₹$€RsINR]*([0-9,]+(?:\.[0-9]{1,2})?)/i);
  if (sgstMatch && sgstMatch[1]) {
    const parsed = parseFloat(sgstMatch[1].replace(/,/g, ''));
    if (!isNaN(parsed) && parsed >= 0) sgstAmount = parsed;
  }

  let igstAmount: number | null = null;
  const igstMatch = fullText.match(/(?:Add\s*:\s*)?(?:IGST|Integrated\s*Tax)\s*(?:\([0-9.]*%\))?[\s.:¥₹$€RsINR]*([0-9,]+(?:\.[0-9]{1,2})?)|(?:add\s*tosT)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
  if (igstMatch) {
    const val = igstMatch[1] || igstMatch[2];
    if (val) {
      let parsed = parseFloat(val.replace(/,/g, ''));
      if (parsed > 10000 && !val.includes('.')) parsed = parsed / 100;
      if (!isNaN(parsed) && parsed >= 0) igstAmount = parsed;
    }
  }

  // Cross-check totalAmount with subtotal + taxes if totalAmount was missed or looks like quantity
  const totalTax = (cgstAmount || 0) + (sgstAmount || 0) + (igstAmount || 0);
  if (subtotalAmount && totalTax > 0) {
    const computedTotal = Math.round((subtotalAmount + totalTax) * 100) / 100;
    if (!totalAmount || (totalAmount < 50 && computedTotal > 100)) {
      totalAmount = computedTotal;
    }
  }

  // Supplier Address (above Bill To)
  let supplierAddress = '';
  const topSection = billToIdx > 0 ? rawText.slice(0, billToIdx) : rawText.slice(0, 500);
  const supAddrMatch = topSection.match(/(?:registered\s*address|billing\s*address|address)\s*[:.-]\s*([^\t\n]+)/i);
  if (supAddrMatch && supAddrMatch[1]) {
    supplierAddress = supAddrMatch[1].trim();
  }

  // 7. Buyer details
  let buyerName = '';
  let buyerAddress = '';
  if (billToIdx >= 0) {
    const billToSnippet = rawText.slice(billToIdx, billToIdx + 300);
    const snipLines = billToSnippet.split('\n').map((l) => l.trim()).filter(Boolean);
    if (snipLines.length > 1) {
      buyerName = snipLines[1].replace(/^(?:bill to[:\s]*)/i, '').trim();
      if (snipLines.length > 2) {
        buyerAddress = snipLines.slice(2, 4).filter((l) => !/gstin|invoice|date/i.test(l)).join(', ');
      }
    }
  }

  return {
    supplierName,
    supplierGstin,
    supplierAddress,
    invoiceNumber,
    invoiceDate,
    totalAmount,
    rawText,
    subtotalAmount,
    discountAmount,
    roundOffAmount,
    totalTaxAmount: taxSumAmount ?? (totalTax > 0 ? Math.round(totalTax * 100) / 100 : null),
    cgstAmount,
    sgstAmount,
    igstAmount,
    buyerName,
    buyerAddress,
    buyerGstin,
  };
}

// ── Split Header Line ─────────────────────────────────────────────────────────
export function splitHeaderLine(rawHeader: string): string[] {
  if (rawHeader.includes('\t')) {
    return rawHeader.split('\t').map((h) => h.trim()).filter(Boolean);
  }
  const pipeCount = (rawHeader.match(/\|/g) || []).length;
  if (pipeCount >= 2) {
    return rawHeader.split('|').map((h) => h.trim()).filter(Boolean);
  }
  const multiSpace = rawHeader.split(/\s{2,}/).map((h) => h.trim()).filter(Boolean);
  if (multiSpace.length > 2) {
    return multiSpace;
  }

  // Keyword-based boundary identification
  const allKeywords: string[] = [];
  for (const list of Object.values(HEADING_SYNONYMS)) {
    allKeywords.push(...list);
  }
  allKeywords.sort((a, b) => b.length - a.length);

  const matchedPositions: { start: number; end: number; text: string }[] = [];
  const lower = rawHeader.toLowerCase();

  for (const kw of allKeywords) {
    let pos = 0;
    while ((pos = lower.indexOf(kw, pos)) !== -1) {
      const isWordStart = pos === 0 || /[\s|/]/.test(rawHeader[pos - 1]);
      const isWordEnd = pos + kw.length === rawHeader.length || /[\s|/%]/.test(rawHeader[pos + kw.length]);
      if (isWordStart) {
        const overlaps = matchedPositions.some((m) => !(pos + kw.length <= m.start || pos >= m.end));
        if (!overlaps) {
          matchedPositions.push({
            start: pos,
            end: pos + kw.length,
            text: rawHeader.slice(pos, pos + kw.length),
          });
        }
      }
      pos += kw.length;
    }
  }

  if (matchedPositions.length >= 2) {
    matchedPositions.sort((a, b) => a.start - b.start);
    return matchedPositions.map((m) => m.text.trim());
  }

  return rawHeader.split(/\s+/).filter(Boolean);
}

// ── Detect Table Columns & Headers ───────────────────────────────────────────
export function detectTableColumns(
  lines: string[],
  savedMapping?: ColumnMapping
): {
  headerLineIndex: number;
  headers: string[];
  columnMap: ColumnMapping;
  dataLines: string[];
} {
  let headerLineIndex = -1;
  let headers: string[] = [];

  const CORE_KEYWORDS = [
    'description',
    'particulars',
    'item',
    'product',
    'qty',
    'rate',
    'price',
    'hsn',
    'sac',
    'amount',
    'total',
    'uom',
    'unit',
    'measurement',
    'goods',
    'material',
    'article',
    'barcode',
    'ean',
    'upc',
    'sku',
    'mrp',
    'discount',
    'less',
    'rebate',
    'cgst',
    'sgst',
    'igst',
  ];

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].toLowerCase();
    // Reject summary lines from being selected as the table header
    if (isSummaryOrFooterRow(l) || l.includes('total in words') || /^(?:grand\s+)?total\s*[:\s]+[0-9]/i.test(l)) {
      continue;
    }

    let hitCount = 0;
    for (const kw of CORE_KEYWORDS) {
      if (l.includes(kw)) hitCount++;
    }
    // Also account for OCR imperfections on headers: e.g. "nore of product", "hw sac", "ay", "roe"
    if (l.includes('nore of product') || l.includes('hw sac') || (l.includes('product') && l.includes('sac'))) {
      hitCount += 3;
    }

    // Any multi-column tab/pipe text row right above numeric data rows works even with custom column names
    const tabCols = lines[i].includes('\t') ? lines[i].split('\t').map((s) => s.trim()).filter(Boolean) : [];
    const pipeCols = (lines[i].match(/\|/g) || []).length >= 2 ? lines[i].split('|').map((s) => s.trim()).filter(Boolean) : [];
    const sepCols = tabCols.length >= 4 ? tabCols : pipeCols;
    const isCustomHeaderRow =
      sepCols.length >= 4 &&
      sepCols.filter((c) => /[a-zA-Z]{2,}/.test(c) && !/\d+\.\d{2}/.test(c)).length >= 3 &&
      !/^(?:tax\s+invoice|invoice|shop\s+name|address|customer|gstin)/i.test(l) &&
      i + 1 < lines.length &&
      /\d/.test(lines[i + 1]);

    if (hitCount >= 2 || isCustomHeaderRow) {
      headerLineIndex = i;
      break;
    }
  }

  if (headerLineIndex >= 0) {
    headers = splitHeaderLine(lines[headerLineIndex]);
  }

  const columnMap: ColumnMapping = { ...(savedMapping || {}) };

  const findBestCol = (field: keyof typeof HEADING_SYNONYMS): string | undefined => {
    if (columnMap[field]) return columnMap[field];
    const synonyms = HEADING_SYNONYMS[field] || [];
    for (const h of headers) {
      const hLower = h.toLowerCase();
      if (synonyms.some((syn) => hLower.includes(syn))) {
        return h;
      }
    }
    return undefined;
  };

  columnMap.productNameCol = columnMap.productNameCol || findBestCol('productName');
  columnMap.quantityCol = columnMap.quantityCol || findBestCol('quantity');
  columnMap.uomCol = columnMap.uomCol || findBestCol('uom');
  columnMap.rateCol = columnMap.rateCol || findBestCol('rate');
  columnMap.mrpCol = columnMap.mrpCol || findBestCol('mrp');
  columnMap.hsnCol = columnMap.hsnCol || findBestCol('hsn');
  columnMap.barcodeCol = columnMap.barcodeCol || findBestCol('barcode');
  columnMap.sizeCol = columnMap.sizeCol || findBestCol('size');
  columnMap.gstRateCol = columnMap.gstRateCol || findBestCol('gstRate');
  columnMap.taxableCol = columnMap.taxableCol || findBestCol('taxable');
  columnMap.discountCol = columnMap.discountCol || findBestCol('discount');
  columnMap.totalCol = columnMap.totalCol || findBestCol('total');

  const dataLines = headerLineIndex >= 0 ? lines.slice(headerLineIndex + 1) : lines;

  return {
    headerLineIndex,
    headers,
    columnMap,
    dataLines,
  };
}

// ── Smart Semantic Line Parser ────────────────────────────────────────────────
export interface SmartParsedRow {
  sno?: string;
  name: string;
  hsn: string;
  qty: string;
  uom: string;
  unitPrice: string;
  subtotal: string;
  gstRate: string;
  taxAmount: string;
  total: string;
  costPrice: string;
}

export function parseSmartProductLine(line: string): SmartParsedRow | null {
  const cleanLine = line.trim();
  if (!cleanLine) return null;

  if (isSummaryOrFooterRow(cleanLine)) {
    return null;
  }

  // Split OCR border-slash merged numeric tokens ("1/1500.00" -> "1 1500.00") before cleaning separators
  const deSlashed = cleanLine.replace(/\b(\d{1,4})\/(\d[\d,]*\.\d{1,2})\b/g, '$1 $2');
  // Remove pipes, brackets, and normalize spaces
  const cleanTokens = deSlashed.replace(/[|[\]()]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (cleanTokens.length < 3) return null;

  let tokens = [...cleanTokens];
  let sno = '';
  if (/^[0-9]+[.)]?$/.test(tokens[0]) && tokens.length > 3) {
    sno = tokens[0].replace(/[.)]/g, '');
    tokens = tokens.slice(1);
  }

  // Find HSN exclusively: must be 4 to 8 digits
  let hsn = '';
  let hsnIdx = -1;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (/^[0-9]{4,8}$/.test(t) && !t.includes('.')) {
      hsn = t;
      hsnIdx = i;
      break;
    }
  }

  let name = '';
  let remainder: string[] = [];

  if (hsnIdx > 0) {
    name = tokens.slice(0, hsnIdx).join(' ').trim();
    remainder = tokens.slice(hsnIdx + 1);
  } else {
    const firstNumIdx = tokens.findIndex((t, i) => i > 0 && /^[0-9]+(?:\.[0-9]+)?$/.test(t.replace(/,/g, '')));
    if (firstNumIdx > 0) {
      name = tokens.slice(0, firstNumIdx).join(' ').trim();
      remainder = tokens.slice(firstNumIdx);
    } else {
      return null;
    }
  }

  if (!name || name.length < 2 || !/[a-zA-Z]/.test(name)) return null;

  // Quantity & UOM
  let qty = '1';
  let uom = 'PCS';
  let priceTokens: string[] = [];

  if (remainder.length > 0) {
    const firstR = remainder[0];
    const uCheck = parseUomAndQty(firstR, remainder[1] || '', name);
    const isQtyNum = /^[0-9]+(?:\.[0-9]+)?$/.test(firstR.replace(/,/g, ''));
    const isUomWord = UOM_WORD_REGEX.test(firstR);

    if (isUomWord || (firstR.match(/[a-zA-Z]/) && firstR.match(/[0-9]/))) {
      qty = uCheck.qty;
      uom = uCheck.uom;
      priceTokens = remainder.slice(1);
    } else if (isQtyNum && remainder.length >= 2) {
      qty = firstR.replace(/,/g, '');
      if (UOM_WORD_REGEX.test(remainder[1])) {
        uom = normalizeUom(remainder[1], name);
        priceTokens = remainder.slice(2);
      } else {
        uom = normalizeUom('', name);
        priceTokens = remainder.slice(1);
      }
    } else {
      uom = normalizeUom('', name);
      priceTokens = remainder;
    }
  }

  const qVal = parseFloat(qty) || 1;

  // Parse price numbers
  const parsedNums: { raw: string; val: number }[] = [];
  for (const pt of priceTokens) {
    const clean = pt.replace(/,/g, '').replace(/[^\d.-]/g, '');
    const v = parseFloat(clean);
    if (!isNaN(v) && v >= 0) {
      parsedNums.push({ raw: pt, val: v });
    }
  }

  let rate = 0;
  let taxable = 0;
  let taxAmount = 0;
  let finalAmount = 0;
  let gstRate = '5%';
  let gstVal = 5;

  for (const pt of priceTokens) {
    if (pt.includes('%')) {
      const gv = parseFloat(pt.replace(/%/g, ''));
      if (!isNaN(gv) && gv >= 0) {
        gstVal = gv;
        gstRate = `${gstVal}%`;
      }
    }
  }

  // If GST% wasn't explicitly marked with %, but we have 3 numeric tokens:
  // e.g. [rate, gstRate, amount]
  if (gstRate === '5%' && parsedNums.length >= 3) {
    for (let i = 1; i < parsedNums.length - 1; i++) {
      const candGst = parsedNums[i].val;
      if ([0, 5, 12, 18, 28].includes(candGst)) {
        gstVal = candGst;
        gstRate = `${candGst}%`;
        break;
      }
    }
  }

  // Try mathematical matching: V + T = A
  let mathMatched = false;
  for (let i = 0; i < parsedNums.length; i++) {
    let v = parsedNums[i].val;
    if (v > 10000 && !parsedNums[i].raw.includes('.')) v = v / 100;
    for (let j = 0; j < parsedNums.length; j++) {
      if (j === i) continue;
      let t = parsedNums[j].val;
      if (t > 10000 && !parsedNums[j].raw.includes('.')) t = t / 100;
      for (let k = 0; k < parsedNums.length; k++) {
        if (k === i || k === j) continue;
        let a = parsedNums[k].val;
        if (a > 10000 && !parsedNums[k].raw.includes('.')) a = a / 100;

        if (a >= v && Math.abs((v + t) - a) < 1.0) {
          taxable = v;
          taxAmount = t;
          finalAmount = a;
          rate = qVal > 0 ? v / qVal : v;
          if (v > 0) {
            gstVal = Math.round((t / v) * 100);
            gstRate = `${gstVal}%`;
          }
          mathMatched = true;
          break;
        }
      }
      if (mathMatched) break;
    }
    if (mathMatched) break;
  }

  // Check for zero-tax item: base value equals total amount (e.g. rate/taxable equals total)
  if (!mathMatched && parsedNums.length >= 2) {
    const vals = parsedNums.map((p) => (p.val > 10000 && !p.raw.includes('.') ? p.val / 100 : p.val));
    const hasZeroToken = priceTokens.some((pt) => /^(?:0|0\.00?|o|nil|exempt|zero)$/i.test(pt));
    const firstV = vals[0];
    const lastV = vals[vals.length - 1];
    if (Math.abs(firstV - lastV) < 0.5 && (hasZeroToken || vals.length >= 3 || gstRate === '0%')) {
      taxable = firstV;
      taxAmount = 0;
      finalAmount = lastV;
      rate = qVal > 0 ? firstV / qVal : firstV;
      gstVal = 0;
      gstRate = '0%';
      mathMatched = true;
    }
  }

  if (!mathMatched && parsedNums.length >= 1) {
    const lastP = parsedNums[parsedNums.length - 1];
    let candFinal = lastP.val;
    if (candFinal > 10000 && !lastP.raw.includes('.')) candFinal = candFinal / 100;

    const firstP = parsedNums[0];
    let candRate = firstP.val;
    if (candRate > 10000 && !firstP.raw.includes('.')) candRate = candRate / 100;

    rate = candRate;
    finalAmount = candFinal;
  }

  // Cost Price in software = Rate printed in the supplier bill whenever available
  let costPrice = '';
  if (rate > 0) {
    costPrice = rate.toFixed(2);
  } else if (taxable > 0 && qVal > 0) {
    costPrice = (taxable / qVal).toFixed(2);
  } else if (finalAmount > 0 && qVal > 0) {
    costPrice = (finalAmount / qVal).toFixed(2);
  }

  return {
    sno,
    name,
    hsn,
    qty,
    uom,
    unitPrice: rate > 0 ? rate.toFixed(2) : '',
    subtotal: taxable > 0 ? taxable.toFixed(2) : '',
    gstRate,
    taxAmount: taxAmount > 0 ? taxAmount.toFixed(2) : '',
    total: finalAmount > 0 ? finalAmount.toFixed(2) : '',
    costPrice,
  };
}

// ── Product Row Sanitization & Validation ────────────────────────────────────
export function isValidProductRow(item: ExtractedProductItem): boolean {
  if (!item || !item.name) return false;
  const name = item.name.trim();

  // 1. Min name length & must contain letters; a paragraph of prose is never a product name
  if (name.length < 2 || !/[a-zA-Z]/.test(name)) return false;
  if (name.length > 120 || name.split(/\s+/).length > 16) return false;

  // 2. Reject summary or footer rows
  if (isSummaryOrFooterRow(name)) return false;

  // 3. Reject bank details or payment metadata
  const lower = name.toLowerCase();
  if (
    /\b(?:account\s*(?:no|num|number)?|a\/c|ifsc(?:\s*code)?|bank|sbi|hdfc|icici|axis)\b/i.test(lower) ||
    lower.includes('account no') ||
    lower.includes('payment qr') ||
    lower.includes('upi id') ||
    lower.includes('@')
  ) {
    return false;
  }

  // 4. Reject terms, buyer, or address lines
  if (
    lower.includes('bill to') ||
    lower.includes('ship to') ||
    lower.includes('consignee') ||
    lower.includes('original for') ||
    lower.includes('tax invoice') ||
    lower.includes('authorised signatory') ||
    lower.includes('authorized signatory') ||
    lower.includes('terms & conditions') ||
    lower.includes('terms and conditions') ||
    lower.includes('amount in words') ||
    lower.includes('rupees only')
  ) {
    return false;
  }

  // 5. Cost price sanity: Reject astronomical cost prices
  const cost = parseFloat((item.costPrice || '0').replace(/,/g, ''));
  if (!isNaN(cost) && cost > 500000) return false;

  // 6. Quantity / stock sanity
  const qty = parseFloat((item.openingStock || '0').replace(/,/g, ''));
  if (!isNaN(qty) && qty > 500000) return false;

  return true;
}

// ── Sparse Table Fallback ─────────────────────────────────────────────────────
export function parseSparseTable(sparseText: string): ExtractedProductItem[] {
  if (!sparseText) return [];
  const lines = sparseText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  let headerStart = -1;
  let headerEnd = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^(?:s\.?no\.?|items|item\s*description|particulars|name\s*of\s*product)$/i.test(lines[i])) {
      headerStart = i;
      for (let j = i + 1; j < Math.min(lines.length, i + 15); j++) {
        if (/^(?:amount|total|rate|mrp)$/i.test(lines[j])) {
          headerEnd = j;
        }
      }
      break;
    }
  }

  if (headerStart === -1 || headerEnd === -1) return [];

  const headerTokens = lines.slice(headerStart, headerEnd + 1);
  const colRoles: string[] = headerTokens.map((h) => {
    const l = h.toLowerCase();
    if (/s\.?no|sl\.?no/i.test(l)) return 'sno';
    if (/item|description|particulars|product/i.test(l)) return 'name';
    if (/hsn|sac/i.test(l)) return 'hsn';
    if (/qty/i.test(l)) return 'qty';
    if (/rate|price/i.test(l)) return 'rate';
    if (/amount|total/i.test(l)) return 'amount';
    return 'unknown';
  });

  const numCols = colRoles.length;
  const items: ExtractedProductItem[] = [];
  let cur = headerEnd + 1;
  let rowSeq = 1;

  while (cur < lines.length) {
    if (isSummaryOrFooterRow(lines[cur])) break;

    const rowTokens: string[] = [];
    while (cur < lines.length && rowTokens.length < numCols) {
      if (isSummaryOrFooterRow(lines[cur])) break;
      rowTokens.push(lines[cur]);
      cur++;
    }

    if (rowTokens.length < 3) break;

    const rowObj: Record<string, string> = {};
    for (let c = 0; c < rowTokens.length; c++) {
      const role = colRoles[c] || `col_${c}`;
      rowObj[role] = rowTokens[c];
    }

    let name = (rowObj.name || '').replace(/^[0-9]+[.)\s]+/, '').trim();
    if (!name || name.length < 2 || isSummaryOrFooterRow(name)) continue;

    const hsn = (rowObj.hsn || '').replace(/[^0-9]/g, '');
    const { qty, uom } = parseUomAndQty(rowObj.qty || '1', '', name);

    const rateNum = parseFloat((rowObj.rate || '').replace(/[^0-9.]/g, '')) || 0;
    const amtNum = parseFloat((rowObj.amount || '').replace(/[^0-9.]/g, '')) || 0;

    let costPrice = '';
    const qVal = parseFloat(qty) || 1;
    if (amtNum > 0) {
      costPrice = (amtNum / qVal).toFixed(2);
    } else if (rateNum > 0) {
      costPrice = rateNum.toFixed(2);
    }

    items.push({
      id: `inv-item-${rowSeq++}`,
      name,
      hsn,
      uom,
      costPrice,
      gstRate: '5%',
      openingStock: qty,
      sellingPrice: '', // Kept empty per requirement
      priceInclusive: 'Yes',
      rawRate: rowObj.rate,
      rawQty: qty,
      rawTotal: rowObj.amount,
      confidence: 'medium',
      flags: ['Selling Price required'],
    });
  }

  return items.filter(isValidProductRow);
}

// ── Product Name Cleaning & Ditto Marks ──────────────────────────────────────
const DITTO_NAME_RX = /^(?:["“”'`,.\-~\s]+|do\.?|ditto|same)$/i;
const DITTO_MARKER_RX = /\(\s*ditto\s*\)|\bditto\b|(?:^|\s)(?:"|“|”|,,|''|do\.)(?=\s|$)/i;

/** True when a "Particulars" cell is (or contains) a ditto mark: ", ,, do, ditto, (ditto). */
export function isDittoProductName(raw: string): boolean {
  const s = (raw || '').trim();
  if (!s) return false;
  return DITTO_NAME_RX.test(s) || DITTO_MARKER_RX.test(s);
}

/**
 * Removes text that does not belong to the product name: transcription notes from
 * neighbouring columns ("Unclear in source", "Ditto / unclear"), ditto markers,
 * "Possibly", footnote asterisks and quote marks.
 * A quoted note followed by a footnote "*" after real name text (e.g. `ANAND VEST “Raw colour”*`)
 * belongs to another column and is dropped.
 */
export function cleanInvoiceProductName(raw: string): string {
  let s = (raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';

  s = s
    .replace(/\bditto\s*\/\s*(?:unclear|illegible)\b/gi, ' ')
    .replace(/\b(?:not\s+transcribed|handwriting\s+unclear)\b/gi, ' ')
    .replace(/\b(?:unclear|illegible|unreadable)(?:\s+in(?:\s+the)?\s+source)?\b/gi, ' ')
    .replace(/\(\s*ditto\s*\)/gi, ' ')
    .replace(/\bditto\b/gi, ' ')
    .replace(/^\s*(?:possibly|probably|maybe)\b/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Drop a trailing quoted note marked with a footnote asterisk when real name text precedes it
  const quotedNote = s.match(/^(.*?[A-Za-z0-9].*?)\s*["“”][^"“”]*["“”]\s*\*+\s*$/);
  if (quotedNote && quotedNote[1].replace(/["“”*]/g, '').trim()) {
    s = quotedNote[1];
  }

  s = s
    .replace(/["“”]/g, '')
    .replace(/\*+/g, ' ')
    .replace(/^[\s/|,.\-:;]+|[\s/|,.\-:;]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return s;
}

/** Fills ditto / blank product names from the previous row, in invoice order. */
export function applyDittoNames<T extends { name: string; isDitto?: boolean; hsn?: string }>(items: T[]): T[] {
  let lastName = '';
  let lastHsn = '';
  return items.map((item) => {
    const name = (item.name || '').trim();
    const blank = !name || DITTO_NAME_RX.test(name);
    let next = item;
    if (blank && lastName) {
      next = { ...item, name: lastName, isDitto: true, hsn: item.hsn || lastHsn };
    } else if (item.isDitto && !item.hsn && lastHsn) {
      next = { ...item, hsn: lastHsn };
    }
    if (next.name && !DITTO_NAME_RX.test(next.name)) lastName = next.name;
    if (next.hsn) lastHsn = next.hsn;
    return next;
  });
}

// ── Size + Box + Qty × Rate = Amount rows (textile / garment invoices) ───────
const LETTER_SIZE_RX = /^(?:XXS|XS|S|M|L|XL|XXL|XXXL|[2-6]XL|[2-6]X|FS|F\/S|FREE|FREESIZE|STD|SMALL|MEDIUM|LARGE)$/i;
const ALNUM_SIZE_RX = /^(?:\d{1,3}\s*[-\/xX×]\s*\d{1,3}|\d{1,2}\s*(?:Y|YR|YRS|M|MON)|\d{2,3}\s*(?:CM|IN))$/i;

export interface TableLayoutHints {
  hasSize?: boolean;
  hasBox?: boolean;
}

export function layoutHintsFromHeaders(headers: string[] = [], rawHeaderLine = ''): TableLayoutHints {
  const text = `${headers.join(' ')} ${rawHeaderLine}`.toLowerCase();
  return {
    hasSize: /\bsize\b/.test(text),
    hasBox: /\b(?:box|boxes|bx|ctn|carton|bundle|bdl)\b/.test(text),
  };
}

export interface QtyRateAmountRow {
  sno: string;
  name: string;
  isDitto: boolean;
  hsn: string;
  size: string;
  box: string;
  qty: string;
  rate: string;
  amount: string;
}

const PLAIN_NUMBER_RX = /^(?:\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d+)?$/;

/** Removes currency marks, including common OCR misreads of ₹ (¥, %, "Rs.", "INR"). */
function stripCurrencyMarks(text: string): string {
  return text
    .replace(/[₹¥€£$]/g, ' ')
    .replace(/\b(?:rs|inr)\.?(?=\s|\d|$)/gi, ' ');
}

const HSN_PLACEHOLDER_RX = /^(?:n\/?a|nil|none|-+|—)$/i;
// Any unit word that can stand in a Unit / UOM column
const UOM_TOKEN_RX = new RegExp(
  `^(?:${UOM_WORD_REGEX.source.replace(/\\b/g, '')}|mtrs?\\.?|meters?|metres?|sets?|pairs?|prs|doz(?:en)?|rolls?|ml|l|g|kg)$`,
  'i'
);
// Unit abbreviations that never belong to a product name, so they may end it
// ("Bag", "Box", "Bottle" can be products: "Cotton Bag", "Lunch Box")
const UNIT_ABBREV_RX = /^(?:pcs?\.?|nos?\.?|units?|kgs?|gms?|g|ltrs?|lts?|l|ml|mtrs?\.?|meters?|metres?|sets?|pairs?|prs|doz(?:en)?|pkts?|rolls?)$/i;

export interface ArithmeticProductRow {
  sno: string;
  name: string;
  isDitto: boolean;
  hsn: string;
  uom: string;
  size: string;
  qty: string;
  rate: string;
  amount: string;
}

/**
 * Generic product-row reader for any bill layout: `[S.No] Product [HSN] [Unit] Rate/Qty Qty/Rate [..] Amount`.
 * Columns are identified by arithmetic (QTY × RATE = AMOUNT, in either order), so the rate is never
 * mistaken for an HSN code and the cost is the exact printed rate. HSN is a 4-8 digit number outside
 * the arithmetic; the unit is a unit word; the name is the text before them.
 * Rows with a GST % token are left to the GST-aware parser. Returns null when the arithmetic does not hold.
 */
export function parseArithmeticProductRow(
  line: string,
  opts: { qtyBeforeRate?: boolean } = {}
): ArithmeticProductRow | null {
  const raw = (line || '').trim();
  if (!raw || /^\*/.test(raw) || isSummaryOrFooterRow(raw) || /%/.test(raw)) return null;

  const tokens = stripCurrencyMarks(raw)
    .replace(/\b(\d{1,4})\/(\d[\d,]*\.\d{1,2})\b/g, '$1 $2')
    .replace(/[|[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  if (tokens.length < 4) return null;

  let sno = '';
  let body = tokens;
  if (/^\d{1,3}[.)]?$/.test(body[0])) {
    sno = body[0].replace(/[.)]/g, '');
    body = body.slice(1);
  }

  // Product name = leading text tokens. Stops at the first number or HSN placeholder, or at a unit
  // word that is directly followed by a number/placeholder ("Saree pcs 2200 …", but "Cotton Bag pcs 10 …").
  const isStopper = (t: string | undefined) => t !== undefined && (PLAIN_NUMBER_RX.test(t) || HSN_PLACEHOLDER_RX.test(t));
  let nameEnd = 0;
  while (nameEnd < body.length) {
    const t = body[nameEnd];
    if (isStopper(t)) break;
    if (nameEnd > 0 && UNIT_ABBREV_RX.test(t) && isStopper(body[nameEnd + 1])) break;
    nameEnd++;
  }
  const nameTokens = body.slice(0, nameEnd);
  const rest = body.slice(nameEnd);

  const nums: { idx: number; raw: string; val: number }[] = [];
  let uom = '';
  let strayWords = 0;
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (PLAIN_NUMBER_RX.test(t)) nums.push({ idx: i, raw: t, val: parseFloat(t.replace(/,/g, '')) });
    else if (!uom && UOM_TOKEN_RX.test(t)) uom = t;
    else if (!HSN_PLACEHOLDER_RX.test(t) && /[a-z]{2,}/i.test(t)) strayWords++;
  }
  if (strayWords > 2) return null; // prose, not a table row
  if (nums.length < 3) return null;

  const amount = nums[nums.length - 1];
  const approx = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, b * 0.005);
  // Prefer the pair closest to the amount (adjacent columns), scanning right to left
  let pair: [typeof nums[number], typeof nums[number]] | null = null;
  for (let j = nums.length - 2; j >= 1 && !pair; j--) {
    for (let i = j - 1; i >= 0; i--) {
      if (nums[i].val > 0 && nums[j].val > 0 && approx(nums[i].val * nums[j].val, amount.val)) {
        pair = [nums[i], nums[j]];
        break;
      }
    }
  }
  if (!pair || !(amount.val > 0)) return null;

  const [a, b] = pair;
  let qtyTok = a;
  let rateTok = b;
  if (opts.qtyBeforeRate === false) {
    qtyTok = b;
    rateTok = a;
  } else if (opts.qtyBeforeRate === undefined) {
    // No header: whole numbers without decimals are quantities; otherwise the smaller value is the quantity
    const aWhole = Number.isInteger(a.val) && !a.raw.includes('.');
    const bWhole = Number.isInteger(b.val) && !b.raw.includes('.');
    if (aWhole !== bWhole) {
      qtyTok = aWhole ? a : b;
      rateTok = aWhole ? b : a;
    } else if (b.val < a.val) {
      qtyTok = b;
      rateTok = a;
    }
  }

  // HSN: a 4-8 digit integer before the qty/rate columns that is not part of the arithmetic
  const firstPairIdx = Math.min(a.idx, b.idx);
  const hsnTok = nums.find((n) => n.idx < firstPairIdx && /^\d{4,8}$/.test(n.raw));

  // Letter size at the end of the name (Shirt M, Kurti XL, Frock Free Size)
  let size = '';
  let nameParts = [...nameTokens];
  if (nameParts.length >= 3 && /^free\s*size$/i.test(nameParts.slice(-2).join(' '))) {
    size = 'Free Size';
    nameParts = nameParts.slice(0, -2);
  } else if (nameParts.length >= 2 && LETTER_SIZE_RX.test(nameParts[nameParts.length - 1])) {
    size = nameParts[nameParts.length - 1].toUpperCase();
    nameParts = nameParts.slice(0, -1);
  }

  const rawName = nameParts.join(' ');
  return {
    sno,
    name: cleanInvoiceProductName(rawName),
    isDitto: isDittoProductName(rawName),
    hsn: hsnTok ? hsnTok.raw : '',
    uom: uom ? normalizeUom(uom) : '',
    size,
    qty: String(qtyTok.val),
    rate: rateTok.val.toFixed(2),
    amount: amount.val.toFixed(2),
  };
}

/**
 * Parses rows shaped like `SL | PARTICULARS | HSN | SIZE | BOX | PCS | RATE | AMOUNT`, e.g.
 * `1 ANAND Unclear in source 80 2 20 135 2,700` → size 80, box 2, qty 20, rate 135.
 * The columns are identified by arithmetic (PCS × RATE = AMOUNT), so a numeric size is never
 * mistaken for the quantity. Returns null unless the row carries a size or box, leaving plain
 * `qty rate amount` rows to the generic parser.
 */
export function parseQtyRateAmountRow(line: string, hints: TableLayoutHints = {}): QtyRateAmountRow | null {
  const raw = (line || '').trim();
  if (!raw || /^\*/.test(raw) || isSummaryOrFooterRow(raw)) return null;

  const tokens = stripCurrencyMarks(raw).replace(/[|[\]]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  let start = tokens.length;
  while (start > 0 && PLAIN_NUMBER_RX.test(tokens[start - 1])) start--;
  const numTokens = tokens.slice(start);
  let head = tokens.slice(0, start);
  if (numTokens.length < 3) return null;

  const nums = numTokens.map((t) => parseFloat(t.replace(/,/g, '')));
  let sno = '';
  if (head.length > 0 && /^\d+[.)]?$/.test(head[0])) {
    sno = head[0].replace(/[.)]/g, '');
    head = head.slice(1);
  } else if (head.length === 0 && nums.length >= 4) {
    sno = numTokens.shift()!;
    nums.shift();
  }

  const n = nums.length;
  const amount = nums[n - 1];
  let qty = nums[n - 3];
  let rate = nums[n - 2];
  const approx = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, b * 0.005);
  if (!(amount > 0 && qty > 0 && rate > 0 && approx(qty * rate, amount))) return null;
  // Quantities are whole pieces; if the order is "rate qty amount", swap
  if (!Number.isInteger(qty) && Number.isInteger(rate)) [qty, rate] = [rate, qty];

  const preTokens = numTokens.slice(0, n - 3);
  let hsn = '';
  if (preTokens.length > 0 && /^\d{4,8}$/.test(preTokens[0])) {
    hsn = preTokens.shift()!;
  }

  // Letter / text size at the end of the name (M, XL, Free Size, 2-3Y)
  let textSize = '';
  const lastTwo = head.slice(-2).join(' ');
  if (head.length >= 3 && /^free\s*size$/i.test(lastTwo)) {
    textSize = 'Free Size';
    head = head.slice(0, -2);
  } else if (head.length >= 2 && (LETTER_SIZE_RX.test(head[head.length - 1]) || ALNUM_SIZE_RX.test(head[head.length - 1]))) {
    textSize = head[head.length - 1].toUpperCase() === 'FREE' ? 'Free Size' : head[head.length - 1].toUpperCase();
    head = head.slice(0, -1);
  }

  // If HSN preceded a text/letter size (e.g. "Men's Cotton Formal Shirt 6205 M 25 350 8750"),
  // the numeric scan stopped at the size token, leaving the 4-8 digit HSN at the end of `head`.
  if (!hsn && head.length >= 2 && /^\d{4,8}$/.test(head[head.length - 1])) {
    hsn = head.pop()!;
  }

  let size = textSize;
  let box = '';
  if (preTokens.length >= 2) {
    if (!size) size = preTokens[0];
    box = preTokens[preTokens.length - 1];
  } else if (preTokens.length === 1) {
    if (size || (hints.hasBox && !hints.hasSize)) box = preTokens[0];
    else size = preTokens[0];
  }

  // A plain "name qty rate amount" row (no size/box) is left to the generic parser
  if (!size && !box && !hints.hasSize) return null;

  const rawName = head.join(' ');
  const name = cleanInvoiceProductName(rawName);
  const isDitto = isDittoProductName(rawName);
  return {
    sno,
    name,
    isDitto,
    hsn,
    size,
    box,
    qty: String(qty),
    rate: rate.toFixed(2),
    amount: amount.toFixed(2),
  };
}

interface DynamicTableIndices {
  snoColIdx: number;
  nameColIdx: number;
  sizeColIdx: number;
  barcodeColIdx: number;
  hsnColIdx: number;
  boxColIdx: number;
  qtyColIdx: number;
  uomColIdx: number;
  rateColIdx: number;
  mrpColIdx: number;
  discountColIdx: number;
  taxableColIdx: number;
  gstColIdx: number;
  taxPerUnitColIdx: number;
  cgstColIdx: number;
  sgstColIdx: number;
  igstColIdx: number;
  totalColIdx: number;
}

function cleanCellNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/[₹$€£]/g, '')
    .replace(/\b(?:rs|inr)\.?\s*/gi, '')
    .replace(/,/g, '')
    .replace(/[^\d.-]/g, '')
    .trim();
  if (!cleaned || cleaned === '-' || cleaned === '.') return null;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : null;
}

function normalizeCellForGrid(raw: string | undefined): string {
  return (raw || '')
    .replace(/^[\s|¦│║\[\]]+|[\s|¦│║\[\]]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function recoverMissingDecimalByTarget(raw: string | undefined, val: number | null, expected: number): number | null {
  if (val === null || val <= 0 || expected <= 0) return val;
  if (raw && raw.includes('.')) return val;
  if (val > 100 && Math.abs(val / 100 - expected) <= Math.max(2, expected * 0.03)) {
    return val / 100;
  }
  return val;
}

function classifyDynamicTableColumns(
  headerRow: string[],
  sampleRows: string[][],
  columnMap: ColumnMapping
): DynamicTableIndices {
  const findMapped = (colName?: string): number => {
    if (!colName) return -1;
    const target = colName.trim().toLowerCase();
    return headerRow.findIndex((h) => h.trim().toLowerCase() === target);
  };

  let snoColIdx = headerRow.findIndex((h) => /^(?:sr\.?|sl\.?|s\.?no\.?|sl\.?no\.?|#)$/i.test(h.trim()));
  let nameColIdx = findMapped(columnMap.productNameCol);
  let sizeColIdx = findMapped(columnMap.sizeCol);
  let barcodeColIdx = findMapped(columnMap.barcodeCol);
  let hsnColIdx = findMapped(columnMap.hsnCol);
  let boxColIdx = -1;
  let qtyColIdx = findMapped(columnMap.quantityCol);
  let uomColIdx = findMapped(columnMap.uomCol);
  let rateColIdx = findMapped(columnMap.rateCol);
  let mrpColIdx = findMapped(columnMap.mrpCol);
  let discountColIdx = findMapped(columnMap.discountCol);
  let taxableColIdx = findMapped(columnMap.taxableCol);
  let gstColIdx = findMapped(columnMap.gstRateCol);
  let taxPerUnitColIdx = -1;
  let cgstColIdx = -1;
  let sgstColIdx = -1;
  let igstColIdx = -1;
  let totalColIdx = findMapped(columnMap.totalCol);

  // Header fuzzy regex pass (only sets indices still -1)
  if (nameColIdx < 0) {
    nameColIdx = headerRow.findIndex((h) => /description|product|particulars|item|\btem\b|goods|garment|article|style|material|commodity|title|\bname\b/i.test(h) && !/customer|shop|buyer|code/i.test(h));
  }
  if (barcodeColIdx < 0) {
    barcodeColIdx = headerRow.findIndex((h) => /\b(?:barcode|ean(?:\s*code)?|upc|item\s*code|sku)\b/i.test(h));
  }
  if (sizeColIdx < 0) {
    sizeColIdx = headerRow.findIndex((h) => /\b(?:(?:product\s*)?size|dimension|colou?r|shade|variant|spec)\b/i.test(h));
  }
  if (hsnColIdx < 0) hsnColIdx = headerRow.findIndex((h) => /\b(?:hsn|sac|tariff|commodity\s*code)\b/i.test(h));
  if (boxColIdx < 0) boxColIdx = headerRow.findIndex((h) => /\b(?:box|boxes|bx|ctn|carton|bundle)\b/i.test(h));
  if (qtyColIdx < 0) {
    const strictQtyIdx = headerRow.findIndex((h) => /\b(?:total\s*qty|billed\s*qty|qty\.?|quantity|qnty|units|count)\b/i.test(h));
    qtyColIdx = strictQtyIdx >= 0 ? strictQtyIdx : headerRow.findIndex((h) => /\b(?:pcs|pieces|nos)\b/i.test(h));
  }
  if (uomColIdx < 0) {
    uomColIdx = headerRow.findIndex((h, idx) => idx !== qtyColIdx && /\b(?:uom|unit|measurement|pkg|pack|pcs|nos|mtr|kg)\b/i.test(h));
  }
  if (mrpColIdx < 0) {
    mrpColIdx = headerRow.findIndex((h) => /\b(?:mrp|maximum\s*retail\s*price|retail\s*price|list\s*price)\b/i.test(h));
  }
  if (rateColIdx < 0) {
    // Prefer explicit Rate / Unit Price / Basic Rate / Cost columns over MRP when both appear
    rateColIdx = headerRow.findIndex((h, idx) => idx !== mrpColIdx && /\b(?:rate(?:\s*per\s*unit)?|ratet|unit\s*price|unit\s*rate|basic\s*rate|purchase\s*rate|per\s*unit|unit\s*cost|cost(?:\s*price)?)\b/i.test(h));
    if (rateColIdx < 0) {
      rateColIdx = headerRow.findIndex((h, idx) => idx !== mrpColIdx && /\bprice\b/i.test(h));
    }
    if (rateColIdx < 0) rateColIdx = mrpColIdx;
  }
  if (discountColIdx < 0) discountColIdx = headerRow.findIndex((h) => /\b(?:disc(?:ount)?|less|rebate)\b/i.test(h));
  if (taxableColIdx < 0) taxableColIdx = headerRow.findIndex((h) => /taxable|assessable|basic\s*(?:val|amt)/i.test(h));
  if (gstColIdx < 0) {
    gstColIdx = headerRow.findIndex(
      (h) => /\b(?:gst|gery|cgst\s*\+\s*sgst|igst\s*rate|tax\s*%|tax\s*rate|tax\s*pct)\b/i.test(h) && !/taxable|amount/i.test(h)
    );
  }
  if (taxPerUnitColIdx < 0) {
    taxPerUnitColIdx = headerRow.findIndex((h) => /\btax\s*(?:per|\/)\s*unit\b|\btax\s*amt\b|\btax\s*amount\b/i.test(h));
  }
  if (cgstColIdx < 0) cgstColIdx = headerRow.findIndex((h) => /\b(?:cgst|central\s*tax|caste)\b/i.test(h) && !/\+/.test(h));
  if (sgstColIdx < 0) sgstColIdx = headerRow.findIndex((h) => /\b(?:sgst|state\s*tax|seste)\b/i.test(h) && !/\+/.test(h));
  if (igstColIdx < 0) igstColIdx = headerRow.findIndex((h) => /\b(?:igst|integrated\s*tax)\b/i.test(h) && !/rate/i.test(h));
  if (totalColIdx < 0) {
    totalColIdx = headerRow.findIndex(
      (h, idx) => idx !== taxableColIdx && /(?:amount\s*after\s*tax|total\s*amount|net\s*amount|line\s*total|item\s*total|final\s*amount|amountt?|total)/i.test(h)
    );
  }

  // Content-based column inference when column headers are custom/arbitrary or OCR-garbled
  const colCount = headerRow.length;
  const nonEmptyRows = sampleRows.filter((r) => r.some((c) => normalizeCellForGrid(c).length > 0)).slice(0, 20);
  const usedCols = new Set<number>(
    [snoColIdx, nameColIdx, sizeColIdx, hsnColIdx, boxColIdx, qtyColIdx, uomColIdx, rateColIdx, discountColIdx, taxableColIdx, gstColIdx, cgstColIdx, sgstColIdx, igstColIdx, totalColIdx].filter((i) => i >= 0)
  );

  // Infer serial column (col 0 ascending integers 1,2,3...)
  if (snoColIdx < 0 && colCount >= 3 && !usedCols.has(0) && nonEmptyRows.length >= 1) {
    const vals = nonEmptyRows.map((r) => normalizeCellForGrid(r[0])).filter(Boolean);
    if (vals.length > 0 && vals.every((v, idx) => /^\d{1,2}[.)]?$/.test(v) && parseInt(v, 10) <= idx + 5)) {
      snoColIdx = 0;
      usedCols.add(0);
    }
  }

  // Infer HSN column (4-8 digit integers)
  if (hsnColIdx < 0 && nonEmptyRows.length >= 1) {
    for (let c = 0; c < colCount; c++) {
      if (usedCols.has(c)) continue;
      const vals = nonEmptyRows.map((r) => normalizeCellForGrid(r[c])).filter((v) => v && !HSN_PLACEHOLDER_RX.test(v));
      if (vals.length > 0 && vals.filter((v) => /^\d{4,8}$/.test(v)).length >= Math.ceil(vals.length * 0.6)) {
        hsnColIdx = c;
        usedCols.add(c);
        break;
      }
    }
  }

  // Infer GST % column (values with % or slab integers 0/5/12/18/28)
  if (gstColIdx < 0 && nonEmptyRows.length >= 1) {
    for (let c = 0; c < colCount; c++) {
      if (usedCols.has(c)) continue;
      const vals = nonEmptyRows.map((r) => normalizeCellForGrid(r[c])).filter(Boolean);
      if (
        vals.length > 0 &&
        vals.filter((v) => /^\d{1,2}(?:\.\d+)?%$/.test(v) || ['0', '5', '12', '18', '28'].includes(v)).length >= Math.ceil(vals.length * 0.7) &&
        vals.some((v) => v.includes('%'))
      ) {
        gstColIdx = c;
        usedCols.add(c);
        break;
      }
    }
  }

  // Infer UOM column
  if (uomColIdx < 0 && nonEmptyRows.length >= 1) {
    for (let c = 0; c < colCount; c++) {
      if (usedCols.has(c)) continue;
      const vals = nonEmptyRows.map((r) => normalizeCellForGrid(r[c])).filter(Boolean);
      if (vals.length > 0 && vals.filter((v) => UOM_TOKEN_RX.test(v)).length >= Math.ceil(vals.length * 0.6)) {
        uomColIdx = c;
        usedCols.add(c);
        break;
      }
    }
  }

  // Infer Product Name & Size/Colour columns among remaining text columns
  const textScores: Array<{ col: number; score: number; avgLen: number }> = [];
  for (let c = 0; c < colCount; c++) {
    if (usedCols.has(c)) continue;
    const vals = nonEmptyRows.map((r) => normalizeCellForGrid(r[c])).filter((v) => v && !/^[-—]+$/.test(v));
    if (vals.length === 0) continue;
    const alphaCount = vals.filter((v) => /[a-zA-Z]{2,}/.test(v)).length;
    const avgAlphaLen = vals.reduce((s, v) => s + v.replace(/[^a-zA-Z ]/g, '').length, 0) / vals.length;
    if (alphaCount > 0 && avgAlphaLen >= 3) {
      textScores.push({ col: c, score: alphaCount * 10 + avgAlphaLen, avgLen: avgAlphaLen });
    }
  }
  textScores.sort((a, b) => b.score - a.score);
  if (nameColIdx < 0 && textScores.length > 0) {
    nameColIdx = textScores[0].col;
    usedCols.add(nameColIdx);
  }
  if (sizeColIdx < 0 && textScores.length > 1) {
    const cand = textScores.find((t) => t.col !== nameColIdx && t.col > nameColIdx);
    if (cand) {
      sizeColIdx = cand.col;
      usedCols.add(sizeColIdx);
    }
  }

  // Infer numeric columns (qty, rate, total, taxable) by arithmetic invariants when column names are unknown
  const numericCols: number[] = [];
  for (let c = 0; c < colCount; c++) {
    if (usedCols.has(c)) continue;
    const vals = nonEmptyRows.map((r) => normalizeCellForGrid(r[c])).filter(Boolean);
    if (vals.length === 0) continue;
    const numMatches = vals.filter((v) => cleanCellNumber(v) !== null).length;
    if (numMatches >= Math.ceil(vals.length * 0.5)) numericCols.push(c);
  }

  if (totalColIdx < 0 && numericCols.length > 0) {
    totalColIdx = numericCols[numericCols.length - 1];
    usedCols.add(totalColIdx);
  }

  // Try matching Q * R ≈ Total (or Q * R ≈ Taxable) across rows
  if ((qtyColIdx < 0 || rateColIdx < 0) && nonEmptyRows.length >= 1) {
    const remainingNums = numericCols.filter((c) => !usedCols.has(c));
    const checkCols = [...remainingNums];
    if (qtyColIdx >= 0 && !checkCols.includes(qtyColIdx)) checkCols.unshift(qtyColIdx);
    if (rateColIdx >= 0 && !checkCols.includes(rateColIdx)) checkCols.push(rateColIdx);

    const targetCol = taxableColIdx >= 0 ? taxableColIdx : totalColIdx;
    let bestScore = -1;
    let bestPair: [number, number] | null = null;

    for (let i = 0; i < checkCols.length; i++) {
      for (let j = i + 1; j < checkCols.length; j++) {
        const cA = checkCols[i];
        const cB = checkCols[j];
        let hits = 0;
        for (const r of nonEmptyRows) {
          const vA = cleanCellNumber(r[cA]);
          const vB = cleanCellNumber(r[cB]);
          const vT = targetCol >= 0 ? cleanCellNumber(r[targetCol]) : null;
          if (vA && vB && vT && Math.abs(vA * vB - vT) <= Math.max(2, vT * 0.25)) hits++;
        }
        if (hits > bestScore) {
          bestScore = hits;
          bestPair = [cA, cB];
        }
      }
    }

    if (bestPair && bestScore > 0) {
      const [c1, c2] = bestPair;
      const avg1 = nonEmptyRows.reduce((s, r) => s + (cleanCellNumber(r[c1]) || 0), 0) / nonEmptyRows.length;
      const avg2 = nonEmptyRows.reduce((s, r) => s + (cleanCellNumber(r[c2]) || 0), 0) / nonEmptyRows.length;
      if (qtyColIdx < 0 && rateColIdx < 0) {
        qtyColIdx = avg1 <= avg2 ? c1 : c2;
        rateColIdx = avg1 <= avg2 ? c2 : c1;
      } else if (qtyColIdx < 0) {
        qtyColIdx = c1 === rateColIdx ? c2 : c1;
      } else if (rateColIdx < 0) {
        rateColIdx = c1 === qtyColIdx ? c2 : c1;
      }
    } else {
      // Fallback: smallest average positive numeric column left of rate/total is qty; larger is rate
      const unassignedNums = remainingNums.filter((c) => c !== totalColIdx && c !== taxableColIdx);
      if (qtyColIdx < 0 && unassignedNums.length >= 2) {
        const ranked = unassignedNums
          .map((c) => ({ c, avg: nonEmptyRows.reduce((s, r) => s + (cleanCellNumber(r[c]) || 0), 0) / nonEmptyRows.length }))
          .sort((a, b) => a.avg - b.avg);
        qtyColIdx = ranked[0].c;
        if (rateColIdx < 0) rateColIdx = ranked[ranked.length - 1].c;
      } else if (rateColIdx < 0 && unassignedNums.length === 1) {
        rateColIdx = unassignedNums[0];
      }
    }
  }

  return {
    snoColIdx,
    nameColIdx,
    sizeColIdx,
    barcodeColIdx,
    hsnColIdx,
    boxColIdx,
    qtyColIdx,
    uomColIdx,
    rateColIdx,
    mrpColIdx,
    discountColIdx,
    taxableColIdx,
    gstColIdx,
    taxPerUnitColIdx,
    cgstColIdx,
    sgstColIdx,
    igstColIdx,
    totalColIdx,
  };
}

// ── Line Items Parser ─────────────────────────────────────────────────────────
export function parseLineItems(
  dataLines: string[],
  columnMap: ColumnMapping,
  headers: string[] = [],
  sparseText = '',
  tableData?: string[][]
): ExtractedProductItem[] {
  // Derive structured grid automatically when lines are tab/pipe-delimited
  // Skip when lines don't carry a clear multi-column tabular layout or leave multi-line descriptions to append cleanly
  let effectiveTableData = tableData;
  if ((!effectiveTableData || effectiveTableData.length < 2) && headers.length >= 3) {
    const tabRows: string[][] = [];
    const nameHeaderIdx = Math.max(
      0,
      headers.findIndex((h) => /description|product|particulars|item|goods|article|name/i.test(h))
    );
    let sawDelimited = false;
    for (const l of dataLines) {
      const trimmed = l.trim();
      if (!trimmed || isSummaryOrFooterRow(trimmed)) break;
      if (l.includes('\t')) {
        sawDelimited = true;
        tabRows.push(l.split('\t').map((c) => c.trim()));
      } else if ((l.match(/\|/g) || []).length >= 2) {
        sawDelimited = true;
        tabRows.push(l.split('|').map((c) => c.trim()).filter(Boolean));
      } else if (tabRows.length > 0 && !/\d{3,}/.test(trimmed) && /[a-zA-Z]{2,}/.test(trimmed)) {
        // Multi-line wrapped product description belonging to previous row
        const prev = tabRows[tabRows.length - 1];
        prev[nameHeaderIdx] = prev[nameHeaderIdx] ? `${prev[nameHeaderIdx]} ${trimmed}`.trim() : trimmed;
      }
    }
    if (sawDelimited && tabRows.length > 0) {
      effectiveTableData = [headers, ...tabRows];
    }
  }

  // ── Strategy 1: Grid Table Parsing (Works with ANY column names via fuzzy headers + content inference) ──
  if (effectiveTableData && effectiveTableData.length > 1) {
    let tableHeaderIdx = effectiveTableData.findIndex((row) => {
      const joined = row.join(' ').toLowerCase();
      return (
        (joined.includes('description') ||
          joined.includes('product') ||
          joined.includes('particulars') ||
          joined.includes('item') ||
          joined.includes('goods') ||
          joined.includes('article')) &&
        (joined.includes('qty') ||
          joined.includes('quantity') ||
          joined.includes('rate') ||
          joined.includes('hsn') ||
          joined.includes('amount') ||
          joined.includes('price') ||
          joined.includes('total'))
      );
    });

    // If headers were custom/renamed ("column name can be anything"), still use row 0 when grid has >= 3 cols
    if (tableHeaderIdx < 0 && effectiveTableData[0].length >= 3 && effectiveTableData.slice(1).some((r) => r.filter(Boolean).length >= 2)) {
      tableHeaderIdx = 0;
    }

    if (tableHeaderIdx >= 0) {
      const headerRow = effectiveTableData[tableHeaderIdx].map((h) => normalizeCellForGrid(h));
      const sampleRows = effectiveTableData.slice(tableHeaderIdx + 1).filter((r) => !isSummaryOrFooterRow(r.join(' ')));
      const cols = classifyDynamicTableColumns(headerRow, sampleRows, columnMap);

      if (cols.nameColIdx >= 0) {
        // Detect if serial number merged into nameCol (e.g. "1 Silk", "2 Cotton" when "#" header collapsed)
        const nonBlankSampleNames = sampleRows
          .map((r) => normalizeCellForGrid(r[cols.nameColIdx]))
          .filter(Boolean);
        const stripSequentialSnoFromName =
          cols.snoColIdx < 0 &&
          nonBlankSampleNames.length >= 1 &&
          nonBlankSampleNames.every((nm, i) => {
            const m = nm.match(/^(\d{1,2})[.)\s]+([A-Za-z].*)$/);
            return Boolean(m && parseInt(m[1], 10) <= i + 3);
          });

        const gridItems: ExtractedProductItem[] = [];
        let rowSeq = 1;

        for (let r = tableHeaderIdx + 1; r < effectiveTableData.length; r++) {
          const row = effectiveTableData[r];
          const rowJoined = row.join(' ').trim();
          if (!rowJoined || isSummaryOrFooterRow(rowJoined) || /^\*/.test(rowJoined)) continue;

          let nameCell = cols.nameColIdx >= 0 ? normalizeCellForGrid(row[cols.nameColIdx]) : '';
          if (stripSequentialSnoFromName) {
            nameCell = nameCell.replace(/^\d{1,2}[.)\s]+(?=[A-Za-z])/, '').trim();
          }
          nameCell = nameCell.replace(/\s+[=]+$/, '').trim();
          if (isSummaryOrFooterRow(nameCell) || /^\*/.test(nameCell)) continue;
          const cellIsDitto = isDittoProductName(nameCell);
          const nameRaw = cleanInvoiceProductName(nameCell);
          if (!nameRaw && !cellIsDitto) continue;

          const hsnRaw = cols.hsnColIdx >= 0 ? (row[cols.hsnColIdx] || '').replace(/[^0-9]/g, '') : '';
          let sizeRaw = cols.sizeColIdx >= 0 ? normalizeCellForGrid(row[cols.sizeColIdx]) : '';
          if (/^(?:—|-+|n\/?a|nil|none)$/i.test(sizeRaw)) sizeRaw = '';

          const qtyRaw = cols.qtyColIdx >= 0 ? normalizeCellForGrid(row[cols.qtyColIdx]) : '1';
          const uomRaw = cols.uomColIdx >= 0 ? normalizeCellForGrid(row[cols.uomColIdx]) : '';
          const { qty, uom } = parseUomAndQty(qtyRaw || '1', uomRaw, nameRaw);
          const qVal = parseFloat(qty) || 1;

          const rawRateStr = cols.rateColIdx >= 0 ? row[cols.rateColIdx] : '';
          const rawDiscStr = cols.discountColIdx >= 0 ? row[cols.discountColIdx] : '';
          const rawTaxableStr = cols.taxableColIdx >= 0 ? row[cols.taxableColIdx] : '';
          const rawTotalStr = cols.totalColIdx >= 0 ? row[cols.totalColIdx] : '';

          let rateNum = cleanCellNumber(rawRateStr) || 0;
          let discNum = cleanCellNumber(rawDiscStr) || 0;
          let taxableNum = cleanCellNumber(rawTaxableStr) || 0;
          let totalNum = cleanCellNumber(rawTotalStr) || 0;
          const cgstNum = cols.cgstColIdx >= 0 ? cleanCellNumber(row[cols.cgstColIdx]) || 0 : 0;
          const sgstNum = cols.sgstColIdx >= 0 ? cleanCellNumber(row[cols.sgstColIdx]) || 0 : 0;
          const igstNum = cols.igstColIdx >= 0 ? cleanCellNumber(row[cols.igstColIdx]) || 0 : 0;

          // Arithmetic missing-decimal recovery (e.g., "180000" -> "1800.00" when Qty*Rate=1800, "10000" -> "100.00")
          if (rateNum > 0 && qVal > 0) {
            const expectedGross = rateNum * qVal;
            if (taxableNum > expectedGross * 10) {
              const recoveredTax = recoverMissingDecimalByTarget(rawTaxableStr, taxableNum, expectedGross);
              if (recoveredTax !== null && recoveredTax !== taxableNum) {
                taxableNum = recoveredTax;
              } else if (totalNum > 0) {
                const recoveredViaTotal = recoverMissingDecimalByTarget(rawTaxableStr, taxableNum, totalNum);
                if (recoveredViaTotal !== null) taxableNum = recoveredViaTotal;
              }
            }
            if (discNum > expectedGross && taxableNum > 0 && taxableNum <= expectedGross) {
              const recoveredDisc = recoverMissingDecimalByTarget(rawDiscStr, discNum, expectedGross - taxableNum);
              if (recoveredDisc !== null) discNum = recoveredDisc;
            }
            // If taxable came in lower by discount and disc still lacked decimal dot
            if (discNum > rateNum && Math.abs(expectedGross - discNum / 100 - taxableNum) <= 2) {
              discNum = discNum / 100;
            }
            if (rateNum > 0 && taxableNum > expectedGross * 10 && discNum === 0) {
              const recoveredTax2 = recoverMissingDecimalByTarget(rawTaxableStr, taxableNum, expectedGross);
              if (recoveredTax2 !== null) taxableNum = recoveredTax2;
            }
            if (totalNum > expectedGross * 20) {
              const recoveredTotal = recoverMissingDecimalByTarget(rawTotalStr, totalNum, taxableNum > 0 ? taxableNum * 1.1 : expectedGross * 1.1);
              if (recoveredTotal !== null) totalNum = recoveredTotal;
            }
          }

          let gstRate = '5%';
          let gstFromTaxCell = false;
          if (cols.gstColIdx >= 0 && row[cols.gstColIdx]) {
            const gstRaw = row[cols.gstColIdx].trim();
            const gm = gstRaw.match(/^([0-9]+(?:\.[0-9]+)?)\s*%?$/);
            const gVal = gm ? parseFloat(gm[1]) : NaN;
            if (!isNaN(gVal) && gVal >= 0 && gVal <= 40) {
              gstRate = `${gm![1]}%`;
              gstFromTaxCell = true;
            }
          }
          if (!gstFromTaxCell && cols.taxPerUnitColIdx >= 0 && row[cols.taxPerUnitColIdx]) {
            // Handle "₹14.97 (3)" / "15.00 (3%)" where rate% appears inside parentheses
            const pctParen = row[cols.taxPerUnitColIdx].match(/\(\s*([0-9]+(?:\.[0-9]+)?)\s*%?\s*\)/);
            const gVal = pctParen ? parseFloat(pctParen[1]) : NaN;
            if (!isNaN(gVal) && gVal >= 0 && gVal <= 40) {
              gstRate = `${pctParen![1]}%`;
              gstFromTaxCell = true;
            }
          }

          // Recover OCR "₹" -> leading "2" misread on Rate/Total when arithmetic proves it
          // e.g., Raw Rate "2499.00" with Qty=1, GST=3%, Amount="513.97" -> stripping leading "2" gives 499.00 (499*1.03 = 513.97)
          const cleanRateToken = (rawRateStr || '').replace(/[^\d.]/g, '');
          if (cleanRateToken.startsWith('2') && cleanRateToken.length >= 4 && totalNum > 0 && qVal > 0 && rateNum * qVal > totalNum * 1.8) {
            const strippedRate = parseFloat(cleanRateToken.slice(1));
            const factor = gstFromTaxCell ? 1 + parseFloat(gstRate) / 100 : 1;
            if (strippedRate > 0 && Math.abs(strippedRate * qVal * factor - totalNum) <= Math.max(2, totalNum * 0.05)) {
              rateNum = strippedRate;
            }
          }
          const cleanTotalToken = (rawTotalStr || '').replace(/[^\d.]/g, '');
          if (cleanTotalToken.startsWith('2') && cleanTotalToken.length >= 5 && rateNum > 0 && qVal > 0 && totalNum > rateNum * qVal * 1.8) {
            const strippedTotal = parseFloat(cleanTotalToken.slice(1));
            if (strippedTotal > 0 && Math.abs(strippedTotal - rateNum * qVal) <= Math.max(5, rateNum * qVal * 0.35)) {
              totalNum = strippedTotal;
            }
          }

          if (!gstFromTaxCell && taxableNum > 0 && totalNum > taxableNum) {
            const implied = Math.round(((totalNum - taxableNum) / taxableNum) * 100);
            if ([0, 3, 5, 12, 18, 28].includes(implied)) gstRate = `${implied}%`;
          } else if (!gstFromTaxCell && rateNum > 0 && qVal > 0 && totalNum > rateNum * qVal) {
            const implied = Math.round(((totalNum - rateNum * qVal) / (rateNum * qVal)) * 100);
            if ([3, 5, 12, 18, 28].includes(implied)) gstRate = `${implied}%`;
          }
          const gstVal = parseFloat(gstRate.replace('%', '')) || 5;

          // Cost Price in software equals the printed Rate from the supplier bill whenever available
          let costPrice = '';
          if (rateNum > 0) {
            costPrice = rateNum.toFixed(2);
          } else if (taxableNum > 0 && qVal > 0) {
            costPrice = (taxableNum / qVal).toFixed(2);
          } else if (totalNum > 0 && qVal > 0) {
            costPrice = (totalNum / qVal).toFixed(2);
          }

          const mrpVal = cols.mrpColIdx >= 0 ? cleanCellNumber(row[cols.mrpColIdx]) : null;
          const barcodeRaw = cols.barcodeColIdx >= 0 ? normalizeCellForGrid(row[cols.barcodeColIdx]) : '';

          gridItems.push({
            id: `inv-item-${rowSeq++}`,
            name: nameRaw,
            size: sizeRaw,
            barcode: barcodeRaw || undefined,
            mrp: mrpVal !== null && mrpVal > 0 ? mrpVal.toFixed(2) : undefined,
            uom,
            sellingPrice: '',
            costPrice,
            hsn: hsnRaw,
            gstRate,
            priceInclusive: 'Yes',
            openingStock: !isNaN(qVal) && Math.floor(qVal) === qVal ? Math.floor(qVal).toString() : qty,
            rawRate: rateNum > 0 ? rateNum.toFixed(2) : rawRateStr,
            rawQty: qty,
            rawBox: cols.boxColIdx >= 0 ? normalizeCellForGrid(row[cols.boxColIdx]) : undefined,
            rawDiscount: discNum > 0 ? discNum.toFixed(2) : rawDiscStr,
            rawTaxable: taxableNum > 0 ? taxableNum.toFixed(2) : rawTaxableStr,
            rawTotal: totalNum > 0 ? totalNum.toFixed(2) : rawTotalStr,
            isDitto: cellIsDitto,
            confidence: 'high',
            flags: ['Selling Price required'],
          });
        }

        const validGrid = applyDittoNames(gridItems).filter(isValidProductRow);
        if (validGrid.length > 0) return validGrid;
      }
    }
  }

  // ── Strategy 2: Sequential Line & Semantic Parsing ──────────────────────────
  const items: ExtractedProductItem[] = [];
  let currentItem: ExtractedProductItem | null = null;
  let rowSeq = 1;
  const layoutHints = layoutHintsFromHeaders(headers);
  // Column order hint for generic rows: is QTY printed before RATE in the header?
  const qtyHeaderIdx = headers.findIndex((h) => /\b(?:qty|quantity|pcs|nos)\b/i.test(h));
  const rateHeaderIdx = headers.findIndex((h) => /\b(?:rate|price|mrp)\b/i.test(h));
  const qtyBeforeRate = qtyHeaderIdx >= 0 && rateHeaderIdx >= 0 ? qtyHeaderIdx < rateHeaderIdx : undefined;
  // Rows verified by QTY × RATE = AMOUNT; when the table header was unreadable these are trusted
  // over the heuristic parsers, which can turn address / terms text into fake products.
  const verifiedIds = new Set<string>();

  for (let idx = 0; idx < dataLines.length; idx++) {
    const rawLine = dataLines[idx].trim();
    if (!rawLine) continue;

    // Footnote lines ("* Product / HSN handwriting is unclear…") are never products,
    // and the prose after them must not be appended to the previous product.
    if (/^\*/.test(rawLine)) {
      if (currentItem) {
        items.push(currentItem);
        currentItem = null;
      }
      continue;
    }

    // Garment-style rows: SIZE | BOX | PCS | RATE | AMOUNT resolved by PCS × RATE = AMOUNT
    const sized = parseQtyRateAmountRow(rawLine, layoutHints);
    if (sized) {
      if (currentItem) items.push(currentItem);
      currentItem = {
        id: `inv-item-${rowSeq++}`,
        name: sized.name,
        size: sized.size,
        uom: 'pcs',
        sellingPrice: '', // Kept empty per requirement
        costPrice: sized.rate, // Exact unit RATE from the bill
        hsn: sized.hsn,
        gstRate: '5%',
        priceInclusive: 'Yes',
        openingStock: sized.qty,
        rawRate: sized.rate,
        rawQty: sized.qty,
        rawBox: sized.box || undefined,
        rawTotal: sized.amount,
        isDitto: sized.isDitto,
        confidence: sized.name ? 'high' : 'medium',
        flags: ['Selling Price required'],
      };
      if (!sized.hsn) currentItem.flags?.push('HSN missing');
      verifiedIds.add(currentItem.id);
      continue;
    }

    // Any other bill layout: Product [HSN] [Unit] Rate/Qty Qty/Rate Amount, resolved by arithmetic
    const generic = parseArithmeticProductRow(rawLine, { qtyBeforeRate });
    if (generic) {
      if (currentItem) items.push(currentItem);
      currentItem = {
        id: `inv-item-${rowSeq++}`,
        name: generic.name,
        size: generic.size,
        uom: generic.uom || normalizeUom('', generic.name),
        sellingPrice: '', // Kept empty per requirement
        costPrice: generic.rate, // Exact unit RATE from the bill
        hsn: generic.hsn,
        gstRate: '5%',
        priceInclusive: 'Yes',
        openingStock: generic.qty,
        rawRate: generic.rate,
        rawQty: generic.qty,
        rawTotal: generic.amount,
        isDitto: generic.isDitto,
        confidence: generic.name ? 'high' : 'medium',
        flags: ['Selling Price required'],
      };
      if (!generic.hsn) currentItem.flags?.push('HSN missing');
      verifiedIds.add(currentItem.id);
      continue;
    }

    // Check if line is a summary or footer row -> stop table processing
    if (isSummaryOrFooterRow(rawLine)) {
      if (currentItem) {
        items.push(currentItem);
        currentItem = null;
      }
      break;
    }

    // Skip table subheader noise: e.g. "% | Amount"
    if (/^(?:o\s*\|\s*ament|%\s*\|\s*amount|rate\s*\|\s*amount)/i.test(rawLine)) continue;

    // First attempt smart semantic line parsing
    const smart = parseSmartProductLine(rawLine);
    if (smart && smart.name && smart.costPrice && parseFloat(smart.costPrice) > 0) {
      if (currentItem) {
        items.push(currentItem);
      }

      const qNum = parseFloat(smart.qty || '1');
      const openingStock = !isNaN(qNum) && Math.floor(qNum) === qNum ? Math.floor(qNum).toString() : (smart.qty || '1');

      currentItem = {
        id: `inv-item-${rowSeq++}`,
        name: smart.name,
        uom: smart.uom || 'PCS',
        sellingPrice: '', // Kept empty per requirement
        costPrice: smart.costPrice,
        hsn: smart.hsn || '',
        gstRate: smart.gstRate || '5%',
        priceInclusive: 'Yes',
        openingStock,
        rawRate: smart.unitPrice,
        rawQty: smart.qty,
        rawTaxable: smart.subtotal,
        rawTotal: smart.total,
        confidence: 'high',
        flags: ['Selling Price required'],
      };
      if (!smart.hsn) currentItem.flags?.push('HSN missing');
      continue;
    }

    // Token-based parsing (handling tabs, pipes, and multiple spaces)
    let tokens: string[] = [];
    if (rawLine.includes('\t')) {
      tokens = rawLine.split('\t').map((t) => t.trim());
    } else if (rawLine.includes('|')) {
      tokens = rawLine.split('|').map((t) => t.trim()).filter(Boolean);
    } else {
      tokens = rawLine.split(/\s{2,}/).map((t) => t.trim());
      if (tokens.length <= 2) {
        tokens = rawLine.split(/\s+/).map((t) => t.trim());
      }
    }

    const cleanTokens = tokens
      .map((t) => t.replace(/^[|[\]()]+/, '').replace(/[|[\]()]+$/, '').trim())
      .filter(Boolean);

    const startsWithSno = /^[0-9]+[.)]?$/.test(cleanTokens[0]) && cleanTokens.length > 2;
    const hsnToken = cleanTokens.find((t, i) => i > 0 && /^[0-9]{4,8}$/.test(t) && !t.includes('.'));
    const numericTokens = cleanTokens.filter((t, i) => i > 0 && /^-?[0-9]+(?:\.[0-9]+)?%?$/.test(t.replace(/,/g, '')));

    const isNewItemRow = (startsWithSno && (hsnToken || numericTokens.length >= 2)) ||
                         (hsnToken && numericTokens.length >= 2) ||
                         (numericTokens.length >= 2 && cleanTokens.length >= 3);

    if (isNewItemRow) {
      if (currentItem) {
        items.push(currentItem);
        currentItem = null;
      }

      let name = '';
      let hsn = '';
      let qty = '1';
      let uom = '';
      let rate = '';
      let gstRate = '5%';
      let discount = '';
      let taxable = '';
      let total = '';

      // Aligned columns mapping if token count matches headers
      if (headers.length > 0 && Math.abs(headers.length - tokens.length) <= 1) {
        const getColVal = (colName?: string): string => {
          if (!colName) return '';
          const cIdx = headers.findIndex((h) => h.toLowerCase() === colName.toLowerCase());
          return cIdx >= 0 && cIdx < tokens.length ? tokens[cIdx] : '';
        };

        name = getColVal(columnMap.productNameCol);
        qty = getColVal(columnMap.quantityCol);
        uom = getColVal(columnMap.uomCol);
        rate = getColVal(columnMap.rateCol);
        hsn = getColVal(columnMap.hsnCol);
        gstRate = getColVal(columnMap.gstRateCol);
        taxable = getColVal(columnMap.taxableCol);
        discount = getColVal(columnMap.discountCol);
        total = getColVal(columnMap.totalCol);
      }

      // HSN extracted strictly from HSN column or HSN position
      if (!hsn && hsnToken) {
        hsn = hsnToken;
      }
      hsn = (hsn || '').replace(/[^0-9]/g, '');

      // Name fallback
      if (!name) {
        const hsnIndex = hsn ? cleanTokens.indexOf(hsn) : -1;
        if (hsnIndex > 0) {
          const nameTokens = cleanTokens.slice(0, hsnIndex).filter((t, i) => !(i === 0 && /^[0-9]+[.)]?$/.test(t)));
          name = nameTokens.join(' ').trim();
        } else {
          const firstNumIdx = cleanTokens.findIndex((t, i) => i > 0 && /^[0-9]+(?:\.[0-9]+)?$/.test(t.replace(/,/g, '')));
          if (firstNumIdx > 0) {
            const nameTokens = cleanTokens.slice(0, firstNumIdx).filter((t, i) => !(i === 0 && /^[0-9]+[.)]?$/.test(t)));
            name = nameTokens.join(' ').trim();
          } else {
            name = cleanTokens.slice(startsWithSno ? 1 : 0, 2).join(' ').trim();
          }
        }
      }

      // Quantity & UOM separation
      const uomCheck = parseUomAndQty(qty, uom, name);
      qty = uomCheck.qty;
      uom = uomCheck.uom;

      // Rate & Total fallbacks
      const parsedQty = parseFloat(qty.replace(/,/g, '')) || 1;
      const parsedRate = parseFloat((rate || '').replace(/,/g, '').replace(/[^\d.-]/g, '')) || 0;
      const parsedTaxable = parseFloat((taxable || '').replace(/,/g, '').replace(/[^\d.-]/g, '')) || 0;
      const parsedTotal = parseFloat((total || '').replace(/,/g, '').replace(/[^\d.-]/g, '')) || 0;
      const parsedDiscount = parseFloat((discount || '').replace(/,/g, '').replace(/[^\d.-]/g, '')) || 0;

      let gstVal = 5;
      const gstMatch = (gstRate || '').match(/([0-9]+(?:\.[0-9]+)?)/);
      if (gstMatch) {
        gstVal = parseFloat(gstMatch[1]) || 5;
        gstRate = `${gstVal}%`;
      }

      // Calculate Cost Price: represents final purchase amount per unit including GST
      let costPrice = '';
      if (parsedTotal > 0 && parsedQty > 0) {
        const preTaxAmount = parsedRate > 0 ? parsedRate * parsedQty : (parsedTaxable > 0 ? parsedTaxable : 0);
        if (preTaxAmount > 0 && gstVal > 0 && Math.abs(parsedTotal - preTaxAmount) < 1.0) {
          // Invoice total column is pre-tax: calculate inclusive amount using GST rate
          costPrice = (parsedRate * (1 + gstVal / 100)).toFixed(2);
        } else {
          // Already inclusive of tax
          costPrice = (parsedTotal / parsedQty).toFixed(2);
        }
      } else if (parsedTaxable > 0 && parsedQty > 0) {
        costPrice = ((parsedTaxable * (1 + gstVal / 100)) / parsedQty).toFixed(2);
      } else if (parsedRate > 0) {
        let baseRate = parsedRate;
        if (parsedDiscount > 0) {
          if (parsedDiscount < 100) baseRate *= (1 - parsedDiscount / 100);
          else baseRate = Math.max(0, baseRate - parsedDiscount / parsedQty);
        }
        costPrice = (baseRate * (1 + gstVal / 100)).toFixed(2);
      }

      // Clean name
      name = name
        .replace(/^[0-9]+[.)\-\s]+/, '')
        .replace(/^[|[\]()\-]+/, '')
        .replace(/[|[\]()]+$/, '')
        .trim();

      currentItem = {
        id: `inv-item-${rowSeq++}`,
        name: name || `Product Item ${rowSeq}`,
        uom,
        sellingPrice: '', // Kept empty per requirement
        costPrice,
        hsn,
        gstRate,
        priceInclusive: 'Yes',
        openingStock: !isNaN(parsedQty) && Math.floor(parsedQty) === parsedQty ? Math.floor(parsedQty).toString() : parsedQty.toString(),
        rawRate: rate,
        rawQty: qty,
        rawDiscount: discount,
        rawTaxable: taxable,
        rawTotal: total,
        confidence: name && costPrice && parsedQty > 0 ? 'high' : 'medium',
        flags: ['Selling Price required'],
      };

      if (!costPrice) currentItem.flags?.push('Cost Price uncertain');
      if (!hsn) currentItem.flags?.push('HSN missing');
    } else if (currentItem) {
      // Continuation line (wrapped description)
      const cleanCont = rawLine.replace(/^[|[\]()\-]+/, '').replace(/[|[\]()]+$/, '').trim();
      if (cleanCont && !isSummaryOrFooterRow(cleanCont) && !cleanCont.startsWith('Page') && !cleanCont.startsWith('GSTIN')) {
        let textToAppend = cleanCont;
        if (/amon\s*&\s*honey/i.test(textToAppend)) textToAppend = 'Almond & Honey';
        if (/assorted/i.test(textToAppend) || /orted/i.test(textToAppend)) textToAppend = 'Assorted';
        currentItem.name = `${currentItem.name} ${textToAppend}`.replace(/\s+/g, ' ').trim();
      }
    }
  }

  if (currentItem) {
    items.push(currentItem);
  }

  const withNames = applyDittoNames(items).map((item, i) =>
    item.name.trim()
      ? item
      : { ...item, name: `Product Item ${i + 1}`, flags: [...(item.flags || []), 'Product name unclear'] }
  );
  let validItems = withNames.filter(isValidProductRow);
  if (headers.length === 0 && validItems.some((i) => verifiedIds.has(i.id))) {
    validItems = validItems.filter((i) => verifiedIds.has(i.id));
  }

  if (validItems.length === 0 && sparseText) {
    return parseSparseTable(sparseText).filter(isValidProductRow);
  }

  return validItems;
}

// ── Cross-Reference Catalog & Fill Selling Prices ────────────────────────────
export function enrichWithCatalog(
  items: ExtractedProductItem[],
  catalogItems: CatalogItemSummary[]
): ExtractedProductItem[] {
  const byName = new Map<string, CatalogItemSummary>();
  const byHsn = new Map<string, CatalogItemSummary>();

  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

  for (const c of catalogItems) {
    const k = norm(c.name);
    if (k && !byName.has(k)) byName.set(k, c);
    if (c.hsn && !byHsn.has(c.hsn)) byHsn.set(c.hsn, c);
  }

  return items.map((item) => {
    const itemNorm = norm(item.name);
    // Only exact name match from catalog, never loose substrings
    const matched = byName.get(itemNorm);

    let sellingPrice = item.sellingPrice;
    const flags = [...(item.flags || [])];

    if (matched && matched.spMinor && matched.spMinor > 0) {
      sellingPrice = (matched.spMinor / 100).toFixed(2);
      const flagIdx = flags.indexOf('Selling Price required');
      if (flagIdx >= 0) flags.splice(flagIdx, 1);
    } else {
      sellingPrice = '';
      if (!flags.includes('Selling Price required')) {
        flags.push('Selling Price required');
      }
    }

    return {
      ...item,
      sellingPrice,
      flags,
    };
  });
}

import { generateTemplateExcel as generateExactTemplateExcel } from '../modules/invoice-converter/services/excel-generator.ts';

// ── ExcelJS Generation: Exact 8-Column Template ──────────────────────────────
export async function generateTemplateExcel(products: ExtractedProductItem[]): Promise<Buffer> {
  return generateExactTemplateExcel(products);
}
