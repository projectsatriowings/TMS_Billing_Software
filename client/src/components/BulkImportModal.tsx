/**
 * Advanced Bulk Product Import Wizard
 *
 * Designed for Supermarket & Retail Supplier Invoice / Catalog Imports.
 *
 * Key Capabilities:
 * A. Simplified 8-column supplier format (Product Name, UOM, Selling Price, Cost Price, HSN, GST, Inclusive, Opening Stock)
 * B. Automatic readable SKU generation with collision avoidance & manual editing
 * C. Automatic category suggestion using database categories and keyword matching
 * D. Restock vs New Product classification with duplicate & ambiguous match detection
 * E. Safe stock handling: adds incoming stock to existing stock on restocks; initializes stock on new products
 * F. Price change alerts on restocks with optional price updates
 * G. Barcode integration: internal EAN-13 generation for new products, preserved barcodes on restocks
 * H. Rich interactive preview table with live status filtering, inline errors, and stock calculations
 * I. Atomic transactional import with idempotency protection against double submission
 */

import React, { useState, useRef, useCallback, useMemo, useEffect } from 'react';
import * as XLSX from 'xlsx';
import { Crown } from 'lucide-react';
import {
  api,
  bulkImportItems,
  fetchItemByBarcode,
  getActiveBranchScope,
  type BulkImportRow,
  type BulkImportResult,
  type Category,
  type Item,
  type Party,
  type ProductVariant,
} from '../api';
import {
  generateShortSku,
  generateUniqueShortSku,
  generateUniqueSku,
  suggestCategory,
  matchProductToCatalog,
  type MatchCandidate,
  renderBarcodeSvg,
  generateUniqueInternalBarcode,
  isValidEan13,
  extractPackSize,
  normalizeProductName,
  classifyProductNature,
  type ProductNature,
  type NatureConfidence,
  compareProductPrices,
  type PriceComparison,
  parseImportNumeric,
  parseImportMoneyMinor,
  parseImportQtyMilli,
} from '../../../shared/bulkImport.ts';
import { ScanManufacturerBarcodeModal } from './ScanManufacturerBarcodeModal.tsx';
import { fileToOptimizedDataUrl, resolveDriveImageUrl, isGoogleDriveUrl, handleProductImageError } from '../imageUtils';
import { type BarcodeTargetItem } from '../../../shared/barcodeScannerUtils.ts';

/**
 * Finds an active category from a stored label: a plain name ("Shirts") or a hierarchy label
 * ("Men's Wear → Shirts", "Men's Wear > Shirts", "Men's Wear / Shirts"). With duplicate
 * subcategory names, the parent in the label decides which one is meant.
 */
function findCategoryByLabel<T extends { id: string; name: string; parentName?: string | null }>(
  cats: T[],
  label: string | null | undefined
): T | undefined {
  const raw = (label || '').trim();
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  const byId = cats.find((c) => c.id === raw);
  if (byId) return byId;
  const parts = raw.split(/\s*(?:→|->|>|\/)\s*/).filter(Boolean);
  if (parts.length >= 2) {
    const leaf = parts[parts.length - 1].toLowerCase();
    const parent = parts[parts.length - 2].toLowerCase();
    const exact = cats.find((c) => c.name.toLowerCase() === leaf && (c.parentName || '').toLowerCase() === parent);
    if (exact) return exact;
    const leafOnly = cats.find((c) => c.name.toLowerCase() === leaf);
    if (leafOnly) return leafOnly;
  }
  return cats.find((c) => c.name.toLowerCase() === lower);
}

/**
 * Parses an imported purchase date to YYYY-MM-DD. Accepts ISO (2026-11-28) and Indian day-first
 * dates (28-11-2026, 28/11/2026, 28.11.26). Anything else (e.g. a stray stock number "3") → ''.
 */
function parseImportDate(raw: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const valid = (y: number, m: number, d: number) => {
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d && y >= 1990 && y <= 2100;
  };
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return valid(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : '';
  }
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/);
  if (m) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return valid(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : '';
  }
  // Textual dates such as "28 Nov 2026" / "Nov 28, 2026" (must contain a month name and a 4-digit year)
  if (/[a-z]{3,}/i.test(s) && /\b\d{4}\b/.test(s)) {
    const dt = new Date(s);
    if (!isNaN(dt.getTime())) return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  }
  return '';
}

/** Dropdown label that tells duplicate subcategory names apart ("Men's Wear → Shirts"). */
function categoryOptionLabel(c: { name: string; parentName?: string | null }): string {
  return c.parentName ? `${c.parentName} → ${c.name}` : c.name;
}

/** Automatically derives standard textile/retail HSN code from product title and category when not in Excel */
function autoDeriveHsnFromName(name: string, category?: string): string {
  const q = `${name} ${category || ''}`.toLowerCase();
  if (q.includes('shirt') && !q.includes('t-shirt') && !q.includes('tshirt')) return '6205';
  if (q.includes('t-shirt') || q.includes('tshirt') || q.includes('vest') || q.includes('baniyan') || q.includes('tee')) return '6109';
  if (q.includes('kurti') || q.includes('kurta') || q.includes('frock') || q.includes('dress') || q.includes('gown')) return '6204';
  if (q.includes('pant') || q.includes('jeans') || q.includes('trouser') || q.includes('shorts') || q.includes('denim')) return '6203';
  if (q.includes('saree') || q.includes('sari')) return '5208';
  if (q.includes('chudidhar') || q.includes('churidar') || q.includes('salwar') || q.includes('legging')) return '6204';
  if (q.includes('nighty') || q.includes('nightdress') || q.includes('pajama')) return '6208';
  if (q.includes('innerwear') || q.includes('brief') || q.includes('underwear')) return '6107';
  if (q.includes('bra') || q.includes('brassiere')) return '6212';
  if (q.includes('towel') || q.includes('bedsheet') || q.includes('curtain') || q.includes('blanket')) return '6302';
  if (q.includes('dhoti') || q.includes('veshti') || q.includes('lungi')) return '5208';
  if (q.includes('slipper') || q.includes('chappal') || q.includes('sandals') || q.includes('shoe') || q.includes('footwear')) return '6402';
  if (q.includes('hair') || q.includes('dye') || q.includes('shampoo')) return '3305';
  if (q.includes('container') || q.includes('plastic') || q.includes('storage')) return '3924';
  if (q.includes('biscuit') || q.includes('cookie') || q.includes('rusk')) return '1905';
  return '';
}

const PackageBoxIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
    <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
    <line x1="12" y1="22.08" x2="12" y2="12" />
  </svg>
);

const FileSpreadsheetIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <polyline points="14 2 14 8 20 8" />
    <path d="M8 13h8" />
    <path d="M8 17h8" />
    <path d="M14 9v12" />
  </svg>
);

const UploadCloudIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242" />
    <path d="M12 12v9" />
    <path d="m16 16-4-4-4 4" />
  </svg>
);

const ClipboardPasteIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
    <rect x="8" y="2" width="8" height="4" rx="1" ry="1" />
    <path d="M8 12h8" />
    <path d="M8 16h6" />
  </svg>
);

const Edit3Icon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
  </svg>
);

const DownloadIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
);

const ImageIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
    <circle cx="8.5" cy="8.5" r="1.5" />
    <polyline points="21 15 16 10 5 21" />
  </svg>
);

const SparklesIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
    <path d="M5 3v4" />
    <path d="M19 17v4" />
    <path d="M3 5h4" />
    <path d="M17 19h4" />
  </svg>
);

const RefreshCwIcon = ({ size = 12, color = 'var(--primary)', spinning = false }: { size?: number; color?: string; spinning?: boolean }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke={color}
    strokeWidth="2.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={spinning ? 'bulk-spin' : undefined}
    style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}
  >
    <path d="M21 2v6h-6" />
    <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
    <path d="M3 22v-6h6" />
    <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
  </svg>
);

const AlertTriangleIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
    <line x1="12" y1="9" x2="12" y2="13" />
    <line x1="12" y1="17" x2="12.01" y2="17" />
  </svg>
);

const AlertCircleIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <circle cx="12" cy="12" r="10" />
    <line x1="12" y1="8" x2="12" y2="12" />
    <line x1="12" y1="16" x2="12.01" y2="16" />
  </svg>
);

const CheckCircleIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
    <polyline points="22 4 12 14.01 9 11.01" />
  </svg>
);

const CheckIcon = ({ size = 14, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <polyline points="20 6 9 17 4 12" />
  </svg>
);

const CopyIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </svg>
);

const CalendarIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
    <line x1="16" y1="2" x2="16" y2="6" />
    <line x1="8" y1="2" x2="8" y2="6" />
    <line x1="3" y1="10" x2="21" y2="10" />
  </svg>
);

const BarcodeIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="M3 5v14" />
    <path d="M8 5v14" />
    <path d="M12 5v14" />
    <path d="M17 5v14" />
    <path d="M21 5v14" />
  </svg>
);

const CameraIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
    <circle cx="12" cy="13" r="3" />
  </svg>
);

const TagIcon = ({ size = 14, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="m20.59 13.41-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z" />
    <line x1="7" y1="7" x2="7.01" y2="7" />
  </svg>
);

const StoreIcon = ({ size = 14, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="m2 7 4.41-4.41A2 2 0 0 1 7.83 2h8.34a2 2 0 0 1 1.42.59L22 7" />
    <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
    <path d="M15 22v-4a2 2 0 0 0-2-2h-2a2 2 0 0 0-2 2v4" />
    <path d="M2 7h20" />
  </svg>
);

const Trash2Icon = ({ size = 14, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    <line x1="10" y1="11" x2="10" y2="17" />
    <line x1="14" y1="11" x2="14" y2="17" />
  </svg>
);

const PlusIcon = ({ size = 14, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

const ArrowRightIcon = ({ size = 14, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <line x1="5" y1="12" x2="19" y2="12" />
    <polyline points="12 5 19 12 12 19" />
  </svg>
);

const ArrowLeftIcon = ({ size = 14, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <line x1="19" y1="12" x2="5" y2="12" />
    <polyline points="12 19 5 12 12 5" />
  </svg>
);

const ChevronRightIcon = ({ size = 14, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <polyline points="9 18 15 12 9 6" />
  </svg>
);

const CloseXIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </svg>
);

const LinkIcon = ({ size = 14, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
  </svg>
);

const RotateCcwIcon = ({ size = 14, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
    <path d="M3 3v5h5" />
  </svg>
);

const FileTextIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <polyline points="14 2 14 8 20 8" />
    <line x1="16" y1="13" x2="8" y2="13" />
    <line x1="16" y1="17" x2="8" y2="17" />
    <polyline points="10 9 9 9 8 9" />
  </svg>
);

const LayersIcon = ({ size = 14, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <polygon points="12 2 2 7 12 12 22 7 12 2" />
    <polyline points="2 17 12 22 22 17" />
    <polyline points="2 12 12 17 22 12" />
  </svg>
);

const TruckIcon = ({ size = 16, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <rect x="1" y="3" width="15" height="13" />
    <polygon points="16 8 20 8 23 11 23 16 16 16 16 8" />
    <circle cx="5.5" cy="18.5" r="2.5" />
    <circle cx="18.5" cy="18.5" r="2.5" />
  </svg>
);

const ChevronDownIcon = ({ size = 12, color = 'currentColor' }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}>
    <polyline points="6 9 12 15 18 9" />
  </svg>
);

// ── GST rate options ──────────────────────────────────────────────────────────
export const GST_RATE_OPTIONS = [
  { bp: 0, label: '0%', value: '0' },
  { bp: 250, label: '2.5%', value: '2.5' },
  { bp: 500, label: '5%', value: '5' },
  { bp: 1200, label: '12%', value: '12' },
  { bp: 1800, label: '18%', value: '18' },
  { bp: 2800, label: '28%', value: '28' },
];

export const VALID_GST_BPS = new Set([0, 250, 500, 1200, 1800, 2800]);

// ── Standard Units of measurement ─────────────────────────────────────────────
export const UOM_OPTIONS = [
  { code: 'pcs', label: 'Pieces (pcs)' },
  { code: 'box', label: 'Box (box)' },
  { code: 'pack', label: 'Pack (pack)' },
  { code: 'm', label: 'Metre (m)' },
];

// ── Textile & General Retail Excel / CSV Template Columns ───────────────────
export const TEMPLATE_COLUMNS = [
  'Product Name',
  'Size',
  'Cost',
  'Stock',
  'Purchase Date',
];

export const SAMPLE_SUPPLIER_ROWS = [
  ["Men's Cotton Formal Shirt", 'M', '350', '25', new Date().toISOString().split('T')[0]],
  ["Men's Cotton Formal Shirt", 'L', '350', '25', new Date().toISOString().split('T')[0]],
  ["Men's Cotton Formal Shirt", 'XL', '370', '12', new Date().toISOString().split('T')[0]],
  ['Floral Printed Kurti', 'M', '220', '40', new Date().toISOString().split('T')[0]],
  ['Floral Printed Kurti', 'L', '220', '20', new Date().toISOString().split('T')[0]],
  ['Boys Denim Shorts', '30', '180', '30', new Date().toISOString().split('T')[0]],
  ['Boys Denim Shorts', '32', '190', '15', new Date().toISOString().split('T')[0]],
  ["Men's Rubber Slippers", '8', '75', '50', new Date().toISOString().split('T')[0]],
  ["Men's Rubber Slippers", '9', '80', '30', new Date().toISOString().split('T')[0]],
  ['5L Plastic Storage Container', 'Free Size', '110', '20', new Date().toISOString().split('T')[0]],
];

export function isUrlOrDriveLink(val: string | null | undefined): boolean {
  if (!val) return false;
  const s = String(val).trim().toLowerCase();
  return (
    s.startsWith('http://') ||
    s.startsWith('https://') ||
    s.includes('drive.google.') ||
    s.includes('docs.google.') ||
    s.includes('googleusercontent.com') ||
    s.includes('dropbox.com') ||
    isGoogleDriveUrl(val)
  );
}

// ── Types ─────────────────────────────────────────────────────────────────────
export type WizardStep = 'choose' | 'review' | 'confirm' | 'results';
export type RowFilter = 'all' | 'new' | 'variant' | 'restock' | 'ambiguous' | 'duplicate' | 'error';
export type RowStatus = 'NEW_PRODUCT' | 'NEW_VARIANT' | 'RESTOCK' | 'AMBIGUOUS' | 'DUPLICATE' | 'ERROR';

export interface RowErrorItem {
  field?: 'name' | 'sellingPrice' | 'costPrice' | 'gstRate' | 'unit' | 'sku' | 'openingStock' | 'category' | 'barcode' | 'reorderLevel';
  message: string;
  isDuplicate?: boolean;
}

export interface GridRow {
  _id: number;
  rowNum: number;
  name: string;
  sku: string;
  isSkuManuallyEdited: boolean;
  barcode: string;
  barcodeType: 'INTERNAL' | 'MANUFACTURER' | null;
  isBarcodeAutoGenerated: boolean;
  barcodeError?: string;
  scannedInSession?: boolean;
  additionalBarcodes?: { barcode: string; barcodeType: 'INTERNAL' | 'MANUFACTURER' }[];
  productNature: ProductNature;
  natureConfidence: NatureConfidence;
  isNatureManuallyEdited?: boolean;
  imageUrl?: string;
  category: string;
  categoryId: string;
  isCategoryManuallyEdited: boolean;
  subcategory?: string;
  subcategoryId?: string;
  productType?: string;
  size?: string;
  colour?: string;
  purchaseDate?: string;
  material?: string;
  designPattern?: string;
  description?: string;
  unit: string;
  sellingPrice: string;
  costPrice: string;
  mrp?: string;
  offerPercentage?: string;
  supplierName?: string;
  supplierId?: string;
  hsn: string;
  gstRate: string; // e.g. "5%", "12%"
  taxInclusive: boolean;
  openingStock: string;
  reorderLevel: string;
  reorderLevelModified?: boolean;

  // Matching & restock state
  status: RowStatus;
  matchedItem: MatchCandidate | null;
  candidates: MatchCandidate[];
  resolution?: 'LINK' | 'NEW' | null;
  priceComparison?: PriceComparison | null;
  isUserActionManual?: boolean;
  updatePrices: boolean; // whether to update pricing on restock

  // Validation details
  errors: RowErrorItem[];
}

interface Props {
  categories: Category[];
  existingItems?: Item[];
  shopName?: string;
  branchId?: string | null;
  suppliers?: Party[];
  onClose: () => void;
  onImportDone: () => void;
  onOpenSupplierInvoiceConverter?: () => void;
  initialSupplierRows?: string[][] | null;
  initialSourceLabel?: string;
  initialSupplierName?: string;
  initialSupplierInvoiceNumber?: string;
  maxProductsLimit?: number | null;
  unlimitedProducts?: boolean;
  onUpgradePlan?: (featureLabel?: string) => void;
}

// ── Helper functions ──────────────────────────────────────────────────────────

const SCIENTIFIC_NOTATION_RE = /^[0-9]+(\.[0-9]+)?[eE]\+[0-9]+$/;

export function parseGstToBp(raw: string): number | null {
  if (!raw || !raw.trim()) return 500; // default 5%
  const clean = raw.replace('%', '').trim();
  const num = parseImportNumeric(clean);
  if (num === null || !Number.isFinite(num)) return null;
  if (num > 0 && num < 1) {
    const bp = Math.round(num * 10000);
    return VALID_GST_BPS.has(bp) ? bp : null;
  }
  const bp = Math.round(num * 100);
  return VALID_GST_BPS.has(bp) ? bp : null;
}

export function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { field += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if ((ch === ',' || ch === '\t') && !inQuotes) {
      result.push(field); field = '';
    } else {
      field += ch;
    }
  }
  result.push(field);
  return result.map((f) => f.trim());
}

export function downloadCsv(filename: string, headers: string[], rows: (string | number)[][]): void {
  const escape = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [headers, ...rows].map((r) => r.map(escape).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

export function downloadExcelTemplate(): void {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([TEMPLATE_COLUMNS, ...SAMPLE_SUPPLIER_ROWS]);
  XLSX.utils.book_append_sheet(wb, ws, 'Supplier Products');
  XLSX.writeFile(wb, 'supplier_product_import_template.xlsx');
}

// ── Main Component ────────────────────────────────────────────────────────────

export function BulkImportModal({ categories, existingItems = [], shopName, branchId, suppliers, onClose, onImportDone, onOpenSupplierInvoiceConverter, initialSupplierRows, initialSourceLabel, initialSupplierName, initialSupplierInvoiceNumber, maxProductsLimit, unlimitedProducts = true, onUpgradePlan }: Props) {
  const [step, setStep] = useState<WizardStep>('choose');
  const [importSource, setImportSource] = useState<string>('Uploaded File');
  const [activeTab, setActiveTab] = useState<'upload' | 'paste' | 'manual'>('upload');
  const [fileName, setFileName] = useState('');
  const [pasteText, setPasteText] = useState('');
  const [parseError, setParseError] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // ── Global Supplier Selection State ─────────────────────────────────────────
  const [suppliersList, setSuppliersList] = useState<Party[]>(suppliers || []);
  const [loadingSuppliers, setLoadingSuppliers] = useState(false);
  const [selectedSupplierId, setSelectedSupplierId] = useState<string>('');
  const [supplierInvoiceNumber, setSupplierInvoiceNumber] = useState<string>(initialSupplierInvoiceNumber || '');
  const [gstAmountRupees, setGstAmountRupees] = useState<string>('0.00');
  const [supplierSearchText, setSupplierSearchText] = useState(initialSupplierName || '');
  const [isSupplierDropdownOpen, setIsSupplierDropdownOpen] = useState(false);
  const [supplierDropDirection, setSupplierDropDirection] = useState<'down' | 'up'>('down');
  const supplierDropdownRef = useRef<HTMLDivElement>(null);

  // ── Matched Supplier Replacements State for Invoice Matching ──────────────────
  const [matchedReplacements, setMatchedReplacements] = useState<any[]>([]);
  const [loadingReplacements, setLoadingReplacements] = useState(false);

  useEffect(() => {
    const inv = supplierInvoiceNumber.trim();
    if (!inv) {
      setMatchedReplacements([]);
      return;
    }
    let active = true;
    setLoadingReplacements(true);
    api<{ invoiceNo: string; replacements: any[]; totalAlreadyReceivedMilli: number }>(
      `/api/inventory/supplier-replacements/by-invoice?invoiceNo=${encodeURIComponent(inv)}`
    )
      .then((res) => {
        if (active && res && Array.isArray(res.replacements)) {
          setMatchedReplacements(res.replacements);
        }
      })
      .catch((err) => {
        console.warn('Failed to load supplier replacement receipts by invoice:', err);
        if (active) setMatchedReplacements([]);
      })
      .finally(() => {
        if (active) setLoadingReplacements(false);
      });

    return () => {
      active = false;
    };
  }, [supplierInvoiceNumber]);

  const getRowReplacementReconciliation = useCallback(
    (row: GridRow) => {
      if (!matchedReplacements || matchedReplacements.length === 0) return null;

      const rowNormName = (row.name || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
      const rowSize = (row.size || 'Free Size').trim().toLowerCase();
      const parentId = row.matchedItem?.id;

      const rep = matchedReplacements.find((r) => {
        const repName = (r.item_name || r.itemName || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
        const idMatches = Boolean(parentId && r.replacement_item_id && r.replacement_item_id === parentId);
        const nameMatches = Boolean(rowNormName && repName && (rowNormName === repName || rowNormName.includes(repName) || repName.includes(rowNormName)));
        if (!idMatches && !nameMatches) return false;

        if (r.size && r.size.trim()) {
          const repSize = r.size.trim().toLowerCase();
          if (repSize !== rowSize && repSize !== 'free size' && rowSize !== 'free size') {
            return false;
          }
        }
        return true;
      });

      if (!rep) return null;

      const deliveredQty = Number(rep.delivered_qty_milli || 0) / 1000;
      const claimedQty = Number(rep.claimed_qty_milli || 0) / 1000;
      const extraQty = Number(rep.extra_qty_milli || 0) / 1000;
      const alreadyReceivedQty = Number(rep.total_saleable_qty_milli || 0) / 1000;
      const remainingReconcilable = Number(rep.remaining_reconcilable_qty_milli ?? (Number(rep.total_saleable_qty_milli || 0) - Number(rep.reconciled_qty_milli || 0))) / 1000;
      const excelQty = parseImportNumeric(row.openingStock) || 0;

      const reconciledQty = Math.min(excelQty, Math.max(0, remainingReconcilable));
      const remainingImportQty = Math.max(0, excelQty - reconciledQty);
      const isFullyReconciled = excelQty > 0 && remainingImportQty === 0;
      const isPartiallyReconciled = excelQty > 0 && reconciledQty > 0 && remainingImportQty > 0;
      const isDiscrepant = excelQty < alreadyReceivedQty;

      return {
        rep,
        deliveredQty,
        claimedQty,
        extraQty,
        alreadyReceivedQty,
        remainingReconcilable,
        excelQty,
        reconciledQty,
        remainingImportQty,
        isFullyReconciled,
        isPartiallyReconciled,
        isDiscrepant,
        replacementNumber: rep.replacement_number || 'REP',
        extraClassification: rep.extra_classification,
      };
    },
    [matchedReplacements],
  );

  useEffect(() => {
    if (isSupplierDropdownOpen && supplierDropdownRef.current) {
      const rect = supplierDropdownRef.current.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      const spaceAbove = rect.top;
      if (spaceBelow < 290 && spaceAbove > spaceBelow) {
        setSupplierDropDirection('up');
      } else {
        setSupplierDropDirection('down');
      }
    }
  }, [isSupplierDropdownOpen]);

  const loadSuppliers = useCallback(async () => {
    setLoadingSuppliers(true);
    try {
      const res = await api<{ parties: Party[] }>('/api/parties?type=supplier');
      if (res && Array.isArray(res.parties)) {
        const activeSuppliers = res.parties.filter((p) => p.type === 'supplier' && p.active !== false);
        setSuppliersList(activeSuppliers);
      }
    } catch (err) {
      console.error('Failed to load suppliers:', err);
    } finally {
      setLoadingSuppliers(false);
    }
  }, []);

  useEffect(() => {
    loadSuppliers();
  }, [loadSuppliers]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (supplierDropdownRef.current && !supplierDropdownRef.current.contains(event.target as Node)) {
        setIsSupplierDropdownOpen(false);
      }
    };
    if (isSupplierDropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isSupplierDropdownOpen]);

  const selectedSupplier = useMemo(() => {
    if (selectedSupplierId) {
      return suppliersList.find((s) => s.id === selectedSupplierId) || null;
    }
    const q = supplierSearchText.trim().toLowerCase();
    if (!q) return null;
    return suppliersList.find((s) => s.name.trim().toLowerCase() === q) || null;
  }, [suppliersList, selectedSupplierId, supplierSearchText]);

  const effectiveSupplierName = (supplierSearchText.trim() || selectedSupplier?.name || '').trim();

  const filteredSuppliers = useMemo(() => {
    if (!supplierSearchText.trim()) return suppliersList;
    const q = supplierSearchText.toLowerCase().trim();
    return suppliersList.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.phone && s.phone.includes(q)) ||
        (s.gstin && s.gstin.toLowerCase().includes(q)),
    );
  }, [suppliersList, supplierSearchText]);

  // Determine active branch scope for collision avoidance and barcode isolation
  const activeBranchId = useMemo(() => {
    if (branchId && branchId.toLowerCase() !== 'all') return branchId;
    const globalScope = getActiveBranchScope();
    return (globalScope && globalScope.toLowerCase() !== 'all') ? globalScope : null;
  }, [branchId]);

  // Branch-scoped items: when a branch is selected, include items associated with this branch or tenant-wide items
  const branchScopedItems = useMemo(() => {
    if (!activeBranchId) return existingItems;
    const activeLower = activeBranchId.toLowerCase();
    const filtered = existingItems.filter((it) => {
      const bId = (it.branchId || '').toLowerCase();
      const bCode = (it.branchCode || '').toLowerCase();
      return !bId || bId === 'all' || bId === activeLower || bCode === activeLower;
    });
    return filtered.length > 0 ? filtered : existingItems;
  }, [existingItems, activeBranchId]);

  // Generate unique batch ID for idempotency protection against double submission
  const importBatchId = useRef(`imp_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`);

  // Global preference: update prices on restock
  const [globalUpdatePrices, setGlobalUpdatePrices] = useState(true);

  // Global preference: reorder level (default 20)
  const [globalReorderLevel, setGlobalReorderLevel] = useState<string>('20');

  // Selected rows for reorder level application
  const [selectedRowIds, setSelectedRowIds] = useState<Set<number>>(new Set());

  // Toast notification state
  const [toast, setToast] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const toastTimeoutRef = useRef<number | null>(null);

  const showToast = useCallback((t: { type: 'success' | 'error'; message: string }) => {
    if (toastTimeoutRef.current) {
      window.clearTimeout(toastTimeoutRef.current);
      toastTimeoutRef.current = null;
    }
    setToast(t);
    toastTimeoutRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimeoutRef.current = null;
    }, 3000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimeoutRef.current) {
        window.clearTimeout(toastTimeoutRef.current);
      }
    };
  }, []);

  // Rows and filter
  const [rawRows, setRawRows] = useState<Omit<GridRow, 'status' | 'errors'>[]>([]);
  const [filter, setFilter] = useState<RowFilter>('all');
  const [barcodeValidationActive, setBarcodeValidationActive] = useState(false);
  const [priceValidationActive, setPriceValidationActive] = useState(false);
  const nextId = useRef(1);

  // Submission state
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [apiError, setApiError] = useState('');
  const [importResult, setImportResult] = useState<BulkImportResult | null>(null);
  const [editingImageRow, setEditingImageRow] = useState<{ rowId: number; name: string; currentUrl?: string } | null>(null);
  const [tempRowImageUrl, setTempRowImageUrl] = useState('');
  const [isOptimizingRowImage, setIsOptimizingRowImage] = useState(false);

  // Prevent background page from scrolling while Bulk Import Modal is open
  useEffect(() => {
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = originalOverflow;
    };
  }, []);

  // Barcode Workflow State
  const [barcodeWorkflow, setBarcodeWorkflow] = useState<'generate' | 'scan'>('generate');

  // Pre-index existing items for matching
  const catalogCandidates: MatchCandidate[] = useMemo(() => {
    const pool = existingItems && existingItems.length > 0 ? existingItems : branchScopedItems;
    return pool.map((it) => ({
      id: it.id,
      name: it.name,
      sku: it.sku || null,
      barcode: it.barcode || null,
      barcodeType: (it.barcodeType || (it as any).barcode_type || null) as ('INTERNAL' | 'MANUFACTURER' | null),
      barcodes: (it.barcodes || (it as any).all_barcodes || []).map((b: any) => ({
        id: b.id,
        barcode: b.barcode,
        barcodeType: (b.barcodeType || b.barcode_type || 'INTERNAL') as ('INTERNAL' | 'MANUFACTURER'),
        branchId: b.branchId || b.branch_id || null,
      })),
      category: it.category || null,
      unit: it.unit || 'pcs',
      priceMinor: it.priceMinor,
      costMinor: it.costMinor ?? 0,
      currentStockMilli: it.currentStockMilli ?? 0,
      taxRateBp: it.taxRateBp ?? 500,
      taxInclusive: false,
      hsn: it.hsn || null,
      packSize: extractPackSize(it.name)?.raw || it.unit,
      imageUrl: it.imageUrl || (it as any).image || null,
      reorderMilli: it.reorderMilli ?? it.reorderLevelMilli ?? (it as any).reorder_milli ?? null,
    }));
  }, [existingItems, branchScopedItems]);

  const existingSkusSet = useMemo(() => {
    const s = new Set<string>();
    const pool = existingItems && existingItems.length > 0 ? existingItems : branchScopedItems;
    for (const it of pool) {
      if (it.sku && it.sku.trim()) s.add(it.sku.trim().toLowerCase());
      if (it.variants) {
        for (const v of it.variants) {
          if (v.sku && v.sku.trim()) s.add(v.sku.trim().toLowerCase());
        }
      }
    }
    return s;
  }, [existingItems, branchScopedItems]);

  const existingBarcodesSet = useMemo(() => {
    const s = new Set<string>();
    const pool = existingItems && existingItems.length > 0 ? existingItems : branchScopedItems;
    for (const it of pool) {
      if (it.barcode && it.barcode.trim()) s.add(it.barcode.trim());
      if (it.barcodes) {
        for (const b of it.barcodes) {
          if (b.barcode && b.barcode.trim()) s.add(b.barcode.trim());
        }
      }
      if (it.variants) {
        for (const v of it.variants) {
          if (v.barcode && v.barcode.trim()) s.add(v.barcode.trim());
        }
      }
    }
    return s;
  }, [existingItems, branchScopedItems]);

  // Dynamic store categories loaded from database
  const [categoryList, setCategoryList] = useState<Category[]>(categories || []);
  const [isRefreshingCats, setIsRefreshingCats] = useState(false);

  // Load fresh categories from database on mount and whenever refreshed
  const loadCategoriesFromDb = useCallback(async (autoSuggestMissing = false) => {
    try {
      setIsRefreshingCats(true);
      const res = await api<{ categories: Category[] }>('/api/categories');
      if (res?.categories) {
        setCategoryList(res.categories);
        if (autoSuggestMissing) {
          const freshActiveCats = res.categories.filter((c) => c.active !== false);
          setRawRows((prev) =>
            prev.map((r) => {
              // 1. If restock, retain the matched catalog item's own stored category when it is active.
              // (Only the catalog item's category — never re-resolve the row's suggested name, because
              // duplicate names like "Shirts" under Men's Wear and Boys' Wear would pick the wrong one.)
              const matchedCatLabel = (r.matchedItem?.category || '').trim();
              if (r.matchedItem && matchedCatLabel) {
                const foundInActive = findCategoryByLabel(freshActiveCats, matchedCatLabel);
                if (foundInActive) {
                  return {
                    ...r,
                    categoryId: foundInActive.id,
                    category: foundInActive.name,
                  };
                }
              }

              // 2. If user manually selected a category, preserve it (by id) if still active
              if (r.isCategoryManuallyEdited && (r.categoryId || r.category)) {
                const stillActive =
                  (r.categoryId ? freshActiveCats.find((c) => c.id === r.categoryId) : undefined) ||
                  (!r.categoryId ? findCategoryByLabel(freshActiveCats, r.category) : undefined);
                if (stillActive) {
                  return { ...r, categoryId: stillActive.id, category: stillActive.name };
                }
              }

              // 3. Otherwise auto-suggest using latest active categories
              if (!r.isCategoryManuallyEdited || (!r.categoryId && !r.category)) {
                if (r.name) {
                  const sug = suggestCategory(r.name, freshActiveCats);
                  if (sug) {
                    return { ...r, categoryId: sug.id, category: sug.name };
                  }
                }
              }

              return r;
            })
          );
        }
      }
    } catch (err) {
      console.error('Failed to load categories:', err);
    } finally {
      setIsRefreshingCats(false);
    }
  }, []);

  useEffect(() => {
    loadCategoriesFromDb(true);
  }, [loadCategoriesFromDb]);

  // Active store categories
  const activeCategories = useMemo(() => {
    return categoryList.filter((c) => c.active !== false);
  }, [categoryList]);

  // Pre-index existing parent products and existing variant combinations for fast variant matching
  const existingParentByName = useMemo(() => {
    const m = new Map<string, Item>();
    const pool = existingItems && existingItems.length > 0 ? existingItems : branchScopedItems;
    for (const it of pool) {
      if (it.name) {
        const k = it.name.trim().toLowerCase();
        const prev = m.get(k);
        if (!prev) {
          m.set(k, it);
        } else {
          // If multiple records share the same name, prefer the one with variants or higher stock
          const prevVarCount = (prev.variants || []).length;
          const newVarCount = (it.variants || []).length;
          const prevStock = prev.currentStockMilli ?? (prev as any).current_stock_milli ?? 0;
          const newStock = it.currentStockMilli ?? (it as any).current_stock_milli ?? 0;
          if (newVarCount > prevVarCount || (newVarCount === prevVarCount && newStock > prevStock)) {
            m.set(k, it);
          }
        }
      }
    }
    return m;
  }, [existingItems, branchScopedItems]);

  const findMatchingVariant = useCallback(
    (
      fullItem: Item | MatchCandidate | null | undefined,
      size?: string | null,
      colour?: string | null
    ): ProductVariant | null => {
      if (!fullItem) return null;
      const targetSize = (size || 'Free Size').trim().toLowerCase();
      const targetColour = (colour || '').trim().toLowerCase();

      const variants = (fullItem as any).variants || [];
      if (variants.length > 0) {
        if (targetColour) {
          const matchBoth = variants.find((v: any) => {
            const vSize = (v.size || 'Free Size').trim().toLowerCase();
            const vColour = (v.colour || '').trim().toLowerCase();
            return vSize === targetSize && vColour === targetColour;
          });
          if (matchBoth) return matchBoth;
        }
        const matchSize = variants.find((v: any) => {
          const vSize = (v.size || 'Free Size').trim().toLowerCase();
          return vSize === targetSize;
        });
        if (matchSize) return matchSize;
        return null;
      }

      // Simple product (no variants array or empty)
      const pSize = ((fullItem as any).size || 'Free Size').trim().toLowerCase();
      const pColour = ((fullItem as any).colour || '').trim().toLowerCase();
      if (pSize === targetSize && (!targetColour || !pColour || pColour === targetColour)) {
        return {
          id: fullItem.id,
          productId: fullItem.id,
          size: (fullItem as any).size || 'Free Size',
          colour: (fullItem as any).colour || null,
          sku: (fullItem as any).sku || null,
          barcode: (fullItem as any).barcode || null,
          costMinor: (fullItem as any).costMinor ?? (fullItem as any).cost_minor ?? 0,
          priceMinor: (fullItem as any).priceMinor ?? (fullItem as any).price_minor ?? 0,
          stockMilli: (fullItem as any).currentStockMilli ?? (fullItem as any).current_stock_milli ?? 0,
          active: true,
        } as ProductVariant;
      }

      return null;
    },
    []
  );

  const existingVariantKeySet = useMemo(() => {
    const s = new Set<string>();
    const pool = existingItems && existingItems.length > 0 ? existingItems : branchScopedItems;
    for (const it of pool) {
      const pKey = it.name.trim().toLowerCase();
      if (it.variants && it.variants.length > 0) {
        for (const v of it.variants) {
          const sKey = (v.size || 'Free Size').trim().toLowerCase();
          const cKey = (v.colour || '').trim().toLowerCase();
          s.add(`${pKey}__${sKey}`);
          if (cKey) s.add(`${pKey}__${sKey}__${cKey}`);
        }
      } else {
        const sKey = (it.size || 'Free Size').trim().toLowerCase();
        const cKey = (it.colour || '').trim().toLowerCase();
        s.add(`${pKey}__${sKey}`);
        if (cKey) s.add(`${pKey}__${sKey}__${cKey}`);
      }
    }
    return s;
  }, [existingItems, branchScopedItems]);

  // ── Compute Classification & Validation for all rows ────────────────────────
  const validatedRows: GridRow[] = useMemo(() => {
    const seenParentProducts = new Map<string, number>(); // normName -> first rowNum that introduced parent
    const seenVariants = new Map<string, number>();       // normName__size -> first rowNum
    const seenSkus = new Map<string, number>();           // lower(sku) -> rowNum
    const seenBarcodes = new Map<string, number>();       // barcode -> rowNum

    return rawRows.map((r) => {
      const errors: RowErrorItem[] = [];
      let isDuplicateInFile = false;

      // 1. Validate Product Name
      if (!r.name.trim()) {
        errors.push({ field: 'name', message: 'Product name is required' });
      } else if (r.name.length > 120) {
        errors.push({ field: 'name', message: 'Product name exceeds 120 characters' });
      }

      // ── Variant-Aware Intra-File Duplicate Check ──────────────────────────
      // Separate Parent Product matching from Variant Duplicate detection:
      // The same product name with DIFFERENT sizes is 100% allowed.
      // Only the exact same variant (product + size) repeated is marked as duplicate.
      const normName = r.name.trim().toLowerCase();
      const normSize = (r.size || 'Free Size').trim().toLowerCase();
      const variantKey = `${normName}__${normSize}`;

      if (r.name.trim()) {
        if (seenVariants.has(variantKey)) {
          const firstRow = seenVariants.get(variantKey)!;
          errors.push({
            field: 'name',
            isDuplicate: true,
            message: `Duplicate variant (Size: ${r.size || 'Free Size'}): repeats row ${firstRow}`,
          });
          isDuplicateInFile = true;
        } else {
          seenVariants.set(variantKey, r.rowNum);
        }
      }

      // 2. Validate Selling Price
      const priceTrim = r.sellingPrice.trim();
      const priceVal = parseImportNumeric(priceTrim);
      if (!priceTrim) {
        if (priceValidationActive) {
          errors.push({ field: 'sellingPrice', message: 'Selling price is required' });
        }
      } else if (priceVal === null || priceVal < 0) {
        errors.push({ field: 'sellingPrice', message: 'Selling price must be a valid non-negative number' });
      }

      // 3. Validate Cost Price
      const costTrim = r.costPrice.trim();
      if (costTrim) {
        const costVal = parseImportNumeric(costTrim);
        if (costVal === null || costVal < 0) {
          errors.push({ field: 'costPrice', message: 'Cost price must be a valid non-negative number' });
        }
      }

      // 4. Validate Opening / Incoming Stock
      const stockTrim = r.openingStock.trim();
      if (stockTrim) {
        const stockVal = parseImportNumeric(stockTrim);
        if (stockVal === null || stockVal < 0) {
          errors.push({ field: 'openingStock', message: 'Incoming stock must be a valid non-negative number' });
        }
      }

      // Validate Reorder Level
      const reorderTrim = (r.reorderLevel ?? '').trim();
      if (reorderTrim) {
        const reorderVal = parseImportNumeric(reorderTrim);
        if (reorderVal === null || reorderVal < 0) {
          errors.push({ field: 'reorderLevel', message: 'Reorder level must be a valid non-negative number' });
        }
      }

      // 5. Validate GST Rate
      const gstTrim = r.gstRate.trim();
      const gstBp = parseGstToBp(gstTrim);
      if (gstTrim && gstBp === null) {
        errors.push({
          field: 'gstRate',
          message: `GST rate "${gstTrim}" is not supported. Use one of: 0%, 2.5%, 5%, 12%, 18%, 28%`,
        });
      }

      // Determine if row is acting as Restock or New Product/Variant
      const targetSize = (r.size || '').trim().toLowerCase();
      const targetColour = (r.colour || '').trim().toLowerCase();
      const normSizeVal = targetSize || 'free size';

      const parentInDb = existingParentByName.get(normName) || (r.matchedItem ? existingParentByName.get(r.matchedItem.name.trim().toLowerCase()) : null);
      const isParentInDb = Boolean(parentInDb);
      const isParentIntroducedEarlier = seenParentProducts.has(normName) && seenParentProducts.get(normName) !== r.rowNum;
      const isParentKnown = isParentInDb || isParentIntroducedEarlier;

      let isDbVariant = false;
      let matchedDbVariant: ProductVariant | null = null;
      if (parentInDb) {
        matchedDbVariant = findMatchingVariant(parentInDb, r.size, r.colour);
        isDbVariant = Boolean(matchedDbVariant);
      }

      const inCostNumEarly = parseImportNumeric(r.costPrice);
      const inPriceNumEarly = parseImportNumeric(r.sellingPrice);
      const inCostMinorEarly = inCostNumEarly !== null ? Math.round(inCostNumEarly * 100) : null;
      const inPriceMinorEarly = inPriceNumEarly !== null ? Math.round(inPriceNumEarly * 100) : null;

      let hasVariantPriceDiffEarly = false;
      if (matchedDbVariant) {
        const vCostMinor = matchedDbVariant.costMinor ?? (matchedDbVariant as any).cost_minor ?? 0;
        const vPriceMinor = matchedDbVariant.priceMinor ?? (matchedDbVariant as any).price_minor ?? 0;
        const costDiffers = inCostMinorEarly !== null && inCostMinorEarly !== vCostMinor;
        const priceDiffers = inPriceMinorEarly !== null && inPriceMinorEarly !== vPriceMinor;
        hasVariantPriceDiffEarly = costDiffers || priceDiffers;
      }

      let isRestockAction = false;
      if (r.isUserActionManual && r.resolution === 'LINK') {
        isRestockAction = true;
      } else if (r.isUserActionManual && r.resolution === 'NEW') {
        isRestockAction = false;
      } else if (isDbVariant && !hasVariantPriceDiffEarly) {
        isRestockAction = true;
      }

      // Track parent introduced in this file
      if (r.name.trim() && !seenParentProducts.has(normName)) {
        seenParentProducts.set(normName, r.rowNum);
      }

      // 6. Validate SKU
      const skuTrim = r.sku.trim();
      if (!skuTrim) {
        errors.push({ field: 'sku', message: 'SKU code is required' });
      } else {
        const skuLower = skuTrim.toLowerCase();
        if (SCIENTIFIC_NOTATION_RE.test(skuTrim)) {
          errors.push({ field: 'sku', message: 'SKU looks like scientific notation' });
        } else if (seenSkus.has(skuLower)) {
          const first = seenSkus.get(skuLower);
          errors.push({ field: 'sku', isDuplicate: true, message: `SKU "${skuTrim}" repeats row ${first}` });
          isDuplicateInFile = true;
        } else if (!isRestockAction && !isDbVariant && existingSkusSet.has(skuLower)) {
          errors.push({ field: 'sku', isDuplicate: true, message: `SKU "${skuTrim}" already exists in this branch` });
          isDuplicateInFile = true;
        } else {
          seenSkus.set(skuLower, r.rowNum);
        }
      }

      // 7. Validate Category
      const catTrim = (r.category || '').trim();
      const catIdTrim = (r.categoryId || '').trim();

      if (!isRestockAction) {
        if (!catIdTrim && !catTrim) {
          errors.push({ field: 'category', message: 'Category is required for new products. Please select an active category.' });
        } else {
          const matchedActive = activeCategories.find(
            (c) => (catIdTrim && c.id === catIdTrim) || (catTrim && c.name.toLowerCase() === catTrim.toLowerCase())
          );
          if (!matchedActive) {
            errors.push({ field: 'category', message: 'Category is inactive or invalid. Please select an active category.' });
          }
        }
      }

      // 8. Validate Barcode
      const barcodeTrim = (r.barcode || '').trim();
      if (!isRestockAction && !isDbVariant) {
        if (!barcodeTrim) {
          if (barcodeValidationActive) {
            errors.push({ field: 'barcode', message: 'Barcode is required for new products. Click "Generate Barcodes" or enter one.' });
          }
        } else if (SCIENTIFIC_NOTATION_RE.test(barcodeTrim)) {
          errors.push({ field: 'barcode', message: 'Barcode looks like scientific notation' });
        } else if (seenBarcodes.has(barcodeTrim)) {
          const first = seenBarcodes.get(barcodeTrim);
          errors.push({ field: 'barcode', isDuplicate: true, message: `Barcode "${barcodeTrim}" repeats row ${first}` });
          isDuplicateInFile = true;
        } else if (existingBarcodesSet.has(barcodeTrim)) {
          errors.push({ field: 'barcode', isDuplicate: true, message: `Barcode "${barcodeTrim}" already exists in catalog` });
          isDuplicateInFile = true;
        } else {
          seenBarcodes.set(barcodeTrim, r.rowNum);
        }
      } else if (barcodeTrim) {
        seenBarcodes.set(barcodeTrim, r.rowNum);
      }

      // ── Determine Row Classification ──────────────────────────────────────
      const inCostNum = parseImportNumeric(r.costPrice);
      const inPriceNum = parseImportNumeric(r.sellingPrice);
      const inCostMinor = inCostNum !== null ? Math.round(inCostNum * 100) : null;
      const inPriceMinor = inPriceNum !== null ? Math.round(inPriceNum * 100) : null;

      let hasVariantPriceDiff = false;
      if (matchedDbVariant) {
        const vCostMinor = matchedDbVariant.costMinor ?? (matchedDbVariant as any).cost_minor ?? 0;
        const vPriceMinor = matchedDbVariant.priceMinor ?? (matchedDbVariant as any).price_minor ?? 0;
        const costDiffers = inCostMinor !== null && inCostMinor !== vCostMinor;
        const priceDiffers = inPriceMinor !== null && inPriceMinor !== vPriceMinor;
        hasVariantPriceDiff = costDiffers || priceDiffers;
      }

      let status: RowStatus = 'NEW_PRODUCT';
      if (errors.some((e) => !e.isDuplicate)) {
        status = 'ERROR';
      } else if (isDuplicateInFile) {
        status = 'DUPLICATE';
      } else if (r.isUserActionManual && r.resolution === 'NEW') {
        // User explicitly chose to create a new product / new price entry (or new variant)
        status = isParentKnown ? 'NEW_VARIANT' : 'NEW_PRODUCT';
      } else if (r.isUserActionManual && r.resolution === 'LINK') {
        // User explicitly chose to restock
        status = 'RESTOCK';
      } else if (r.candidates && r.candidates.length > 1 && !r.resolution && !parentInDb) {
        status = 'AMBIGUOUS';
      } else if (!isParentKnown) {
        status = 'NEW_PRODUCT';
      } else if (!isDbVariant) {
        // Different size or color than existing variants -> Must create a separate variant!
        status = 'NEW_VARIANT';
      } else if (hasVariantPriceDiff) {
        // Selling price or cost price differs from the existing variant -> Must create a separate variant!
        status = 'NEW_VARIANT';
      } else {
        // Size, cost price, and selling price all match existing variant -> Restock!
        status = 'RESTOCK';
      }

      return {
        ...r,
        status,
        errors,
      };
    });
  }, [rawRows, existingSkusSet, existingBarcodesSet, activeCategories, barcodeValidationActive, priceValidationActive, existingParentByName, existingVariantKeySet]);

  // Counts
  const newRows = useMemo(() => validatedRows.filter((r) => r.status === 'NEW_PRODUCT'), [validatedRows]);
  const newVariantRows = useMemo(() => validatedRows.filter((r) => r.status === 'NEW_VARIANT'), [validatedRows]);
  const restockRows = useMemo(() => validatedRows.filter((r) => r.status === 'RESTOCK'), [validatedRows]);
  const ambiguousRows = useMemo(() => validatedRows.filter((r) => r.status === 'AMBIGUOUS'), [validatedRows]);
  const duplicateRows = useMemo(() => validatedRows.filter((r) => r.status === 'DUPLICATE'), [validatedRows]);
  const errorRows = useMemo(() => validatedRows.filter((r) => r.status === 'ERROR'), [validatedRows]);

  // Barcode eligibility & generation counts
  const eligibleForBarcodeCount = useMemo(() => {
    return validatedRows.filter((r) => {
      if (r.matchedItem || r.status === 'RESTOCK') return false;
      if (r.status === 'AMBIGUOUS' || r.status === 'DUPLICATE') return false;
      if (r.barcode && r.barcode.trim()) return false;
      return true;
    }).length;
  }, [validatedRows]);

  const generatedBarcodesCount = useMemo(() => {
    return rawRows.filter((r) => r.isBarcodeAutoGenerated && r.barcode && r.barcode.trim()).length;
  }, [rawRows]);

  // Eligible to import = new products + new variants + restocks (without blocking errors)
  const eligibleRows = useMemo(() => validatedRows.filter((r) => r.status === 'NEW_PRODUCT' || r.status === 'NEW_VARIANT' || r.status === 'RESTOCK'), [validatedRows]);

  const activeExistingProductCount = useMemo(
    () => existingItems.filter((i) => i.active !== false).length,
    [existingItems]
  );
  const remainingProductSlots =
    !unlimitedProducts && typeof maxProductsLimit === 'number' && maxProductsLimit < 999999
      ? Math.max(0, maxProductsLimit - activeExistingProductCount)
      : null;
  const newProductRowsInImport = useMemo(
    () =>
      eligibleRows.filter((r) => {
        if (r.status === 'RESTOCK') return false;
        const parentMatch = r.matchedItem || existingParentByName.get(r.name.trim().toLowerCase());
        return !parentMatch;
      }).length,
    [eligibleRows, existingParentByName]
  );
  const isBulkProductLimitExceeded =
    remainingProductSlots !== null && newProductRowsInImport > remainingProductSlots;
  const bulkProductLimitMessage =
    remainingProductSlots !== null
      ? `Product DB limit reached: ${newProductRowsInImport} new product(s) selected, but only ${remainingProductSlots} slot(s) remaining (${activeExistingProductCount}/${maxProductsLimit} used). Reduce new rows or Upgrade Plan for Unlimited Products DB.`
      : '';

  // Show HSN column only when at least one row carries an HSN code
  const showHsnColumn = useMemo(
    () => validatedRows.some((r) => Boolean((r.hsn || '').trim())),
    [validatedRows]
  );

  // Filtered rows for the table view
  const visibleRows = useMemo(() => {
    if (filter === 'new') return newRows;
    if (filter === 'variant') return newVariantRows;
    if (filter === 'restock') return restockRows;
    if (filter === 'ambiguous') return ambiguousRows;
    if (filter === 'duplicate') return duplicateRows;
    if (filter === 'error') return errorRows;
    return validatedRows;
  }, [filter, validatedRows, newRows, newVariantRows, restockRows, ambiguousRows, duplicateRows, errorRows]);

  const allVisibleSelected = visibleRows.length > 0 && visibleRows.every((r) => selectedRowIds.has(r._id));
  const someVisibleSelected = visibleRows.some((r) => selectedRowIds.has(r._id)) && !allVisibleSelected;

  const handleToggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedRowIds((prev) => {
        const next = new Set(prev);
        for (const r of visibleRows) {
          next.delete(r._id);
        }
        return next;
      });
    } else {
      setSelectedRowIds((prev) => {
        const next = new Set(prev);
        for (const r of visibleRows) {
          next.add(r._id);
        }
        return next;
      });
    }
  };

  // ── Ingesting Supplier Table Data (CSV or Excel) ───────────────────────────

  const ingestSupplierData = (lines: string[][], sourceLabel: string) => {
    if (!lines || lines.length === 0) {
      setParseError('No rows found in the data.');
      return;
    }

    const firstLine = lines[0].map((h) => String(h || '').trim().toLowerCase());
    const HEADER_KEYWORDS = ['name', 'product', 'item', 'price', 'selling', 'uom', 'unit', 'cost', 'hsn', 'gst', 'stock'];
    const hasHeader = HEADER_KEYWORDS.some((kw) => firstLine.some((h) => h.includes(kw)));

    const dataLines = hasHeader ? lines.slice(1) : lines;
    const headers = hasHeader ? firstLine : null;

    const findCol = (patterns: string[]): number => {
      if (!headers) return -1;
      for (let i = 0; i < headers.length; i++) {
        if (patterns.some((p) => headers[i].includes(p))) return i;
      }
      return -1;
    };

    const iName = findCol(['product name', 'item name', 'product', 'name', 'item']);
    const iSize = findCol(['size', 'item size', 'product size']);
    const iColour = findCol(['colour', 'color', 'shade', 'pattern']);
    const iPurchaseDate = findCol(['purchase date', 'purchase_date', 'date of purchase', 'purchase', 'date']);
    const iCategory = findCol(['category', 'main category']);
    const iSubcategory = findCol(['subcategory', 'sub category', 'sub-category']);
    const iProductType = findCol(['product type', 'type']);
    const iMaterial = findCol(['material', 'fabric']);
    const iDesign = findCol(['design / pattern', 'design/pattern', 'design', 'pattern', 'style']);
    const iDesc = findCol(['description', 'desc', 'notes']);
    const iCost = findCol(['cost', 'purchase price', 'cost price', 'buying price', 'rate']);
    const iPrice = findCol(['selling price', 'sale price', 'selling', 'price']);
    const iMrp = findCol(['mrp', 'maximum retail price']);
    const iOffer = findCol(['offer percentage', 'offer %', 'offer', 'discount %', 'discount percentage']);
    const iUnit = findCol(['uom', 'unit', 'measurement']);
    const iSupplier = findCol(['supplier', 'vendor', 'preferred supplier']);
    const iHsn = findCol(['hsn', 'sac', 'hsn code']);
    const iGst = findCol(['gst rate', 'gst', 'tax rate', 'tax']);
    const iInclusive = findCol(['price inclusive of gst', 'price inclusive', 'inclusive', 'incl']);
    const iStock = findCol(['stock', 'opening stock', 'current stock', 'qty', 'quantity']);
    const iBarcode = findCol(['barcode', 'ean', 'upc', 'gtin', 'bar code']);
    const iReorder = findCol(['reorder level', 'reorder qty', 'reorder quantity', 'reorder', 'min stock', 'minimum stock']);
    const iImage = findCol([
      'drive link',
      'drive_link',
      'google drive',
      'google_drive',
      'gdrive',
      'drive url',
      'drive_url',
      'drive',
      'image url',
      'image_url',
      'image link',
      'image_link',
      'product image',
      'item image',
      'product photo',
      'photo link',
      'photo_link',
      'thumbnail',
      'image',
      'photo',
      'picture',
      'img',
    ]);

    const getVal = (parts: string[], idx: number, fallbackIdx: number): string => {
      const targetIdx = idx >= 0 ? idx : fallbackIdx;
      if (targetIdx < 0 || targetIdx >= parts.length) return '';
      return String(parts[targetIdx] ?? '').replace(/^["']|["']$/g, '').trim();
    };

    const parsed: Omit<GridRow, 'status' | 'errors'>[] = [];
    let startRow = 1;
    const seenImportSkus = new Set<string>();
    const seenImportBarcodes = new Set<string>();

    for (let li = 0; li < dataLines.length; li++) {
      const parts = dataLines[li];
      if (!parts || parts.every((p) => !String(p || '').trim())) continue;

      const isSixColFormat = (parts.length === 6 && iCategory < 0);
      const isFiveColFormat = (parts.length === 5 && iCategory < 0);
      const isFourColFormat = (parts.length === 4 && iCategory < 0) || (iSize >= 0 && iCost >= 0 && iStock >= 0 && iPrice < 0 && parts.length <= 4);
      const isCompactFormat = isFourColFormat || isFiveColFormat || isSixColFormat;
      const name = getVal(parts, iName, 0);
      const rawSize = iSize >= 0 ? getVal(parts, iSize, -1) : (isCompactFormat ? getVal(parts, -1, 1) : '');
      const rawColour = iColour >= 0 ? getVal(parts, iColour, -1) : (isSixColFormat ? getVal(parts, -1, 2) : '');
      const rawCategory = isCompactFormat ? '' : getVal(parts, iCategory, 1);
      const rawSubcategory = isCompactFormat ? '' : getVal(parts, iSubcategory, 2);
      const rawProductType = getVal(parts, iProductType, -1) || 'Retail';
      const rawMaterial = isCompactFormat ? '' : getVal(parts, iMaterial, 4);
      const rawDesign = isCompactFormat ? '' : getVal(parts, iDesign, 5);
      const rawDesc = isCompactFormat ? '' : getVal(parts, iDesc, 6);
      const rawCost = iCost >= 0 ? getVal(parts, iCost, -1) : (isSixColFormat ? getVal(parts, -1, 3) : (isFiveColFormat || isFourColFormat ? getVal(parts, -1, 2) : getVal(parts, -1, 7)));
      const rawPrice = iPrice >= 0 ? getVal(parts, iPrice, -1) : (isCompactFormat ? '' : getVal(parts, -1, 8));
      const rawMrp = isCompactFormat ? '' : getVal(parts, iMrp, 9);
      const rawOffer = isCompactFormat ? '' : getVal(parts, iOffer, 10);
      const unitRaw = isCompactFormat ? 'pcs' : getVal(parts, iUnit, 11);
      const rawSupplier = isCompactFormat ? '' : getVal(parts, iSupplier, 12);
      const rawStock = iStock >= 0 ? getVal(parts, iStock, -1) : (isSixColFormat ? getVal(parts, -1, 4) : (isFiveColFormat || isFourColFormat ? getVal(parts, -1, 3) : getVal(parts, -1, 13)));
      // Positional purchase date only for header-less files: with a header (e.g. the supplier-invoice
      // handoff "Product Name | HSN | Size | Cost | Stock") column 5 is Stock, not a date.
      const rawPurchaseDate = iPurchaseDate >= 0
        ? getVal(parts, iPurchaseDate, -1)
        : (!headers && isSixColFormat ? getVal(parts, -1, 5) : (!headers && isFiveColFormat ? getVal(parts, -1, 4) : ''));
      const parsedPurchaseDate = parseImportDate(rawPurchaseDate);
      const hsn = getVal(parts, iHsn, -1);
      const gst = getVal(parts, iGst, -1);
      const incl = getVal(parts, iInclusive, -1);
      const reorderRaw = getVal(parts, iReorder, -1);

      // Clean numeric fields while preserving valid decimals (handles "90,000.00", "1,00,000", "4,50,000.50", etc.)
      const numC = parseImportNumeric(rawCost);
      const cost = numC !== null ? String(numC) : (rawCost || '0');

      const numP = parseImportNumeric(rawPrice);
      // Selling price: let it be mutable so Restocks can fetch previous selling price if empty
      let price = numP !== null ? String(numP) : (rawPrice ? rawPrice : '');

      const numS = parseImportNumeric(rawStock);
      const stock = numS !== null ? String(numS) : rawStock;
      // Extract image URL: check iImage header first, or inspect all row cells for a web/Drive link
      let imageRaw = getVal(parts, iImage, -1);
      if (!imageRaw) {
        for (let colIdx = 0; colIdx < parts.length; colIdx++) {
          const cellStr = String(parts[colIdx] ?? '').trim();
          if (isUrlOrDriveLink(cellStr)) {
            imageRaw = cellStr;
            break;
          }
        }
      }

      // Extract barcode: only from barcode column (or positional fallback IF NOT a URL and NOT imageRaw)
      let barcodeRaw = getVal(parts, iBarcode, -1);
      if (!barcodeRaw && iBarcode < 0 && parts.length >= 9) {
        const fallbackCol = getVal(parts, -1, 8);
        if (fallbackCol && !isUrlOrDriveLink(fallbackCol) && fallbackCol !== imageRaw) {
          barcodeRaw = fallbackCol;
        }
      }

      // Safeguard: Barcode must NEVER be a Google Drive link or web URL
      if (isUrlOrDriveLink(barcodeRaw)) {
        if (!imageRaw) imageRaw = barcodeRaw;
        barcodeRaw = '';
      }
      if (barcodeRaw === imageRaw) {
        barcodeRaw = '';
      }

      const resolvedImage = resolveDriveImageUrl(imageRaw);

      const unitMatch = UOM_OPTIONS.find(
        (u) => u.code.toLowerCase() === unitRaw.toLowerCase() || u.label.toLowerCase().includes(unitRaw.toLowerCase())
      );
      const unit = unitMatch ? unitMatch.code : (unitRaw || 'pcs');
      const taxInclusive = false;

      // Classify against existing catalog
      const matchResult = matchProductToCatalog(name, unit, catalogCandidates, {
        barcode: barcodeRaw,
      });

      let finalSku = '';
      let matchedItem: MatchCandidate | null = null;
      let category = '';
      let categoryId = '';
      let resolution: 'LINK' | 'NEW' | null = null;
      let priceComparison: PriceComparison | null = null;

      let barcode = '';
      let barcodeType: 'INTERNAL' | 'MANUFACTURER' | null = null;
      let additionalBarcodes: { barcode: string; barcodeType: 'INTERNAL' | 'MANUFACTURER' }[] = [];
      let isBarcodeAutoGenerated = false;

      if (matchResult.classification === 'RESTOCK' && matchResult.matchedItem) {
        matchedItem = matchResult.matchedItem;
        category = (matchedItem.category || '').trim();
        const foundActive = findCategoryByLabel(activeCategories, category);
        if (foundActive) {
          category = foundActive.name;
          categoryId = foundActive.id;
        } else {
          const suggested = suggestCategory(name, activeCategories);
          if (suggested) {
            category = suggested.name;
            categoryId = suggested.id;
          } else {
            categoryId = '';
          }
        }

        // Check if incoming size/colour matches an existing variant
        const fullItem = existingParentByName.get(name.trim().toLowerCase()) || (branchScopedItems || []).find((it) => it.id === matchedItem!.id) || (existingItems || []).find((it) => it.id === matchedItem!.id) || matchedItem;
        const matchedVariant = findMatchingVariant(fullItem, rawSize, rawColour);

        let isVariantMatch = Boolean(matchedVariant);
        let hasPriceChanged = false;

        if (matchedVariant) {
          const vCostMinor = matchedVariant.costMinor ?? (matchedVariant as any).cost_minor ?? 0;
          const vPriceMinor = matchedVariant.priceMinor ?? (matchedVariant as any).price_minor ?? 0;
          const inCostNum = parseImportNumeric(cost);
          const inPriceNum = parseImportNumeric(price);
          const inCostMinor = inCostNum !== null ? Math.round(inCostNum * 100) : null;
          const inPriceMinor = inPriceNum !== null ? Math.round(inPriceNum * 100) : null;
          const costDiffers = inCostMinor !== null && inCostMinor !== vCostMinor;
          const priceDiffers = inPriceMinor !== null && inPriceMinor !== vPriceMinor;
          hasPriceChanged = costDiffers || priceDiffers;
        }

        if (!matchedVariant || hasPriceChanged) {
          // Different size or price: MUST create a separate variant!
          resolution = 'NEW';
          finalSku = generateUniqueSku(name, existingSkusSet, seenImportSkus);
          if (barcodeRaw) {
            barcode = barcodeRaw;
            barcodeType = 'MANUFACTURER';
          } else {
            try {
              barcode = generateUniqueInternalBarcode(existingBarcodesSet, seenImportBarcodes);
              barcodeType = 'INTERNAL';
              isBarcodeAutoGenerated = true;
            } catch {
              barcode = '';
            }
          }
          additionalBarcodes = [];
          if (barcode) seenImportBarcodes.add(barcode);
        } else {
          // Same size variant exists AND prices match: Restock!
          resolution = 'LINK';
          finalSku = matchedVariant.sku || (fullItem as any).sku || matchedItem.sku || generateUniqueSku(name, existingSkusSet, seenImportSkus);

          // If selling price was not explicitly in the uploaded file, fetch previous selling price:
          const prevPriceMinor = matchedVariant.priceMinor ?? (fullItem as any)?.priceMinor ?? matchedItem.priceMinor ?? 0;
          if ((!price || price === '0' || price.trim() === '') && prevPriceMinor > 0) {
            price = String(Math.round(prevPriceMinor / 100 * 100) / 100);
          }

          // Determine barcode and its true database type:
          if (barcodeRaw) {
            barcode = barcodeRaw;
            const foundPb = matchedItem.barcodes?.find((b) => b.barcode.trim() === barcodeRaw.trim());
            if (foundPb) {
              barcodeType = foundPb.barcodeType;
            } else if (matchedVariant.barcode && matchedVariant.barcode.trim() === barcodeRaw.trim()) {
              barcodeType = 'INTERNAL';
            } else if (matchedItem.barcode && matchedItem.barcode.trim() === barcodeRaw.trim()) {
              barcodeType = matchedItem.barcodeType || 'INTERNAL';
            } else {
              barcodeType = 'MANUFACTURER';
            }
          } else {
            // No barcode in uploaded file: inherit matched variant barcode or product barcode
            barcode = matchedVariant.barcode || (fullItem as any).barcode || matchedItem.barcode || '';
            barcodeType = matchedVariant.barcode ? 'INTERNAL' : (matchedItem.barcodeType || (barcode ? 'INTERNAL' : null));
          }

          // Do NOT inherit other variants' barcodes as additional barcodes
          additionalBarcodes = [];
          if (barcode) seenImportBarcodes.add(barcode);
        }
      } else {
        // New Product or Ambiguous: automatically generate unique SKU
        finalSku = generateUniqueSku(name, existingSkusSet, seenImportSkus);
        if (rawCategory) {
          const found = findCategoryByLabel(activeCategories, rawCategory);
          if (found) {
            category = found.name;
            categoryId = found.id;
          } else {
            category = rawCategory;
          }
        } else {
          // Automatically suggest category
          const suggested = suggestCategory(name, activeCategories);
          if (suggested) {
            category = suggested.name;
            categoryId = suggested.id;
          }
        }
        if (barcodeRaw) {
          barcode = barcodeRaw;
          barcodeType = 'MANUFACTURER';
          seenImportBarcodes.add(barcode);
        }
      }

      const natureInfo = classifyProductNature(name, catalogCandidates);

      let initialReorder = globalReorderLevel || '20';
      let initialReorderModified = false;
      const numReorder = parseImportNumeric(reorderRaw);
      if (numReorder !== null && numReorder >= 0) {
        initialReorder = String(numReorder);
        initialReorderModified = true;
      } else if (matchResult.classification === 'RESTOCK' && matchResult.matchedItem) {
        initialReorder = matchResult.matchedItem.reorderMilli != null
          ? String(Math.round(matchResult.matchedItem.reorderMilli / 1000 * 100) / 100)
          : '0';
        initialReorderModified = false;
      }

      parsed.push({
        _id: nextId.current++,
        rowNum: startRow++,
        name,
        sku: finalSku,
        isSkuManuallyEdited: false,
        barcode,
        barcodeType,
        isBarcodeAutoGenerated,
        additionalBarcodes,
        productNature: natureInfo.nature,
        natureConfidence: natureInfo.confidence,
        isNatureManuallyEdited: false,
        imageUrl: resolvedImage || matchedItem?.imageUrl || (matchedItem as any)?.image || '',
        category,
        categoryId,
        isCategoryManuallyEdited: false,
        subcategory: rawSubcategory || '',
        productType: rawProductType || 'Retail',
        size: rawSize ? rawSize.trim() : 'Free Size',
        colour: rawColour ? rawColour.trim() : 'No Colour',
        purchaseDate: parsedPurchaseDate || '',
        material: rawMaterial || '',
        designPattern: rawDesign || '',
        description: rawDesc || '',
        unit,
        sellingPrice: price,
        costPrice: cost,
        mrp: rawMrp || '',
        offerPercentage: rawOffer || '0%',
        supplierName: rawSupplier || '',
        hsn: hsn || (matchedItem?.hsn || '') || autoDeriveHsnFromName(name, category),
        gstRate: gst || (matchedItem ? `${matchedItem.taxRateBp / 100}%` : '0%'),
        taxInclusive,
        openingStock: stock || '0',
        reorderLevel: initialReorder,
        reorderLevelModified: initialReorderModified,
        matchedItem,
        candidates: matchResult.candidates,
        resolution,
        priceComparison,
        isUserActionManual: false,
        updatePrices: globalUpdatePrices,
      });
    }

    if (parsed.length === 0) {
      setParseError('No valid product rows found in the data.');
      return;
    }

    setRawRows(parsed);
    setSelectedRowIds(new Set());
    setBarcodeValidationActive(false);
    setPriceValidationActive(false);
    setGstAmountRupees('0.00');
    setImportSource(sourceLabel);
    setParseError('');
    setFilter('all');
    setStep('review');
  };

  const initialLoadedRef = useRef(false);
  useEffect(() => {
    if (!initialLoadedRef.current && initialSupplierRows && initialSupplierRows.length > 0) {
      initialLoadedRef.current = true;
      if (initialSupplierName && !supplierSearchText.trim()) {
        setSupplierSearchText(initialSupplierName);
      }
      if (initialSupplierInvoiceNumber && !supplierInvoiceNumber.trim()) {
        setSupplierInvoiceNumber(initialSupplierInvoiceNumber);
      }
      ingestSupplierData(initialSupplierRows, initialSourceLabel || 'Supplier Invoice');
    }
  }, [initialSupplierRows, initialSourceLabel, initialSupplierName, initialSupplierInvoiceNumber]);

  const processFile = useCallback((file: File) => {
    const isExcel = file.name.match(/\.(xlsx|xls)$/i);
    const isCsv = file.name.match(/\.(csv|tsv|txt)$/i);

    if (!isExcel && !isCsv) {
      setParseError('Please upload a CSV (.csv, .tsv, .txt) or Excel (.xlsx, .xls) file.');
      return;
    }

    setFileName(file.name);
    setParseError('');

    if (isExcel) {
      const reader = new FileReader();
      reader.onload = (e) => {
        try {
          const buffer = e.target?.result as ArrayBuffer;
          const wb = XLSX.read(new Uint8Array(buffer), { type: 'array', raw: false });
          const firstSheet = wb.SheetNames[0];
          const ws = wb.Sheets[firstSheet];
          const lines = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1, defval: '', raw: false, dateNF: 'yyyy-mm-dd' });
          ingestSupplierData(lines, 'Uploaded Excel');
        } catch (err: any) {
          setParseError(`Failed to parse Excel file: ${err.message || 'Corrupted file'}`);
        }
      };
      reader.readAsArrayBuffer(file);
    } else {
      const reader = new FileReader();
      reader.onload = (e) => {
        try {
          const text = e.target?.result as string;
          const rawLines = text.split(/\r?\n/).filter((l) => l.trim());
          const lines = rawLines.map(parseCsvLine);
          ingestSupplierData(lines, 'Uploaded CSV');
        } catch (err: any) {
          setParseError(`Failed to parse CSV file: ${err.message || 'Invalid format'}`);
        }
      };
      reader.readAsText(file, 'utf-8');
    }
  }, [catalogCandidates, existingSkusSet, activeCategories, globalUpdatePrices]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) processFile(file);
    e.target.value = '';
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) processFile(file);
  };

  const handleParsePaste = () => {
    if (!pasteText.trim()) {
      setParseError('Please paste your product data first.');
      return;
    }
    const rawLines = pasteText.split(/\r?\n/).filter((l) => l.trim());
    const lines = rawLines.map(parseCsvLine);
    ingestSupplierData(lines, 'Pasted spreadsheet data');
  };

  const handleStartManual = () => {
    const starterNames = ['Basmati Rice 1kg', 'Toor Dal 1kg', 'Sugar 1kg'];
    const blanks: Omit<GridRow, 'status' | 'errors'>[] = starterNames.map((name, i) => {
      const matchResult = matchProductToCatalog(name, 'kg', catalogCandidates);
      const sku = matchResult.matchedItem?.sku || generateUniqueSku(name, existingSkusSet, new Set());
      const cat = suggestCategory(name, activeCategories);
      const natureInfo = classifyProductNature(name, catalogCandidates);

      return {
        _id: nextId.current++,
        rowNum: i + 1,
        name,
        sku,
        isSkuManuallyEdited: false,
        barcode: '',
        barcodeType: null,
        isBarcodeAutoGenerated: false,
        additionalBarcodes: [],
        productNature: natureInfo.nature,
        natureConfidence: natureInfo.confidence,
        isNatureManuallyEdited: false,
        imageUrl: '',
        category: cat ? cat.name : '',
        categoryId: cat ? cat.id : '',
        isCategoryManuallyEdited: false,
        unit: 'kg',
        sellingPrice: '100',
        costPrice: '80',
        hsn: '1006',
        gstRate: '5%',
        taxInclusive: false,
        openingStock: '20',
        reorderLevel: globalReorderLevel || '20',
        reorderLevelModified: false,
        matchedItem: matchResult.matchedItem,
        candidates: matchResult.candidates,
        updatePrices: true,
      };
    });

    setRawRows(blanks);
    setSelectedRowIds(new Set());
    setBarcodeValidationActive(false);
    setPriceValidationActive(false);
    setGstAmountRupees('0.00');
    setImportSource('Manual entry');
    setFilter('all');
    setStep('review');
  };

  // ── Row edits & interactions ───────────────────────────────────────────────

  const updateRowField = (id: number, field: keyof Omit<GridRow, 'status' | 'errors'>, val: any) => {
    setRawRows((prev) =>
      prev.map((r) => {
        if (r._id !== id) return r;
        const updated = { ...r, [field]: val };
        if (field === 'reorderLevel') {
          updated.reorderLevelModified = true;
        }
        if (field === 'sku') {
          updated.isSkuManuallyEdited = true;
        }
        if (field === 'barcode') {
          const strVal = String(val || '').trim();
          if (isUrlOrDriveLink(strVal)) {
            // Detected image/drive link in barcode input: save to imageUrl, not barcode!
            updated.imageUrl = resolveDriveImageUrl(strVal);
            updated.barcode = '';
            updated.barcodeType = null;
            updated.isBarcodeAutoGenerated = false;
          } else {
            updated.barcode = strVal;
            updated.isBarcodeAutoGenerated = false;
            if (!strVal) {
              updated.barcodeType = null;
            } else if (r.matchedItem?.barcode && r.matchedItem.barcode.trim() === strVal) {
              updated.barcodeType = r.matchedItem.barcodeType || 'INTERNAL';
            } else if (r.matchedItem?.barcodes?.some((b) => b.barcode.trim() === strVal)) {
              updated.barcodeType = r.matchedItem.barcodes.find((b) => b.barcode.trim() === strVal)!.barcodeType;
            } else {
              updated.barcodeType = r.barcodeType || 'MANUFACTURER';
            }
            updated.barcodeError = undefined;
          }
        }
        if (field === 'sellingPrice' || field === 'costPrice' || field === 'size' || field === 'colour') {
          const newSp = field === 'sellingPrice' ? val : r.sellingPrice;
          const newCp = field === 'costPrice' ? val : r.costPrice;
          const newSize = field === 'size' ? val : r.size;
          const newColour = field === 'colour' ? val : r.colour;

          const parent = existingParentByName.get(r.name.trim().toLowerCase()) || r.matchedItem;
          if (parent) {
            const matchedVar = findMatchingVariant(parent, newSize, newColour);
            if (!r.isUserActionManual) {
              if (!matchedVar) {
                // Size differs from all variants
                if (r.resolution !== 'NEW') {
                  updated.resolution = 'NEW';
                  updated.sku = generateUniqueSku(r.name, existingSkusSet, new Set());
                  try {
                    updated.barcode = generateUniqueInternalBarcode(existingBarcodesSet, new Set());
                    updated.barcodeType = 'INTERNAL';
                    updated.isBarcodeAutoGenerated = true;
                  } catch {}
                  updated.additionalBarcodes = [];
                }
              } else {
                const vCostMinor = matchedVar.costMinor ?? (matchedVar as any).cost_minor ?? 0;
                const vPriceMinor = matchedVar.priceMinor ?? (matchedVar as any).price_minor ?? 0;
                const inCostNum = parseImportNumeric(newCp);
                const inPriceNum = parseImportNumeric(newSp);
                const inCostMinor = inCostNum !== null ? Math.round(inCostNum * 100) : null;
                const inPriceMinor = inPriceNum !== null ? Math.round(inPriceNum * 100) : null;
                const costDiffers = inCostMinor !== null && inCostMinor !== vCostMinor;
                const priceDiffers = inPriceMinor !== null && inPriceMinor !== vPriceMinor;

                if (costDiffers || priceDiffers) {
                  // Price differs
                  if (r.resolution !== 'NEW') {
                    updated.resolution = 'NEW';
                    updated.sku = generateUniqueSku(r.name, existingSkusSet, new Set());
                    try {
                      updated.barcode = generateUniqueInternalBarcode(existingBarcodesSet, new Set());
                      updated.barcodeType = 'INTERNAL';
                      updated.isBarcodeAutoGenerated = true;
                    } catch {}
                    updated.additionalBarcodes = [];
                  }
                } else {
                  // Size and prices match -> RESTOCK!
                  updated.resolution = 'LINK';
                  updated.sku = matchedVar.sku || (parent as any).sku || r.sku;
                  updated.barcode = matchedVar.barcode || (parent as any).barcode || '';
                  updated.barcodeType = matchedVar.barcode ? 'INTERNAL' : ((parent as any).barcodeType || 'INTERNAL');
                  updated.isBarcodeAutoGenerated = false;
                  updated.additionalBarcodes = [];
                  if ((!newSp || newSp === '0' || newSp.trim() === '') && vPriceMinor > 0) {
                    updated.sellingPrice = String(Math.round(vPriceMinor / 100 * 100) / 100);
                  }
                }
              }
            }
          }
        }
        // If product name changed, re-evaluate match, SKU, category, and product nature
        if (field === 'name' && val !== r.name) {
          updated.resolution = null;
          updated.isUserActionManual = false;
          if (!r.isNatureManuallyEdited) {
            const natureInfo = classifyProductNature(val, catalogCandidates);
            updated.productNature = natureInfo.nature;
            updated.natureConfidence = natureInfo.confidence;
          }
          const matchResult = matchProductToCatalog(val, r.unit, catalogCandidates, {
            barcode: updated.barcode,
            sellingPrice: updated.sellingPrice,
            costPrice: updated.costPrice,
          });
          updated.matchedItem = matchResult.matchedItem;
          updated.candidates = matchResult.candidates;
          updated.priceComparison = matchResult.priceComparison;
          if (matchResult.matchedItem) {
            if (matchResult.recommendedResolution === 'NEW') {
              updated.resolution = 'NEW';
              updated.sku = generateUniqueShortSku(val, existingSkusSet, new Set());
              updated.barcode = generateUniqueInternalBarcode(existingBarcodesSet, new Set());
              updated.barcodeType = 'INTERNAL';
              updated.isBarcodeAutoGenerated = true;
              updated.additionalBarcodes = [];
            } else {
              updated.resolution = 'LINK';
              updated.sku = matchResult.matchedItem.sku || r.sku;
              if (matchResult.matchedItem.barcode && !r.isBarcodeAutoGenerated) {
                updated.barcode = matchResult.matchedItem.barcode;
                updated.barcodeType = matchResult.matchedItem.barcodeType || 'INTERNAL';
              }
              if (matchResult.matchedItem.barcodes) {
                updated.additionalBarcodes = matchResult.matchedItem.barcodes
                  .filter((b) => b.barcode && b.barcode.trim() !== (updated.barcode || '').trim())
                  .map((b) => ({ barcode: b.barcode.trim(), barcodeType: b.barcodeType }));
              }
            }
            if (matchResult.matchedItem.category) {
              const fCat = findCategoryByLabel(activeCategories, matchResult.matchedItem.category);
              updated.category = fCat ? fCat.name : matchResult.matchedItem.category;
              if (fCat) updated.categoryId = fCat.id;
            }
          } else {
            if (!r.isSkuManuallyEdited) {
              updated.sku = generateUniqueShortSku(val, existingSkusSet, new Set());
            }
            if (!r.isCategoryManuallyEdited || !r.categoryId) {
              const cat = suggestCategory(val, activeCategories);
              if (cat) {
                updated.categoryId = cat.id;
                updated.category = cat.name;
              }
            }
          }
        }
        return updated;
      })
    );
  };

  const updateRowCategory = (id: number, catIdOrName: string) => {
    setRawRows((prev) =>
      prev.map((r) => {
        if (r._id !== id) return r;
        const trimmed = (catIdOrName || '').trim();
        const found = activeCategories.find(
          (c) => c.id === trimmed || c.name.toLowerCase() === trimmed.toLowerCase()
        );
        return {
          ...r,
          categoryId: found ? found.id : '',
          category: found ? found.name : '',
          isCategoryManuallyEdited: Boolean(found),
        };
      })
    );
  };

  const linkToCandidate = (rowId: number, candidate: MatchCandidate) => {
    setRawRows((prev) =>
      prev.map((r) => {
        if (r._id !== rowId) return r;
        const candidateCatName = candidate.category || r.category;
        // Keep the row's current category (by id) unless the linked product has its own category
        const candidateCat = candidate.category
          ? findCategoryByLabel(activeCategories, candidate.category)
          : (r.categoryId ? activeCategories.find((c) => c.id === r.categoryId) : undefined) ||
            findCategoryByLabel(activeCategories, r.category);
        const finalBc = candidate.barcode || r.barcode || '';
        const finalBcType = candidate.barcode
          ? (candidate.barcodeType || 'INTERNAL')
          : r.barcodeType;
        const candReorder = candidate.reorderMilli != null
          ? String(Math.round(candidate.reorderMilli / 1000 * 100) / 100)
          : r.reorderLevel;

        const candSellingPrice = (!r.sellingPrice || r.sellingPrice === '0' || r.sellingPrice.trim() === '') && candidate.priceMinor > 0
          ? String(Math.round(candidate.priceMinor / 100 * 100) / 100)
          : r.sellingPrice;

        return {
          ...r,
          resolution: 'LINK' as const,
          matchedItem: candidate,
          sellingPrice: candSellingPrice,
          sku: candidate.sku || r.sku,
          barcode: finalBc,
          barcodeType: finalBcType,
          isBarcodeAutoGenerated: false,
          additionalBarcodes: [],
          category: candidateCat ? candidateCat.name : candidateCatName,
          categoryId: candidateCat ? candidateCat.id : r.categoryId,
          unit: candidate.unit || r.unit,
          reorderLevel: r.reorderLevelModified ? r.reorderLevel : candReorder,
        };
      })
    );
  };

  const createAsNewProduct = (rowId: number) => {
    setRawRows((prev) => {
      const seenBarcodes = new Set<string>();
      const seenSkus = new Set<string>();
      for (const r of prev) {
        if (r._id !== rowId) {
          if (r.barcode?.trim()) seenBarcodes.add(r.barcode.trim());
          if (r.sku?.trim()) seenSkus.add(r.sku.trim().toLowerCase());
        }
      }

      return prev.map((r) => {
        if (r._id !== rowId) return r;
        const cat = !r.isCategoryManuallyEdited && r.name ? suggestCategory(r.name, activeCategories) : null;
        let newSku = r.sku;
        if (!r.isSkuManuallyEdited || !newSku || r.matchedItem) {
          newSku = generateUniqueShortSku(r.name, existingSkusSet, seenSkus);
        }

        // Generate brand-new Internal Barcode (IBC), never reuse existing product's IBC
        let newBarcode = '';
        let isAuto = true;
        let bType: 'INTERNAL' | 'MANUFACTURER' = 'INTERNAL';
        try {
          newBarcode = generateUniqueInternalBarcode(existingBarcodesSet, seenBarcodes);
        } catch {
          newBarcode = '';
        }

        return {
          ...r,
          resolution: 'NEW' as const,
          isUserActionManual: true,
          // Preserve matchedItem for seamless toggle between New and Restock
          matchedItem: r.matchedItem,
          sku: newSku,
          barcode: newBarcode,
          barcodeType: bType,
          isBarcodeAutoGenerated: isAuto,
          additionalBarcodes: [],
          categoryId: cat ? cat.id : r.categoryId,
          category: cat ? cat.name : r.category,
        };
      });
    });
  };

  const chooseCreateNewProduct = createAsNewProduct;

  const chooseRestockProduct = (rowId: number) => {
    setRawRows((prev) =>
      prev.map((r) => {
        if (r._id !== rowId || !r.matchedItem) return r;
        const parent = existingParentByName.get(r.name.trim().toLowerCase()) || r.matchedItem;
        const matchedVar = findMatchingVariant(parent, r.size, r.colour);
        const restoredSku = matchedVar?.sku || (parent as any).sku || r.matchedItem.sku || r.sku;
        const restoredBarcode = matchedVar?.barcode || (parent as any).barcode || r.matchedItem.barcode || '';
        const restoredBarcodeType = matchedVar?.barcode ? 'INTERNAL' : ((parent as any).barcodeType || r.matchedItem.barcodeType || (restoredBarcode ? 'INTERNAL' : null));
        const prevPriceMinor = matchedVar?.priceMinor ?? (parent as any)?.priceMinor ?? r.matchedItem.priceMinor ?? 0;
        const restoredSellingPrice = (!r.sellingPrice || r.sellingPrice === '0' || r.sellingPrice.trim() === '') && prevPriceMinor > 0
          ? String(Math.round(prevPriceMinor / 100 * 100) / 100)
          : r.sellingPrice;

        return {
          ...r,
          resolution: 'LINK' as const,
          isUserActionManual: true,
          sellingPrice: restoredSellingPrice,
          sku: restoredSku,
          barcode: restoredBarcode,
          barcodeType: restoredBarcodeType,
          isBarcodeAutoGenerated: false,
          additionalBarcodes: [],
          updatePrices: true,
        };
      })
    );
  };

  const resetAmbiguityResolution = (rowId: number) => {
    setRawRows((prev) =>
      prev.map((r) => {
        if (r._id !== rowId) return r;
        return {
          ...r,
          resolution: null,
          matchedItem: null,
        };
      })
    );
  };

  const removeRow = (id: number) => {
    setRawRows((prev) => prev.filter((r) => r._id !== id));
    setSelectedRowIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  const addEmptyRow = () => {
    const maxRowNum = rawRows.reduce((max, r) => Math.max(max, r.rowNum), 0);
    const newId = nextId.current++;
    setRawRows((prev) => [
      ...prev,
      {
        _id: newId,
        rowNum: maxRowNum + 1,
        name: '',
        sku: '',
        isSkuManuallyEdited: false,
        barcode: '',
        barcodeType: null,
        isBarcodeAutoGenerated: false,
        additionalBarcodes: [],
        productNature: 'BRANDED' as const,
        natureConfidence: 'LOW' as const,
        isNatureManuallyEdited: false,
        category: '',
        categoryId: '',
        isCategoryManuallyEdited: false,
        size: 'Free Size',
        colour: 'No Colour',
        purchaseDate: new Date().toISOString().split('T')[0],
        unit: 'pcs',
        sellingPrice: '',
        costPrice: '',
        hsn: '',
        gstRate: '5%',
        taxInclusive: false,
        openingStock: '0',
        reorderLevel: globalReorderLevel || '20',
        reorderLevelModified: false,
        matchedItem: null,
        candidates: [],
        updatePrices: globalUpdatePrices,
      },
    ]);
    setTimeout(() => {
      const el = document.getElementById(`bulk-row-name-${newId}`) as HTMLInputElement | null;
      if (el) {
        el.focus();
        el.select();
      }
    }, 60);
  };

  const handleApplySelectedReorder = () => {
    if (selectedRowIds.size === 0) {
      showToast({
        type: 'error',
        message: 'Please select at least one product using the checkboxes.',
      });
      return;
    }
    const val = (globalReorderLevel || '').trim();
    if (!val) {
      showToast({
        type: 'error',
        message: 'Please enter a reorder level before applying.',
      });
      return;
    }
    const num = parseImportNumeric(val);
    if (num === null || num < 0) {
      showToast({
        type: 'error',
        message: 'Reorder level must be a valid non-negative number.',
      });
      return;
    }
    const count = selectedRowIds.size;
    const strVal = String(num);
    setRawRows((prev) =>
      prev.map((r) => {
        if (!selectedRowIds.has(r._id)) return r;
        return {
          ...r,
          reorderLevel: strVal,
          reorderLevelModified: true,
        };
      })
    );
    showToast({
      type: 'success',
      message: `Reorder level applied successfully to ${count} selected product${count !== 1 ? 's' : ''}.`,
    });
  };

  const toggleRowProductNature = (rowId: number) => {
    setRawRows((prev) =>
      prev.map((r) => {
        if (r._id !== rowId) return r;
        const newNature: ProductNature = r.productNature === 'BRANDED' ? 'SHOP_PRODUCT' : 'BRANDED';
        return {
          ...r,
          productNature: newNature,
          natureConfidence: 'HIGH' as const,
          isNatureManuallyEdited: true,
        };
      })
    );
  };

  // ── Barcode Generation & Scanning Handlers ────────────────────────────────

  // ── Manufacturer Barcode Scanning (Scan Manufacturer Barcodes Dialog) ─────
  const [isScanModalOpen, setIsScanModalOpen] = useState(false);
  const [scanModalInitialId, setScanModalInitialId] = useState<number | null>(null);

  // Targets formatted for ScanManufacturerBarcodeModal
  const barcodeTargets: BarcodeTargetItem[] = useMemo(() => {
    return rawRows.map((r) => ({
      id: r._id,
      rowNum: r.rowNum,
      name: r.name,
      sku: r.sku,
      barcode: r.barcode,
      barcodeType: r.barcodeType,
      category: r.category,
      priceFormatted: (() => {
        const p = parseImportNumeric(r.sellingPrice);
        return p !== null && p >= 0 ? `₹${p.toFixed(2)}` : null;
      })(),
      priceMinor: (() => {
        const p = parseImportNumeric(r.sellingPrice);
        return p !== null && p >= 0 ? Math.round(p * 100) : null;
      })(),
      unit: r.unit,
      scannedInSession: r.scannedInSession,
    }));
  }, [rawRows]);

  // Taken barcodes in store catalog (scoped to active branch)
  const takenCatalogBarcodes = useMemo(() => {
    const map = new Map<string, { name: string; id?: string }>();
    for (const it of branchScopedItems) {
      if (it.barcode && it.barcode.trim()) {
        map.set(it.barcode.trim(), { name: it.name, id: it.id });
      }
    }
    return map;
  }, [branchScopedItems]);

  // Handler for barcode assignment from ScanManufacturerBarcodeModal
  const handleAssignFromScanModal = useCallback(
    (id: number | string, newBarcode: string | null, barcodeType?: 'MANUFACTURER' | 'INTERNAL' | null) => {
      setRawRows((prev) =>
        prev.map((r) => {
          if (r._id !== id) return r;
          const additional = [...(r.additionalBarcodes || [])];
          if (newBarcode && r.barcode && r.barcode !== newBarcode && r.barcodeType === 'INTERNAL') {
            if (!additional.some((ab) => ab.barcode === r.barcode)) {
              additional.push({ barcode: r.barcode, barcodeType: 'INTERNAL' });
            }
          }
          return {
            ...r,
            barcode: newBarcode || '',
            barcodeType: newBarcode ? (barcodeType || 'MANUFACTURER') : null,
            isBarcodeAutoGenerated: false,
            barcodeError: undefined,
            scannedInSession: Boolean(newBarcode),
            additionalBarcodes: additional,
          };
        })
      );
    },
    []
  );

  const handleGenerateBarcodes = useCallback(() => {
    const seenImportBarcodes = new Set<string>();
    // Pre-populate with existing rows that already have valid non-URL barcodes
    for (const r of rawRows) {
      if (r.barcode && r.barcode.trim() && !isUrlOrDriveLink(r.barcode)) {
        seenImportBarcodes.add(r.barcode.trim());
      }
      if (r.additionalBarcodes) {
        for (const ab of r.additionalBarcodes) {
          if (ab.barcode && ab.barcode.trim() && !isUrlOrDriveLink(ab.barcode)) {
            seenImportBarcodes.add(ab.barcode.trim());
          }
        }
      }
    }

    setRawRows((prev) => {
      let counter = 1;
      return prev.map((r) => {
        let currentBarcode = (r.barcode || '').trim();
        let currentImageUrl = r.imageUrl || '';

        // If the row currently has a drive URL or web link in barcode, move it to imageUrl and clear barcode!
        if (isUrlOrDriveLink(currentBarcode)) {
          if (!currentImageUrl) {
            currentImageUrl = resolveDriveImageUrl(currentBarcode);
          }
          currentBarcode = '';
        }

        // Skip restock products with existing valid barcodes, or manufacturer barcodes
        const isMfr = (r.barcodeType === 'MANUFACTURER' && currentBarcode) || (r.scannedInSession && currentBarcode);
        if (isMfr || (r.matchedItem && currentBarcode) || currentBarcode) {
          return {
            ...r,
            barcode: currentBarcode,
            imageUrl: currentImageUrl,
          };
        }
        // Exclude unresolved duplicate or ambiguous catalog matches until resolved
        if (r.candidates && r.candidates.length > 1 && !r.resolution) {
          return r;
        }
        try {
          const newCode = generateUniqueInternalBarcode(existingBarcodesSet, seenImportBarcodes, counter++);
          seenImportBarcodes.add(newCode);
          return {
            ...r,
            barcode: newCode,
            barcodeType: 'INTERNAL' as const,
            isBarcodeAutoGenerated: true,
            barcodeError: undefined,
          };
        } catch (err: any) {
          return {
            ...r,
            barcodeError: err?.message || 'Barcode generation failed',
          };
        }
      });
    });
  }, [rawRows, existingBarcodesSet]);

  const handleUndoGeneratedBarcodes = useCallback(() => {
    setBarcodeValidationActive(false);
    setRawRows((prev) =>
      prev.map((r) => {
        if (!r.isBarcodeAutoGenerated) return r;
        return {
          ...r,
          barcode: '',
          barcodeType: null,
          isBarcodeAutoGenerated: false,
          barcodeError: undefined,
        };
      })
    );
  }, []);

  const handleRegenerateSingleBarcode = useCallback((rowId: number) => {
    const row = rawRows.find((r) => r._id === rowId);
    if (!row) return;

    // Never overwrite a manufacturer barcode with an internal barcode
    const isMfr = row.barcodeType === 'MANUFACTURER' || row.scannedInSession;
    if (isMfr) return;

    const seenImportBarcodes = new Set<string>();
    for (const r of rawRows) {
      if (r._id !== rowId && r.barcode && r.barcode.trim()) {
        seenImportBarcodes.add(r.barcode.trim());
      }
    }

    try {
      const newCode = generateUniqueInternalBarcode(existingBarcodesSet, seenImportBarcodes);
      setRawRows((prev) =>
        prev.map((r) => {
          if (r._id !== rowId) return r;
          return {
            ...r,
            barcode: newCode,
            barcodeType: 'INTERNAL' as const,
            isBarcodeAutoGenerated: true,
            barcodeError: undefined,
          };
        })
      );
    } catch (err: any) {
      setRawRows((prev) =>
        prev.map((r) => {
          if (r._id !== rowId) return r;
          return {
            ...r,
            barcodeError: err?.message || 'Regeneration failed',
          };
        })
      );
    }
  }, [rawRows, existingBarcodesSet]);

  const removeAllErrors = () => {
    const errIds = new Set(errorRows.map((r) => r._id));
    setRawRows((prev) => prev.filter((r) => !errIds.has(r._id)));
    setSelectedRowIds((prev) => {
      const next = new Set(prev);
      errIds.forEach((id) => next.delete(id));
      return next;
    });
  };

  const removeAllDuplicates = () => {
    const dupIds = new Set(duplicateRows.map((r) => r._id));
    setRawRows((prev) => prev.filter((r) => !dupIds.has(r._id)));
    setSelectedRowIds((prev) => {
      const next = new Set(prev);
      dupIds.forEach((id) => next.delete(id));
      return next;
    });
  };

  // ── Execute Import Submission ──────────────────────────────────────────────

  const handleExecuteImport = async () => {
    if (eligibleRows.length === 0) return;
    if (isBulkProductLimitExceeded) {
      setApiError(bulkProductLimitMessage);
      showToast({ type: 'error', message: bulkProductLimitMessage });
      return;
    }
    const pendingBarcodes = eligibleRows.filter((r) => r.status !== 'RESTOCK' && (!r.barcode || !r.barcode.trim()));
    if (pendingBarcodes.length > 0) {
      setBarcodeValidationActive(true);
      setApiError(`${pendingBarcodes.length} new product(s) have pending barcodes. Please return to Review to generate or scan barcodes.`);
      return;
    }
    const pendingPrices = eligibleRows.filter((r) => {
      const priceTrim = (r.sellingPrice || '').trim();
      const priceVal = parseImportNumeric(priceTrim);
      return !priceTrim || priceVal === null || priceVal < 0;
    });
    if (pendingPrices.length > 0) {
      setPriceValidationActive(true);
      setStep('review');
      setApiError(`${pendingPrices.length} product(s) are missing a valid Selling Price. Please fill in Selling Price before importing.`);
      return;
    }
    setIsSubmitting(true);
    setApiError('');

    try {
      const payloadRows: BulkImportRow[] = eligibleRows.map((r) => {
        const parentMatch = r.matchedItem || existingParentByName.get(r.name.trim().toLowerCase());
        const isRestock = r.status === 'RESTOCK';
        const isNewVariant = r.status === 'NEW_VARIANT';
        const parsedPrice = parseImportNumeric(r.sellingPrice);
        const price = parsedPrice !== null ? Math.round(parsedPrice * 100) : 0;

        const parsedCost = parseImportNumeric(r.costPrice);
        const cost = parsedCost !== null ? Math.round(parsedCost * 100) : 0;

        const recon = getRowReplacementReconciliation(r);
        const parsedStock = parseImportNumeric(r.openingStock);
        const rawStock = parsedStock !== null ? Math.round(parsedStock * 1000) : 0;
        // Deduct pre-received supplier replacement quantity so stock addition is strictly net!
        const stock = recon ? Math.round(recon.remainingImportQty * 1000) : rawStock;
        const reconciledReplacementQtyMilli = recon && recon.reconciledQty > 0 ? Math.round(recon.reconciledQty * 1000) : null;
        const replacementId = recon?.rep?.id || null;

        const taxRateBp = parseGstToBp(r.gstRate) ?? 500;
        const finalBarcode = r.barcode && r.barcode.trim() ? r.barcode.trim() : null;
        const finalBarcodeType = r.barcodeType || (r.isBarcodeAutoGenerated ? 'INTERNAL' : (finalBarcode ? 'MANUFACTURER' : null));

        let finalCatId = r.categoryId ? r.categoryId.trim() : null;
        let finalCatName = r.category ? r.category.trim() : null;

        if (finalCatId) {
          const matched = activeCategories.find((c) => c.id === finalCatId);
          if (matched) {
            finalCatName = matched.name;
          }
        } else if (finalCatName) {
          const matched = activeCategories.find((c) => c.name.toLowerCase() === finalCatName!.toLowerCase());
          if (matched) {
            finalCatId = matched.id;
            finalCatName = matched.name;
          }
        }

        let reorderMilli: number | null = null;
        const parsedReorder = parseImportNumeric(r.reorderLevel);
        if (parsedReorder !== null && parsedReorder >= 0) {
          reorderMilli = Math.round(parsedReorder * 1000);
        } else if (isRestock && r.matchedItem && !r.reorderLevelModified) {
          reorderMilli = r.matchedItem.reorderMilli ?? null;
        } else {
          reorderMilli = 0;
        }

        const parsedMrp = r.mrp ? parseImportNumeric(r.mrp) : null;
        const mrpMinor = parsedMrp !== null ? Math.round(parsedMrp * 100) : null;
        const parsedOffer = r.offerPercentage ? parseImportNumeric(r.offerPercentage) : null;
        const offerPercentage = parsedOffer !== null ? parsedOffer : 0;

        return {
          name: r.name.trim(),
          sku: r.sku.trim() || null,
          barcode: finalBarcode,
          barcodeType: finalBarcodeType,
          additionalBarcodes: r.additionalBarcodes || [],
          productNature: r.productNature || null,
          imageUrl: r.imageUrl ? r.imageUrl.trim() : null,
          hsn: r.hsn.trim() || null,
          unit: r.unit.trim() || 'pcs',
          categoryId: finalCatId,
          category: finalCatName,
          subcategoryId: r.subcategoryId?.trim() || null,
          subcategory: r.subcategory?.trim() || null,
          productType: r.productType || 'Retail',
          size: r.size?.trim() || 'Free Size',
          colour: null,
          purchaseDate: r.purchaseDate?.trim() || (document.getElementById('bulk-global-purchase-date') as HTMLInputElement)?.value || new Date().toISOString().split('T')[0],
          material: r.material?.trim() || null,
          designPattern: r.designPattern?.trim() || null,
          description: r.description?.trim() || null,
          priceMinor: price,
          costMinor: cost,
          mrpMinor,
          offerPercentage,
          taxRateBp,
          taxInclusive: false,
          openingQtyMilli: stock,
          reorderMilli,
          supplierId: r.supplierId?.trim() || null,
          supplier: r.supplierName?.trim() || null,
          isRestock,
          isNewVariant,
          status: r.status,
          parentProductId: parentMatch ? parentMatch.id : null,
          matchedItemId: parentMatch ? parentMatch.id : null,
          updatePrices: isRestock ? r.updatePrices : false,
          reconciledReplacementQtyMilli,
          replacementId,
        };
      });

      const gstVal = parseFloat(gstAmountRupees);
      const res = await bulkImportItems(
        payloadRows,
        importBatchId.current,
        activeBranchId,
        selectedSupplier?.id || selectedSupplierId,
        supplierInvoiceNumber,
        !isNaN(gstVal) && gstVal >= 0 ? gstVal : 0,
        effectiveSupplierName || undefined,
      );
      setImportResult(res);
      setStep('results');
    } catch (err: any) {
      const errMsg = err?.message || 'Import failed. Please review error details.';
      setApiError(errMsg);
      showToast({ type: 'error', message: errMsg });
    } finally {
      setIsSubmitting(false);
    }
  };

  // ── Download Reports ────────────────────────────────────────────────────────

  const handleDownloadFailedRows = () => {
    const invalidList = [...errorRows, ...duplicateRows, ...ambiguousRows];
    const rows = invalidList.map((r) => [
      r.rowNum,
      r.name,
      r.size || '',
      r.costPrice,
      r.openingStock,
      r.purchaseDate || '',
      r.status,
      r.errors.map((e) => e.message).join(' | '),
    ]);
    downloadCsv('supplier_import_failed_rows.csv', ['Row #', ...TEMPLATE_COLUMNS, 'Status', 'Reasons'], rows);
  };

  const handleDownloadImportReport = () => {
    if (!importResult) return;
    const reportRows = importResult.results.map((r) => [
      r.rowIndex,
      r.name || '',
      r.status,
      r.itemId || '',
      r.reason || 'Successfully processed',
    ]);
    downloadCsv('bulk_import_summary_report.csv', ['Row #', 'Product Name', 'Status', 'Item ID', 'Details'], reportRows);
  };

  // ── Total inward stock calculation (net of pre-received replacements) ─────────
  const totalInwardStock = useMemo(() => {
    return eligibleRows.reduce((sum, r) => {
      const recon = getRowReplacementReconciliation(r);
      const qty = recon ? recon.remainingImportQty : (parseImportNumeric(r.openingStock) || 0);
      return sum + qty;
    }, 0);
  }, [eligibleRows, getRowReplacementReconciliation]);

  const purchaseTaxableTotal = useMemo(() => {
    return eligibleRows.reduce((sum, r) => {
      const recon = getRowReplacementReconciliation(r);
      const cost = parseImportNumeric(r.costPrice) || 0;
      const qty = recon ? recon.remainingImportQty : (parseImportNumeric(r.openingStock) || 0);
      return sum + (cost * qty);
    }, 0);
  }, [eligibleRows, getRowReplacementReconciliation]);

  // ── Confirm Step Linking & Restock Calculations ───────────────────────────
  const totalInputRows = rawRows.length;
  const newProductsCount = newRows.length;
  const newVariantsCount = newVariantRows.length;
  const existingRestocksCount = restockRows.length;
  const existingMatchedCount = existingRestocksCount + newVariantsCount;
  const totalInwardUnits = totalInwardStock;

  // Restock details table items
  const restockDetailsList = useMemo(() => {
    return restockRows.map((r) => {
      const normName = r.name.trim().toLowerCase();
      const parent = existingParentByName.get(normName) || (r.matchedItem ? existingParentByName.get(r.matchedItem.name.trim().toLowerCase()) : null) || r.matchedItem;

      const matchedVar = findMatchingVariant(parent, r.size, r.colour);

      let existingStock = 0;
      if (matchedVar) {
        const stMilli = matchedVar.stockMilli ?? (matchedVar as any).stock_milli;
        if (typeof stMilli === 'number') {
          existingStock = Math.round((stMilli / 1000) * 100) / 100;
        }
      } else if (parent) {
        const stMilli = (parent as any).currentStockMilli ?? (parent as any).current_stock_milli;
        if (typeof stMilli === 'number') {
          existingStock = Math.round((stMilli / 1000) * 100) / 100;
        }
      }

      const recon = getRowReplacementReconciliation(r);
      const rawIncomingQty = parseImportNumeric(r.openingStock) ?? 0;
      const incomingQty = recon ? recon.remainingImportQty : rawIncomingQty;
      const finalStock = Math.round((existingStock + incomingQty) * 100) / 100;

      const sizeDisplay = (r.size || matchedVar?.size || 'Free Size').trim();
      const colourDisplay = (r.colour || matchedVar?.colour || '').trim();
      const variantLabel = colourDisplay ? `${sizeDisplay} / ${colourDisplay}` : `${sizeDisplay} / No Colour`;

      return {
        rowId: r._id,
        productName: r.name,
        variant: variantLabel,
        existingStock,
        incomingQuantity: incomingQty,
        finalStock,
        importAction: 'Restock Existing Variant',
      };
    });
  }, [restockRows, existingParentByName, findMatchingVariant, getRowReplacementReconciliation]);

  // New products and variants lists for separate summary
  const newProductsList = useMemo(() => {
    return newRows.map((r) => ({
      rowId: r._id,
      productName: r.name,
      variant: (r.size || 'Free Size').trim() + (r.colour ? ` / ${r.colour.trim()}` : ''),
      category: r.category || 'General',
      incomingQuantity: parseImportNumeric(r.openingStock) ?? 0,
      price: r.sellingPrice ? `₹${r.sellingPrice}` : '—',
    }));
  }, [newRows]);

  const newVariantsList = useMemo(() => {
    return newVariantRows.map((r) => ({
      rowId: r._id,
      productName: r.name,
      variant: (r.size || 'Free Size').trim() + (r.colour ? ` / ${r.colour.trim()}` : ''),
      incomingQuantity: parseImportNumeric(r.openingStock) ?? 0,
      price: r.sellingPrice ? `₹${r.sellingPrice}` : '—',
    }));
  }, [newVariantRows]);

  // ── RENDER ──────────────────────────────────────────────────────────────────

  return (
    <>
      {/* Toast Notification Container (Top-Right of Screen) */}
      {toast && (
        <div
          id="bulk-import-toast"
          role="status"
          aria-live="polite"
          style={{
            position: 'fixed',
            top: '1.25rem',
            right: '1.25rem',
            zIndex: 100000,
            display: 'flex',
            alignItems: 'center',
            gap: '0.625rem',
            padding: '0.75rem 1rem',
            borderRadius: '0.625rem',
            boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.15), 0 8px 10px -6px rgba(0, 0, 0, 0.1)',
            backgroundColor: toast.type === 'success' ? '#f0fdf4' : '#fef2f2',
            border: toast.type === 'success' ? '1.5px solid #86efac' : '1.5px solid #fca5a5',
            color: toast.type === 'success' ? '#166534' : '#991b1b',
            fontSize: '0.875rem',
            fontWeight: 600,
            animation: 'bulkToastIn 0.22s cubic-bezier(0.16, 1, 0.3, 1)',
            maxWidth: '440px',
            pointerEvents: 'auto',
          }}
        >
          {toast.type === 'success' ? (
            <div
              style={{
                width: 26,
                height: 26,
                borderRadius: '50%',
                backgroundColor: '#dcfce7',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <CheckCircleIcon size={18} color="#16a34a" />
            </div>
          ) : (
            <div
              style={{
                width: 26,
                height: 26,
                borderRadius: '50%',
                backgroundColor: '#fee2e2',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <AlertCircleIcon size={18} color="#dc2626" />
            </div>
          )}
          <span style={{ lineHeight: 1.4, flex: 1 }}>{toast.message}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            aria-label="Close notification"
            style={{
              background: 'transparent',
              border: 'none',
              padding: '2px',
              marginLeft: '0.25rem',
              cursor: 'pointer',
              color: toast.type === 'success' ? '#16a34a' : '#dc2626',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              opacity: 0.75,
              transition: 'opacity 0.15s ease',
            }}
            onMouseEnter={(e) => (e.currentTarget.style.opacity = '1')}
            onMouseLeave={(e) => (e.currentTarget.style.opacity = '0.75')}
          >
            <CloseXIcon size={14} />
          </button>
        </div>
      )}

      <div
        className="modal-overlay"
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 1300,
          backgroundColor: isScanModalOpen ? 'transparent' : 'rgba(15, 23, 42, 0.65)',
          backdropFilter: isScanModalOpen ? 'none' : 'blur(3px)',
          padding: 'clamp(0.25rem, 0.75vw, 0.5rem)',
          display: isScanModalOpen ? 'none' : 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          pointerEvents: isScanModalOpen ? 'none' : 'auto',
        }}
      >
        <div
          className="modal-content"
          style={{
            width: '98vw',
            maxWidth: step === 'choose' ? '1060px' : '98vw',
            height: step === 'choose' ? 'auto' : '96vh',
            maxHeight: '92vh',
            display: isScanModalOpen ? 'none' : 'flex',
            flexDirection: 'column',
            boxShadow: '0 25px 60px -12px rgba(49, 46, 129, 0.35)',
            overflow: 'hidden',
            borderRadius: '16px',
            margin: '0 auto',
            background: '#ffffff',
          }}
        >
          {/* ── HEADER ── */}
          <div
            className="modal-header"
            style={{
              flexShrink: 0,
              padding: '1rem 1.5rem',
              background: '#ffffff',
              borderBottom: '1px solid var(--border)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '1rem',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.9rem' }}>
              <div
                style={{
                  width: 42,
                  height: 42,
                  borderRadius: '10px',
                  background: 'var(--primary, #3B1E36)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  boxShadow: '0 4px 12px var(--primary-glow, rgba(59, 30, 54, 0.25))',
                  color: '#ffffff',
                  flexShrink: 0,
                }}
              >
                <PackageBoxIcon size={22} color="#ffffff" />
              </div>
              <div>
                <h3
                  className="card-title"
                  style={{
                    margin: 0,
                    fontSize: '1.2rem',
                    fontWeight: 800,
                    color: 'var(--text-main)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.55rem',
                    letterSpacing: '-0.02em',
                  }}
                >
                  Bulk Product Import
                  <span
                    style={{
                      fontSize: '0.78rem',
                      fontWeight: 600,
                      color: 'var(--text-muted)',
                      background: 'var(--bg-main)',
                      padding: '2px 8px',
                      borderRadius: '6px',
                      border: '1px solid var(--border)',
                    }}
                  >
                    {shopName || 'Supermarket & Retail'}
                  </span>
                </h3>
                {/* Modern Step Progression Pills */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.4rem',
                    marginTop: '0.35rem',
                    fontSize: '0.8rem',
                  }}
                >
                  {[
                    { key: 'choose', num: 1, label: 'Choose Data' },
                    { key: 'review', num: 2, label: 'Review & Fix' },
                    { key: 'confirm', num: 3, label: 'Confirm' },
                    { key: 'results', num: 4, label: 'Results' },
                  ].map((s, idx, arr) => {
                    const stepOrder = ['choose', 'review', 'confirm', 'results'];
                    const currIdx = stepOrder.indexOf(step);
                    const isCurrent = step === s.key;
                    const isPast = currIdx > idx;

                    return (
                      <React.Fragment key={s.key}>
                        <div
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '0.35rem',
                            padding: isCurrent ? '0.2rem 0.65rem' : '0.15rem 0.5rem',
                            borderRadius: '12px',
                            background: isCurrent ? 'var(--primary-light)' : (isPast ? '#f0fdf4' : 'transparent'),
                            color: isCurrent ? 'var(--primary)' : (isPast ? '#15803d' : 'var(--text-muted)'),
                            fontWeight: isCurrent ? 700 : (isPast ? 600 : 500),
                            border: isCurrent ? '1px solid var(--primary-light)' : (isPast ? '1px solid #dcfce7' : '1px solid transparent'),
                            transition: 'all 0.15s ease',
                          }}
                        >
                          <span
                            style={{
                              width: 17,
                              height: 17,
                              borderRadius: '50%',
                              background: isCurrent ? 'var(--primary)' : (isPast ? '#16a34a' : '#cbd5e1'),
                              color: '#ffffff',
                              fontSize: '0.65rem',
                              fontWeight: 800,
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}
                          >
                            {isPast ? <CheckIcon size={10} color="#ffffff" /> : s.num}
                          </span>
                          <span>{s.label}</span>
                        </div>
                        {idx < arr.length - 1 && (
                          <ChevronRightIcon size={12} color="#cbd5e1" />
                        )}
                      </React.Fragment>
                    );
                  })}
                </div>
              </div>
            </div>
            <button
              id="bulk-import-close-btn"
              style={{
                background: '#f8fafc',
                border: '1px solid var(--border)',
                color: 'var(--text-muted)',
                cursor: 'pointer',
                width: '34px',
                height: '34px',
                borderRadius: '8px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                transition: 'all 0.15s ease',
              }}
              onClick={onClose}
              disabled={isSubmitting}
              title="Close"
              onMouseEnter={(e) => {
                e.currentTarget.style.background = '#fee2e2';
                e.currentTarget.style.color = '#ef4444';
                e.currentTarget.style.borderColor = '#fca5a5';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = '#f8fafc';
                e.currentTarget.style.color = 'var(--text-muted)';
                e.currentTarget.style.borderColor = 'var(--border)';
              }}
            >
              <CloseXIcon size={16} />
            </button>
          </div>

          {/* ── BODY ── */}
          <div
            style={{
              flex: 1,
              minHeight: 0,
              overflowY: step === 'review' ? 'hidden' : 'auto',
              display: 'flex',
              flexDirection: 'column',
              padding: step === 'review' ? '0.75rem 1.25rem' : '1.5rem',
              background: '#ffffff',
            }}
          >
            {/* Inject micro styles for animations and focus */}
            <style>{`
            @keyframes bulkSpin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
            .bulk-spin { animation: bulkSpin 0.9s linear infinite; }
            @keyframes bulkToastIn {
              from {
                opacity: 0;
                transform: translateY(-8px) scale(0.96);
              }
              to {
                opacity: 1;
                transform: translateY(0) scale(1);
              }
            }
            .bulk-table-input:focus {
              border-color: var(--primary, #3B1E36) !important;
              box-shadow: 0 0 0 2px var(--primary-glow, rgba(59, 30, 54, 0.18)) !important;
              outline: none !important;
            }
          `}</style>

            {/* ══════════════════════════════════════════════════════════════════════
              STEP 1: CHOOSE DATA (8-COLUMN SUPPLIER FORMAT)
             ══════════════════════════════════════════════════════════════════════ */}
            {step === 'choose' && (
              <div className="bulk-bento-container">
                {/* Method Navigation Segmented Pills */}
                <div className="bulk-method-nav">
                  <button
                    id="bulk-tab-upload"
                    onClick={() => { setActiveTab('upload'); setParseError(''); }}
                    className={`bulk-method-pill ${activeTab === 'upload' ? 'active' : ''}`}
                  >
                    <UploadCloudIcon size={16} color={activeTab === 'upload' ? 'var(--primary)' : 'var(--text-muted)'} />
                    <span>Upload File (Excel / CSV)</span>
                    {activeTab === 'upload' && <span className="bulk-method-dot"></span>}
                  </button>
                  <button
                    id="bulk-tab-paste"
                    onClick={() => { setActiveTab('paste'); setParseError(''); }}
                    className={`bulk-method-pill ${activeTab === 'paste' ? 'active' : ''}`}
                  >
                    <ClipboardPasteIcon size={16} color={activeTab === 'paste' ? 'var(--primary)' : 'var(--text-muted)'} />
                    <span>Paste Spreadsheet Data</span>
                    {activeTab === 'paste' && <span className="bulk-method-dot"></span>}
                  </button>
                  <button
                    id="bulk-tab-manual"
                    onClick={() => { setActiveTab('manual'); setParseError(''); }}
                    className={`bulk-method-pill ${activeTab === 'manual' ? 'active' : ''}`}
                  >
                    <Edit3Icon size={16} color={activeTab === 'manual' ? 'var(--primary)' : 'var(--text-muted)'} />
                    <span>Enter Data Manually</span>
                    {activeTab === 'manual' && <span className="bulk-method-dot"></span>}
                  </button>
                  {onOpenSupplierInvoiceConverter && (
                    <button
                      type="button"
                      id="bulk-tab-convert-invoice"
                      onClick={onOpenSupplierInvoiceConverter}
                      className="bulk-method-pill"
                      title="Upload PDF, JPG, or PNG supplier invoices to extract products"
                      style={{
                        background: 'var(--primary-soft, #f5f3ff)',
                        border: '1px solid var(--border, #ddd6fe)',
                        color: 'var(--primary)',
                        fontWeight: 600,
                      }}
                    >
                      <FileSpreadsheetIcon size={16} color="var(--primary)" />
                      <span>Import from Supplier Invoice</span>
                    </button>
                  )}
                </div>

                {/* TAB A: UPLOAD FILE BENTO GRID */}
                {activeTab === 'upload' && (
                  <div className="bulk-bento-grid">
                    {/* LEFT BENTO TILE: Interactive Hero Dropzone */}
                    <div
                      id="bulk-drop-zone"
                      onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
                      onDragLeave={() => setIsDragging(false)}
                      onDrop={handleDrop}
                      onClick={() => fileInputRef.current?.click()}
                      className={`bulk-bento-hero-dropzone ${isDragging ? 'dragging' : ''}`}
                    >
                      <div className="bulk-drop-icon-squircle">
                        <UploadCloudIcon size={26} color="var(--primary)" />
                      </div>

                      <div className="bulk-bento-hero-title">
                        {fileName ? (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', color: '#16a34a' }}>
                            <CheckCircleIcon size={18} color="#16a34a" />
                            <span>File Ready: {fileName}</span>
                          </span>
                        ) : (
                          <span>Drop supplier CSV or Excel file here</span>
                        )}
                      </div>

                      <div className="bulk-bento-hero-subtitle">
                        {fileName
                          ? 'Click browse to select a different file or continue to review.'
                          : 'Drag & drop your catalog spreadsheet or click browse to upload from your device'}
                      </div>

                      <button
                        type="button"
                        className="bulk-bento-browse-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          fileInputRef.current?.click();
                        }}
                      >
                        <UploadCloudIcon size={14} color="#ffffff" />
                        <span>{fileName ? 'Choose Another File' : 'Browse Computer'}</span>
                      </button>

                      <div className="bulk-format-tags">
                        <span className="bulk-format-tag">.XLSX</span>
                        <span className="bulk-format-tag">.XLS</span>
                        <span className="bulk-format-tag">.CSV</span>
                        <span className="bulk-format-tag">.TSV</span>
                        <span className="bulk-format-tag">.TXT</span>
                      </div>

                      <input
                        ref={fileInputRef}
                        id="bulk-file-input"
                        type="file"
                        accept=".csv,.xlsx,.xls,.tsv,.txt"
                        style={{ display: 'none' }}
                        onChange={handleFileChange}
                      />
                    </div>

                    {/* RIGHT BENTO COLUMN: Templates + Format Specs */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
                      {/* BENTO CARD 1: Official Templates */}
                      <div className="bulk-bento-card">
                        <div className="bulk-bento-header-row">
                          <div className="bulk-bento-header-left">
                            <div className="bulk-bento-badge-icon indigo">
                              <FileSpreadsheetIcon size={15} />
                            </div>
                            <span className="bulk-bento-card-title">Official Import Templates</span>
                          </div>
                          <span style={{ fontSize: '0.65rem', fontWeight: 700, padding: '0.1rem 0.45rem', borderRadius: '4px', background: '#dcfce7', color: '#15803d' }}>
                            Recommended
                          </span>
                        </div>
                        <div className="bulk-bento-card-desc">
                          Pre-formatted files with sample supermarket items for instant catalog upload.
                        </div>

                        <div className="bulk-template-grid">
                          <div
                            className="bulk-template-tile"
                            id="bulk-download-excel-template"
                            onClick={downloadExcelTemplate}
                            title="Download Excel (.xlsx) Template with sample items"
                          >
                            <div className="bulk-template-icon-squircle excel">
                              <FileSpreadsheetIcon size={16} color="#16a34a" />
                            </div>
                            <div className="bulk-template-info">
                              <span className="bulk-template-name">Excel Template</span>
                              <span className="bulk-template-sub">.xlsx format</span>
                            </div>
                            <div className="bulk-template-download-btn">
                              <DownloadIcon size={13} />
                            </div>
                          </div>

                          <div
                            className="bulk-template-tile"
                            id="bulk-download-csv-template"
                            onClick={() => downloadCsv('supplier_product_template.csv', TEMPLATE_COLUMNS, SAMPLE_SUPPLIER_ROWS)}
                            title="Download CSV Template with sample items"
                          >
                            <div className="bulk-template-icon-squircle csv">
                              <FileSpreadsheetIcon size={16} color="#2563eb" />
                            </div>
                            <div className="bulk-template-info">
                              <span className="bulk-template-name">CSV Template</span>
                              <span className="bulk-template-sub">.csv format</span>
                            </div>
                            <div className="bulk-template-download-btn">
                              <DownloadIcon size={13} />
                            </div>
                          </div>

                          {onOpenSupplierInvoiceConverter && (
                            <div
                              className="bulk-template-tile"
                              id="bulk-open-invoice-converter-btn"
                              onClick={onOpenSupplierInvoiceConverter}
                              title="Upload a supplier invoice in PDF, JPG, or PNG to convert to Excel import template"
                              style={{
                                gridColumn: '1 / -1',
                                background: 'var(--primary-soft, #f5f3ff)',
                                border: '1.5px dashed var(--border, #a5b4fc)',
                              }}
                            >
                              <div className="bulk-template-icon-squircle purple">
                                <FileSpreadsheetIcon size={16} color="var(--primary)" />
                              </div>
                              <div className="bulk-template-info">
                                <span className="bulk-template-name" style={{ color: 'var(--primary)', fontWeight: 700 }}>
                                  Import from Supplier Invoice
                                </span>
                                <span className="bulk-template-sub">
                                  Scan PDF, JPG, or PNG invoice
                                </span>
                              </div>
                              <div
                                className="bulk-template-download-btn"
                                style={{
                                  background: 'var(--primary, #3B1E36)',
                                  borderColor: 'var(--primary, #3B1E36)',
                                  color: '#ffffff',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                }}
                              >
                                <svg
                                  width="15"
                                  height="15"
                                  viewBox="0 0 24 24"
                                  fill="none"
                                  stroke="#ffffff"
                                  strokeWidth="2.8"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                >
                                  <polyline points="9 18 15 12 9 6"></polyline>
                                </svg>
                              </div>
                            </div>
                          )}
                        </div>
                      </div>

                      {/* BENTO CARD 2: Simplified 8-Column Format Specs */}
                      <div className="bulk-bento-card">
                        <div className="bulk-bento-header-row">
                          <div className="bulk-bento-header-left">
                            <div className="bulk-bento-badge-icon purple">
                              <SparklesIcon size={15} color="var(--primary)" />
                            </div>
                            <span className="bulk-bento-card-title">Simplified 8-Column Format</span>
                          </div>
                          <span style={{ fontSize: '0.65rem', fontWeight: 700, padding: '0.1rem 0.45rem', borderRadius: '4px', background: 'var(--primary-soft, #f5f3ff)', color: 'var(--primary)', border: '1px solid var(--border-light, #ede9fe)' }}>
                            Smart Auto-Fill
                          </span>
                        </div>
                        <div className="bulk-bento-card-desc">
                          Textile &amp; General Retail Template Columns:
                        </div>

                        <div className="bulk-columns-spec-grid">
                          {TEMPLATE_COLUMNS.map((c, i) => {
                            const isReq = c === 'Product Name';
                            return (
                              <div
                                key={c}
                                className={`bulk-column-pill ${isReq ? 'required' : ''}`}
                                title={isReq ? `${c} is mandatory` : `${c} optional/auto-filled`}
                              >
                                <span>{c}</span>
                                {isReq && <span className="bulk-col-req-badge">Req</span>}
                              </div>
                            );
                          })}
                        </div>

                        <div className="bulk-bento-ai-footer">
                          <SparklesIcon size={14} color="var(--primary)" />
                          <span>Detects existing items and restocks shelf quantity without duplicate products.</span>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* TAB B: PASTE SPREADSHEET DATA BENTO GRID */}
                {activeTab === 'paste' && (
                  <div className="bulk-bento-grid">
                    <div className="bulk-bento-card" style={{ gap: '0.75rem' }}>
                      <div className="bulk-bento-header-row">
                        <div className="bulk-bento-header-left">
                          <div className="bulk-bento-badge-icon purple">
                            <ClipboardPasteIcon size={15} color="var(--primary)" />
                          </div>
                          <span className="bulk-bento-card-title">Paste Tabular Data</span>
                        </div>
                        <button
                          onClick={() => setPasteText(SAMPLE_SUPPLIER_ROWS.map((r) => r.join('\t')).join('\n'))}
                          className="btn btn-secondary"
                          style={{ fontSize: '0.76rem', padding: '0.25rem 0.65rem' }}
                        >
                          Insert Sample Data
                        </button>
                      </div>

                      <textarea
                        id="bulk-paste-area"
                        value={pasteText}
                        onChange={(e) => setPasteText(e.target.value)}
                        placeholder={"Product Name\tSize\tCost\tStock\nMen's Cotton Formal Shirt\tL\t350\t25"}
                        style={{
                          width: '100%', minHeight: '190px', padding: '0.75rem',
                          borderRadius: '8px', border: '1px solid var(--border)',
                          background: '#f8fafc', color: 'var(--text-main)',
                          fontSize: '0.82rem', fontFamily: 'monospace',
                          resize: 'none', boxSizing: 'border-box',
                        }}
                      />

                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <button
                          id="bulk-parse-paste-btn"
                          onClick={handleParsePaste}
                          className="btn btn-primary"
                          style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', padding: '0.5rem 1.25rem', fontSize: '0.85rem' }}
                        >
                          <span>Parse &amp; Review Data</span>
                          <ArrowRightIcon size={14} />
                        </button>
                        {pasteText && (
                          <button
                            type="button"
                            onClick={() => setPasteText('')}
                            className="btn btn-secondary"
                            style={{ fontSize: '0.78rem', padding: '0.35rem 0.65rem' }}
                          >
                            Clear Text
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="bulk-bento-card" style={{ justifyContent: 'space-between' }}>
                      <div>
                        <div className="bulk-bento-header-row">
                          <div className="bulk-bento-header-left">
                            <div className="bulk-bento-badge-icon indigo">
                              <SparklesIcon size={15} />
                            </div>
                            <span className="bulk-bento-card-title">Expected Column Order</span>
                          </div>
                        </div>
                        <div className="bulk-bento-card-desc">
                          Textile &amp; Retail columns parsed from Excel or Google Sheets:
                        </div>

                        <div className="bulk-columns-spec-grid" style={{ gridTemplateColumns: 'repeat(2, 1fr)' }}>
                          {TEMPLATE_COLUMNS.map((c, i) => {
                            const isReq = c === 'Product Name';
                            return (
                              <div
                                key={c}
                                className={`bulk-column-pill ${isReq ? 'required' : ''}`}
                              >
                                <span>{i + 1}. {c}</span>
                                {isReq && <span className="bulk-col-req-badge">Req</span>}
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      <div className="bulk-bento-ai-footer">
                        <SparklesIcon size={14} color="var(--primary)" />
                        <span>Tab-separated rows from clipboard are automatically parsed into individual product fields.</span>
                      </div>
                    </div>
                  </div>
                )}

                {/* TAB C: MANUAL ENTRY BENTO GRID */}
                {activeTab === 'manual' && (
                  <div className="bulk-bento-grid">
                    <div className="bulk-bento-card" style={{ gap: '0.85rem' }}>
                      <div className="bulk-bento-header-row">
                        <div className="bulk-bento-header-left">
                          <div className="bulk-bento-badge-icon purple">
                            <Edit3Icon size={15} color="var(--primary)" />
                          </div>
                          <span className="bulk-bento-card-title">Interactive Smart Grid</span>
                        </div>
                        <span style={{ fontSize: '0.65rem', fontWeight: 700, padding: '0.1rem 0.45rem', borderRadius: '4px', background: '#dcfce7', color: '#15803d' }}>
                          Live  Validation
                        </span>
                      </div>

                      <div style={{ fontSize: '0.86rem', color: 'var(--text-main)', fontWeight: 600 }}>
                        Type products directly with automatic barcode and category suggestions
                      </div>

                      <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', lineHeight: 1.5 }}>
                        The Smart Grid allows you to enter products like a spreadsheet with real-time SKU generation, conflict resolution, EAN-13 barcode generation, and duplicate checking.
                      </div>

                      <button
                        id="bulk-start-manual-btn"
                        onClick={handleStartManual}
                        className="btn btn-primary"
                        style={{ alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: '0.45rem', padding: '0.55rem 1.25rem', marginTop: 'auto' }}
                      >
                        <span>Open Interactive Smart Grid</span>
                        <ArrowRightIcon size={14} />
                      </button>
                    </div>

                    <div className="bulk-bento-card" style={{ justifyContent: 'space-between' }}>
                      <div>
                        <div className="bulk-bento-header-row">
                          <div className="bulk-bento-header-left">
                            <div className="bulk-bento-badge-icon indigo">
                              <SparklesIcon size={15} />
                            </div>
                            <span className="bulk-bento-card-title">Automated Features</span>
                          </div>
                        </div>

                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginTop: '0.25rem' }}>
                          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.45rem', fontSize: '0.78rem' }}>
                            <CheckCircleIcon size={15} color="#16a34a" />
                            <span style={{ color: 'var(--text-main)' }}><strong>Unique Short SKUs:</strong> Auto-generated based on item name.</span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.45rem', fontSize: '0.78rem' }}>
                            <CheckCircleIcon size={15} color="#16a34a" />
                            <span style={{ color: 'var(--text-main)' }}><strong>Internal Barcodes:</strong> Standard EAN-13 check-digit barcodes.</span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.45rem', fontSize: '0.78rem' }}>
                            <CheckCircleIcon size={15} color="#16a34a" />
                            <span style={{ color: 'var(--text-main)' }}><strong>Category Suggestions:</strong> Matches against existing shop departments.</span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.45rem', fontSize: '0.78rem' }}>
                            <CheckCircleIcon size={15} color="#16a34a" />
                            <span style={{ color: 'var(--text-main)' }}><strong>Restock Match:</strong> Detects existing items and updates quantity safely.</span>
                          </div>
                        </div>
                      </div>

                      <div className="bulk-bento-ai-footer">
                        <SparklesIcon size={14} color="var(--primary)" />
                        <span>Ready to add up to 500 items in a single transaction.</span>
                      </div>
                    </div>
                  </div>
                )}

                {parseError && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.5rem',
                      padding: '0.65rem 0.85rem',
                      borderRadius: '8px',
                      background: '#fef2f2',
                      border: '1px solid #fecaca',
                      color: '#b91c1c',
                      fontSize: '0.82rem',
                      fontWeight: 500,
                    }}
                  >
                    <AlertTriangleIcon size={16} color="#dc2626" />
                    <span>{parseError}</span>
                  </div>
                )}
              </div>
            )}

            {/* ══════════════════════════════════════════════════════════════════════
              STEP 2: REVIEW & FIX — MAIN INTERACTIVE PREVIEW
             ══════════════════════════════════════════════════════════════════════ */}
            {step === 'review' && (
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.55rem',
                  overflow: 'visible',
                }}
              >
                {isBulkProductLimitExceeded && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.75rem',
                      padding: '0.65rem 0.9rem',
                      borderRadius: '10px',
                      background: '#fef2f2',
                      border: '1px solid #fecaca',
                      color: '#b91c1c',
                      fontSize: '0.82rem',
                      fontWeight: 600,
                      flexShrink: 0,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <Crown size={16} color="#d97706" style={{ flexShrink: 0 }} />
                      <span>{bulkProductLimitMessage}</span>
                    </div>
                    {onUpgradePlan && (
                      <button
                        type="button"
                        onClick={() => onUpgradePlan('Unlimited Products DB')}
                        className="plan-locked-chip-dark"
                        style={{ flex: 'unset', minHeight: '32px', padding: '0.3rem 0.75rem', whiteSpace: 'nowrap' }}
                      >
                        <Crown size={13} color="#facc15" />
                        <span style={{ fontSize: '0.75rem', fontWeight: 700 }}>Upgrade Plan</span>
                      </button>
                    )}
                  </div>
                )}
                {/* TOP SUMMARY FILTER BAR */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem', flexShrink: 0, padding: '0.2rem 0', position: 'relative', zIndex: 50 }}>
                  <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', alignItems: 'center' }}>
                    <button
                      id="bulk-filter-all"
                      onClick={() => setFilter('all')}
                      style={{
                        padding: '0.35rem 0.75rem', borderRadius: '20px',
                        border: filter === 'all' ? '1.5px solid var(--primary)' : '1px solid var(--border)',
                        background: filter === 'all' ? 'var(--primary-light)' : '#ffffff',
                        color: filter === 'all' ? 'var(--primary)' : 'var(--text-main)',
                        fontWeight: 700, fontSize: '0.8rem', cursor: 'pointer',
                        display: 'inline-flex', alignItems: 'center', gap: '0.35rem',
                        transition: 'all 0.15s ease',
                        boxShadow: filter === 'all' ? '0 1px 4px rgba(109,74,255,0.15)' : 'none',
                      }}
                    >
                      <LayersIcon size={13} color={filter === 'all' ? 'var(--primary)' : '#64748b'} />
                      <span>All Rows</span>
                      <span style={{
                        padding: '1px 6px', borderRadius: '10px',
                        background: filter === 'all' ? 'var(--primary)' : '#f1f5f9',
                        color: filter === 'all' ? '#ffffff' : '#475569',
                        fontSize: '0.72rem', fontWeight: 700,
                      }}>
                        {validatedRows.length}
                      </span>
                    </button>
                    <button
                      id="bulk-filter-new"
                      onClick={() => setFilter('new')}
                      style={{
                        padding: '0.35rem 0.75rem', borderRadius: '20px',
                        border: filter === 'new' ? '1.5px solid #6366f1' : '1px solid #e0e7ff',
                        background: filter === 'new' ? '#eef2ff' : '#f8faff',
                        color: '#4338ca',
                        fontWeight: 700, fontSize: '0.8rem', cursor: 'pointer',
                        display: 'inline-flex', alignItems: 'center', gap: '0.35rem',
                        transition: 'all 0.15s ease',
                        boxShadow: filter === 'new' ? '0 1px 4px rgba(99,102,241,0.2)' : 'none',
                      }}
                    >
                      <SparklesIcon size={13} color="#4338ca" />
                      <span>New Products</span>
                      <span style={{
                        padding: '1px 6px', borderRadius: '10px',
                        background: filter === 'new' ? '#4338ca' : '#e0e7ff',
                        color: filter === 'new' ? '#ffffff' : '#4338ca',
                        fontSize: '0.72rem', fontWeight: 700,
                      }}>
                        {newRows.length}
                      </span>
                    </button>
                    {newVariantRows.length > 0 && (
                      <button
                        id="bulk-filter-variant"
                        onClick={() => setFilter('variant')}
                        style={{
                          padding: '0.35rem 0.75rem', borderRadius: '20px',
                          border: filter === 'variant' ? '1.5px solid #0284c7' : '1px solid #bae6fd',
                          background: filter === 'variant' ? '#e0f2fe' : '#f0f9ff',
                          color: '#0369a1',
                          fontWeight: 700, fontSize: '0.8rem', cursor: 'pointer',
                          display: 'inline-flex', alignItems: 'center', gap: '0.35rem',
                          transition: 'all 0.15s ease',
                          boxShadow: filter === 'variant' ? '0 1px 4px rgba(2,132,199,0.2)' : 'none',
                        }}
                      >
                        <SparklesIcon size={13} color="#0284c7" />
                        <span>New Variants</span>
                        <span style={{
                          padding: '1px 6px', borderRadius: '10px',
                          background: filter === 'variant' ? '#0284c7' : '#bae6fd',
                          color: filter === 'variant' ? '#ffffff' : '#0369a1',
                          fontSize: '0.72rem', fontWeight: 700,
                        }}>
                          {newVariantRows.length}
                        </span>
                      </button>
                    )}
                    <button
                      id="bulk-filter-restock"
                      onClick={() => setFilter('restock')}
                      style={{
                        padding: '0.35rem 0.75rem', borderRadius: '20px',
                        border: filter === 'restock' ? '1.5px solid #16a34a' : '1px solid #bbf7d0',
                        background: filter === 'restock' ? '#dcfce7' : '#f0fdf4',
                        color: '#15803d',
                        fontWeight: 700, fontSize: '0.8rem', cursor: 'pointer',
                        display: 'inline-flex', alignItems: 'center', gap: '0.35rem',
                        transition: 'all 0.15s ease',
                        boxShadow: filter === 'restock' ? '0 1px 4px rgba(22,163,74,0.2)' : 'none',
                      }}
                    >
                      <RefreshCwIcon size={12} color="#15803d" />
                      <span>Restocks</span>
                      <span style={{
                        padding: '1px 6px', borderRadius: '10px',
                        background: filter === 'restock' ? '#15803d' : '#dcfce7',
                        color: filter === 'restock' ? '#ffffff' : '#15803d',
                        fontSize: '0.72rem', fontWeight: 700,
                      }}>
                        {restockRows.length}
                      </span>
                    </button>
                    {ambiguousRows.length > 0 && (
                      <button
                        id="bulk-filter-ambiguous"
                        onClick={() => setFilter('ambiguous')}
                        style={{
                          padding: '0.35rem 0.75rem', borderRadius: '20px',
                          border: filter === 'ambiguous' ? '1.5px solid #d97706' : '1px solid #fde68a',
                          background: filter === 'ambiguous' ? '#fef3c7' : '#fffbeb',
                          color: '#b45309',
                          fontWeight: 700, fontSize: '0.8rem', cursor: 'pointer',
                          display: 'inline-flex', alignItems: 'center', gap: '0.35rem',
                          transition: 'all 0.15s ease',
                        }}
                      >
                        <AlertTriangleIcon size={13} color="#b45309" />
                        <span>Needs Review</span>
                        <span style={{
                          padding: '1px 6px', borderRadius: '10px',
                          background: filter === 'ambiguous' ? '#b45309' : '#fde68a',
                          color: filter === 'ambiguous' ? '#ffffff' : '#b45309',
                          fontSize: '0.72rem', fontWeight: 700,
                        }}>
                          {ambiguousRows.length}
                        </span>
                      </button>
                    )}
                    {duplicateRows.length > 0 && (
                      <button
                        id="bulk-filter-duplicate"
                        onClick={() => setFilter('duplicate')}
                        style={{
                          padding: '0.35rem 0.75rem', borderRadius: '20px',
                          border: filter === 'duplicate' ? '1.5px solid #ea580c' : '1px solid #fed7aa',
                          background: filter === 'duplicate' ? '#ffedd5' : '#fff7ed',
                          color: '#c2410c',
                          fontWeight: 700, fontSize: '0.8rem', cursor: 'pointer',
                          display: 'inline-flex', alignItems: 'center', gap: '0.35rem',
                          transition: 'all 0.15s ease',
                        }}
                      >
                        <CopyIcon size={13} color="#c2410c" />
                        <span>Duplicate Rows</span>
                        <span style={{
                          padding: '1px 6px', borderRadius: '10px',
                          background: filter === 'duplicate' ? '#c2410c' : '#fed7aa',
                          color: filter === 'duplicate' ? '#ffffff' : '#c2410c',
                          fontSize: '0.72rem', fontWeight: 700,
                        }}>
                          {duplicateRows.length}
                        </span>
                      </button>
                    )}
                    {errorRows.length > 0 && (
                      <button
                        id="bulk-filter-error"
                        onClick={() => setFilter('error')}
                        style={{
                          padding: '0.35rem 0.75rem', borderRadius: '20px',
                          border: filter === 'error' ? '1.5px solid #dc2626' : '1px solid #fecaca',
                          background: filter === 'error' ? '#fee2e2' : '#fef2f2',
                          color: '#b91c1c',
                          fontWeight: 700, fontSize: '0.8rem', cursor: 'pointer',
                          display: 'inline-flex', alignItems: 'center', gap: '0.35rem',
                          transition: 'all 0.15s ease',
                        }}
                      >
                        <AlertCircleIcon size={13} color="#b91c1c" />
                        <span>Errors</span>
                        <span style={{
                          padding: '1px 6px', borderRadius: '10px',
                          background: filter === 'error' ? '#b91c1c' : '#fecaca',
                          color: filter === 'error' ? '#ffffff' : '#b91c1c',
                          fontSize: '0.72rem', fontWeight: 700,
                        }}>
                          {errorRows.length}
                        </span>
                      </button>
                    )}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', fontSize: '0.82rem', color: 'var(--text-muted)', flexWrap: 'wrap' }}>
                    {/* ── Global Supplier Name Input Box (with Directory Suggestions) ── */}
                    <div
                      ref={supplierDropdownRef}
                      id="bulk-supplier-name-container"
                      className="bulk-toolbar-pill"
                      style={{
                        position: 'relative',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.45rem',
                        background: effectiveSupplierName ? '#f0fdf4' : '#f8fafc',
                        padding: '0.3rem 0.65rem',
                        minHeight: '32px',
                        borderRadius: '8px',
                        border: effectiveSupplierName ? '1.5px solid #10b981' : '1.5px solid #cbd5e1',
                        boxShadow: effectiveSupplierName ? '0 1px 2px rgba(16, 185, 129, 0.1)' : 'none',
                        transition: 'all 0.15s ease',
                        boxSizing: 'border-box',
                        zIndex: isSupplierDropdownOpen ? 9999 : 'auto',
                      }}
                    >
                      <TruckIcon size={14} color={effectiveSupplierName ? '#059669' : '#64748b'} />
                      <span style={{ fontSize: '0.78rem', fontWeight: 600, color: effectiveSupplierName ? '#065f46' : '#475569', whiteSpace: 'nowrap' }}>
                        Supplier:
                      </span>
                      <input
                        id="bulk-supplier-name-input"
                        className="bulk-pill-input"
                        type="text"
                        placeholder="Type supplier name (optional)"
                        value={supplierSearchText}
                        onFocus={() => setIsSupplierDropdownOpen(true)}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setSupplierSearchText(nextVal);
                          const exact = suppliersList.find(
                            (s) => s.name.trim().toLowerCase() === nextVal.trim().toLowerCase(),
                          );
                          setSelectedSupplierId(exact ? exact.id : '');
                          setIsSupplierDropdownOpen(true);
                        }}
                        style={{
                          width: '175px',
                          border: 0,
                          borderStyle: 'none',
                          outline: 'none',
                          background: 'transparent',
                          backgroundColor: 'transparent',
                          boxShadow: 'none',
                          WebkitAppearance: 'none',
                          MozAppearance: 'none',
                          appearance: 'none',
                          padding: '0 2px',
                          margin: 0,
                          fontSize: '0.8rem',
                          fontWeight: 600,
                          color: '#0f172a',
                          lineHeight: '1.2',
                        }}
                        title="Type any supplier name (auto-created if new) or pick an existing supplier"
                      />
                      {effectiveSupplierName && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedSupplierId('');
                            setSupplierSearchText('');
                          }}
                          style={{
                            background: 'none',
                            border: 'none',
                            color: '#059669',
                            cursor: 'pointer',
                            padding: '0 2px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            fontSize: '0.72rem',
                            lineHeight: 1,
                            opacity: 0.75,
                          }}
                          title="Clear supplier name"
                        >
                          ✕
                        </button>
                      )}

                      {isSupplierDropdownOpen && (
                        <div
                          style={{
                            position: 'absolute',
                            left: 0,
                            top: supplierDropDirection === 'up' ? 'auto' : 'calc(100% + 4px)',
                            bottom: supplierDropDirection === 'up' ? 'calc(100% + 4px)' : 'auto',
                            zIndex: 9999,
                            width: '320px',
                            maxWidth: 'calc(100vw - 32px)',
                            background: '#ffffff',
                            border: '1px solid #cbd5e1',
                            borderRadius: '10px',
                            boxShadow: '0 12px 28px -4px rgba(0, 0, 0, 0.2), 0 8px 12px -6px rgba(0, 0, 0, 0.12)',
                            padding: '0.55rem',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '0.35rem',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.15rem 0.35rem 0.3rem', borderBottom: '1px solid #f1f5f9' }}>
                            <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                              Saved Suppliers
                            </span>
                            {supplierSearchText.trim() && !selectedSupplier && (
                              <span style={{ fontSize: '0.7rem', color: '#059669', fontWeight: 600 }}>
                                New supplier will be saved
                              </span>
                            )}
                          </div>

                          <div style={{ maxHeight: '190px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '2px' }}>
                            {loadingSuppliers ? (
                              <div style={{ padding: '0.65rem', textAlign: 'center', fontSize: '0.78rem', color: '#64748b', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem' }}>
                                <RefreshCwIcon size={13} color="var(--primary)" spinning />
                                <span>Loading suppliers...</span>
                              </div>
                            ) : filteredSuppliers.length === 0 ? (
                              <div style={{ padding: '0.6rem', textAlign: 'center', fontSize: '0.78rem', color: '#64748b' }}>
                                {supplierSearchText.trim()
                                  ? `Will create & link supplier "${supplierSearchText.trim()}"`
                                  : 'No saved suppliers yet — type any name above'}
                              </div>
                            ) : (
                              filteredSuppliers.map((s) => {
                                const isSelected = s.id === (selectedSupplier?.id || selectedSupplierId);
                                return (
                                  <button
                                    key={s.id}
                                    type="button"
                                    onClick={() => {
                                      setSelectedSupplierId(s.id);
                                      setSupplierSearchText(s.name);
                                      setIsSupplierDropdownOpen(false);
                                    }}
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      padding: '0.4rem 0.55rem',
                                      borderRadius: '6px',
                                      border: 'none',
                                      background: isSelected ? '#ecfdf5' : 'transparent',
                                      cursor: 'pointer',
                                      textAlign: 'left',
                                      transition: 'background 0.1s ease',
                                      width: '100%',
                                    }}
                                    onMouseEnter={(e) => {
                                      if (!isSelected) e.currentTarget.style.background = '#f1f5f9';
                                    }}
                                    onMouseLeave={(e) => {
                                      if (!isSelected) e.currentTarget.style.background = 'transparent';
                                    }}
                                  >
                                    <div style={{ minWidth: 0, flex: 1 }}>
                                      <div style={{ fontSize: '0.82rem', fontWeight: 600, color: isSelected ? '#065f46' : '#1e293b', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                        {s.name}
                                      </div>
                                      {(s.phone || s.gstin) && (
                                        <div style={{ fontSize: '0.7rem', color: '#64748b', marginTop: '1px' }}>
                                          {s.phone && <span>{s.phone}</span>}
                                          {s.phone && s.gstin && <span> • </span>}
                                          {s.gstin && <span>GST: {s.gstin}</span>}
                                        </div>
                                      )}
                                    </div>
                                    {isSelected && <CheckIcon size={14} color="#059669" />}
                                  </button>
                                );
                              })
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* ── Supplier Invoice Number for Reconciliation ── */}
                    <div
                      id="bulk-supplier-inv-container"
                      className="bulk-toolbar-pill"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.45rem',
                        background: supplierInvoiceNumber.trim() ? '#f0f9ff' : '#f8fafc',
                        padding: '0.3rem 0.65rem',
                        minHeight: '32px',
                        borderRadius: '8px',
                        border: supplierInvoiceNumber.trim() ? '1.5px solid #0284c7' : '1.5px solid #cbd5e1',
                        boxShadow: supplierInvoiceNumber.trim() ? '0 1px 2px rgba(2, 132, 199, 0.1)' : 'none',
                        transition: 'all 0.15s ease',
                        boxSizing: 'border-box',
                      }}
                    >
                      <span style={{ fontSize: '0.78rem', fontWeight: 600, color: supplierInvoiceNumber.trim() ? '#0369a1' : '#475569', whiteSpace: 'nowrap' }}>
                        Supplier Inv #:
                      </span>
                      <input
                        id="bulk-supplier-inv-input"
                        className="bulk-pill-input"
                        type="text"
                        placeholder="e.g. INV-2026-105"
                        value={supplierInvoiceNumber}
                        onChange={(e) => setSupplierInvoiceNumber(e.target.value.toUpperCase())}
                        style={{
                          width: '130px',
                          border: 0,
                          borderStyle: 'none',
                          outline: 'none',
                          background: 'transparent',
                          backgroundColor: 'transparent',
                          boxShadow: 'none',
                          WebkitAppearance: 'none',
                          MozAppearance: 'none',
                          appearance: 'none',
                          padding: '0 2px',
                          margin: 0,
                          fontSize: '0.8rem',
                          fontWeight: 700,
                          fontFamily: "'JetBrains Mono', monospace",
                          color: '#0f172a',
                          lineHeight: '1.2',
                        }}
                        title="Enter supplier invoice number to automatically reconcile previously billed temporary products"
                      />
                      {supplierInvoiceNumber.trim() && (
                        <button
                          type="button"
                          onClick={() => setSupplierInvoiceNumber('')}
                          style={{
                            background: 'none',
                            border: 'none',
                            color: '#0284c7',
                            cursor: 'pointer',
                            padding: '0 2px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            fontSize: '0.72rem',
                            lineHeight: 1,
                            opacity: 0.75,
                          }}
                          title="Clear supplier invoice number"
                        >
                          ✕
                        </button>
                      )}
                    </div>

                    {/* ── GST Amount (₹) for Supplier Purchase Invoice ── */}
                    <div
                      id="bulk-gst-amount-container"
                      className="bulk-toolbar-pill"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.45rem',
                        background: gstAmountRupees && parseFloat(gstAmountRupees) > 0 ? '#f0f9ff' : '#f8fafc',
                        padding: '0.3rem 0.65rem',
                        minHeight: '32px',
                        borderRadius: '8px',
                        border: gstAmountRupees && parseFloat(gstAmountRupees) > 0 ? '1.5px solid #0284c7' : '1.5px solid #cbd5e1',
                        boxShadow: gstAmountRupees && parseFloat(gstAmountRupees) > 0 ? '0 1px 2px rgba(2, 132, 199, 0.1)' : 'none',
                        transition: 'all 0.15s ease',
                        boxSizing: 'border-box',
                      }}
                    >
                      <span style={{ fontSize: '0.78rem', fontWeight: 600, color: gstAmountRupees && parseFloat(gstAmountRupees) > 0 ? '#0369a1' : '#475569', whiteSpace: 'nowrap' }}>
                        GST Amount (₹):
                      </span>
                      <input
                        id="bulk-gst-amount-input"
                        className="bulk-pill-input"
                        type="text"
                        inputMode="decimal"
                        placeholder="0.00"
                        value={gstAmountRupees}
                        onChange={(e) => {
                          const val = e.target.value;
                          if (val === '' || /^\d*\.?\d*$/.test(val)) {
                            setGstAmountRupees(val);
                          }
                        }}
                        style={{
                          width: '85px',
                          border: 0,
                          borderStyle: 'none',
                          outline: 'none',
                          background: 'transparent',
                          backgroundColor: 'transparent',
                          boxShadow: 'none',
                          WebkitAppearance: 'none',
                          MozAppearance: 'textfield',
                          appearance: 'none',
                          padding: '0 2px',
                          margin: 0,
                          fontSize: '0.8rem',
                          fontWeight: 700,
                          fontFamily: "'JetBrains Mono', monospace",
                          color: '#0f172a',
                          lineHeight: '1.2',
                        }}
                        title="Enter GST amount mentioned in the supplier invoice"
                      />
                      {gstAmountRupees && parseFloat(gstAmountRupees) > 0 && (
                        <button
                          type="button"
                          onClick={() => setGstAmountRupees('0.00')}
                          style={{
                            background: 'none',
                            border: 'none',
                            color: '#0284c7',
                            cursor: 'pointer',
                            padding: '0 2px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            fontSize: '0.72rem',
                            lineHeight: 1,
                            opacity: 0.75,
                          }}
                          title="Reset GST amount to 0.00"
                        >
                          ✕
                        </button>
                      )}
                    </div>

                    {/* ── Global Reorder Level Control ── */}
                    <div
                      id="bulk-global-reorder-container"
                      className="bulk-toolbar-pill"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.45rem',
                        background: '#f8fafc',
                        padding: '0.3rem 0.65rem',
                        minHeight: '32px',
                        borderRadius: '8px',
                        border: '1.5px solid #cbd5e1',
                        boxSizing: 'border-box',
                      }}
                    >
                      <span style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-main)', whiteSpace: 'nowrap' }}>
                        Global Reorder Level:
                      </span>
                      <input
                        id="bulk-global-reorder-input"
                        type="number"
                        min="0"
                        step="1"
                        value={globalReorderLevel}
                        onChange={(e) => setGlobalReorderLevel(e.target.value)}
                        placeholder="20"
                        style={{
                          width: '56px',
                          padding: '0.2rem 0.35rem',
                          fontSize: '0.8rem',
                          fontWeight: 700,
                          textAlign: 'center',
                          borderRadius: '6px',
                          border: '1px solid #cbd5e1',
                          background: '#ffffff',
                          outline: 'none',
                          color: 'var(--text-main)',
                        }}
                      />
                      <button
                        id="bulk-apply-reorder-selected-btn"
                        type="button"
                        onClick={handleApplySelectedReorder}
                        disabled={selectedRowIds.size === 0}
                        className="btn btn-secondary"
                        style={{
                          fontSize: '0.76rem',
                          padding: '0.25rem 0.65rem',
                          fontWeight: 600,
                          borderRadius: '6px',
                          cursor: selectedRowIds.size === 0 ? 'not-allowed' : 'pointer',
                          whiteSpace: 'nowrap',
                          background: selectedRowIds.size > 0 ? 'var(--primary)' : '#f1f5f9',
                          color: selectedRowIds.size > 0 ? '#ffffff' : '#94a3b8',
                          border: selectedRowIds.size > 0 ? '1px solid var(--primary)' : '1px solid #cbd5e1',
                          transition: 'all 0.15s ease',
                          boxShadow: selectedRowIds.size > 0 ? '0 1px 3px var(--primary-glow, rgba(59, 30, 54, 0.25))' : 'none',
                        }}
                        title={
                          selectedRowIds.size === 0
                            ? 'Select products using checkboxes to apply this reorder level'
                            : `Apply reorder level ${globalReorderLevel} to ${selectedRowIds.size} selected product(s)`
                        }
                      >
                        Apply to Selected
                      </button>
                      <span
                        id="bulk-reorder-selected-count"
                        style={{
                          fontSize: '0.74rem',
                          fontWeight: 700,
                          color: selectedRowIds.size > 0 ? 'var(--primary)' : '#94a3b8',
                          background: selectedRowIds.size > 0 ? 'var(--primary-soft, #eef2ff)' : '#f1f5f9',
                          padding: '2px 7px',
                          borderRadius: '10px',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {selectedRowIds.size} selected
                      </span>
                    </div>

                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', background: '#f8fafc', padding: '0.2rem 0.5rem', borderRadius: '8px', border: '1px solid #cbd5e1' }}>
                      <CalendarIcon size={13} color="#475569" />
                      <span style={{ fontSize: '0.76rem', fontWeight: 600, color: 'var(--text-muted)' }}>Purchase Date:</span>
                      <input
                        type="date"
                        id="bulk-global-purchase-date"
                        defaultValue={new Date().toISOString().split('T')[0]}
                        style={{ fontSize: '0.75rem', padding: '0.15rem 0.35rem', borderRadius: '4px', border: '1px solid #cbd5e1' }}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => {
                          const val = (document.getElementById('bulk-global-purchase-date') as HTMLInputElement)?.value;
                          if (val) {
                            setRawRows((prev) => prev.map((r) => ({ ...r, purchaseDate: val })));
                            showToast({ type: 'success', message: `Applied purchase date ${val} to all rows.` });
                          }
                        }}
                        style={{ fontSize: '0.72rem', padding: '0.2rem 0.5rem', fontWeight: 600 }}
                      >
                        Apply to All
                      </button>
                    </div>

                    <button
                      id="bulk-refresh-cats-btn"
                      type="button"
                      onClick={() => loadCategoriesFromDb(true)}
                      disabled={isRefreshingCats}
                      className="btn btn-secondary"
                      style={{
                        fontSize: '0.78rem',
                        padding: '0.35rem 0.75rem',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.4rem',
                        borderRadius: '8px',
                      }}
                      title="Reload latest categories from the database and re-apply suggestions"
                    >
                      <RefreshCwIcon size={13} color="#475569" spinning={isRefreshingCats} />
                      <span>{isRefreshingCats ? 'Loading...' : 'Refresh Categories'}</span>
                    </button>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', cursor: 'pointer', fontWeight: 600, color: 'var(--text-main)' }}>
                      <input
                        type="checkbox"
                        checked={globalUpdatePrices}
                        onChange={(e) => {
                          setGlobalUpdatePrices(e.target.checked);
                          setRawRows((prev) => prev.map((r) => ({ ...r, updatePrices: e.target.checked })));
                        }}
                        style={{ accentColor: 'var(--primary)', cursor: 'pointer' }}
                      />
                      Update prices on restock
                    </label>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                      <FileSpreadsheetIcon size={13} color="#64748b" />
                      <span>Source: <strong>{importSource}</strong></span>
                    </span>
                  </div>
                </div>

                {/* AMBIGUOUS MATCH NOTIFICATION BANNER */}
                {ambiguousRows.length > 0 && (
                  <div style={{ background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '8px', padding: '0.55rem 0.9rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0, gap: '0.75rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <AlertTriangleIcon size={18} color="#b45309" />
                      <div>
                        <span style={{ fontWeight: 700, color: '#b45309', fontSize: '0.84rem' }}>
                          {ambiguousRows.length} product{ambiguousRows.length !== 1 ? 's have' : ' has'} multiple possible catalog matches
                        </span>
                        <div style={{ fontSize: '0.76rem', color: '#92400e', marginTop: '1px' }}>
                          Please select whether to link to an existing variant or create as a new product in the table below.
                        </div>
                      </div>
                    </div>
                    <button
                      onClick={() => setFilter('ambiguous')}
                      className="btn btn-secondary"
                      style={{ fontSize: '0.75rem', padding: '0.25rem 0.65rem', borderColor: '#f59e0b', color: '#b45309', flexShrink: 0 }}
                    >
                      View Ambiguous Rows ({ambiguousRows.length})
                    </button>
                  </div>
                )}

                {/* ── BARCODE WORKFLOW SELECTOR & BULK CONTROLS ── */}
                <div
                  style={{
                    background: '#f8fafc',
                    border: '1px solid #e2e8f0',
                    borderRadius: '10px',
                    padding: '0.5rem 0.9rem',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '0.75rem',
                    flexWrap: 'wrap',
                    flexShrink: 0,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                    <button
                      id="bulk-generate-barcodes-btn"
                      data-testid="bulk-workflow-generate-btn"
                      type="button"
                      onClick={handleGenerateBarcodes}
                      style={{
                        padding: '0.45rem 1.05rem',
                        borderRadius: '20px',
                        border: 'none',
                        background: 'var(--primary)',
                        color: '#ffffff',
                        fontWeight: 700,
                        fontSize: '0.82rem',
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.45rem',
                        boxShadow: '0 2px 8px rgba(99, 102, 241, 0.35)',
                        transition: 'all 0.15s ease',
                      }}
                    >
                      <BarcodeIcon size={14} color="#ffffff" />
                      <span>Generate Internal Barcodes</span>
                    </button>

                    <button
                      id="bulk-scan-manufacturer-barcodes-btn"
                      data-testid="bulk-workflow-scan-btn"
                      type="button"
                      onClick={() => {
                        setScanModalInitialId(null);
                        setIsScanModalOpen(true);
                      }}
                      style={{
                        padding: '0.45rem 1.05rem',
                        borderRadius: '20px',
                        border: '1.5px solid #0d9488',
                        background: '#f0fdfa',
                        color: '#0f766e',
                        fontWeight: 700,
                        fontSize: '0.82rem',
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.45rem',
                        boxShadow: '0 1px 4px rgba(13, 148, 136, 0.12)',
                        transition: 'all 0.15s ease',
                      }}
                    >
                      <CameraIcon size={14} color="#0f766e" />
                      <span>Scan Manufacturer Barcodes</span>
                    </button>

                    {generatedBarcodesCount > 0 && (
                      <button
                        id="bulk-undo-barcodes-btn"
                        type="button"
                        onClick={handleUndoGeneratedBarcodes}
                        style={{
                          padding: '0.4rem 0.9rem',
                          borderRadius: '20px',
                          border: '1.5px solid #c7d2fe',
                          background: '#ffffff',
                          color: '#4338ca',
                          fontWeight: 700,
                          fontSize: '0.8rem',
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.35rem',
                        }}
                      >
                        <RotateCcwIcon size={13} color="#4338ca" />
                        <span>Undo {generatedBarcodesCount} generated</span>
                      </button>
                    )}

                  </div>
                </div>

                {/* Matched Supplier Replacement Receipts Banner */}
                {supplierInvoiceNumber.trim() && matchedReplacements.length > 0 && (
                  <div
                    style={{
                      background: 'linear-gradient(135deg, #f0fdf4 0%, #dcfce7 100%)',
                      border: '1.5px solid #86efac',
                      borderRadius: '8px',
                      padding: '0.65rem 1rem',
                      marginBottom: '0.75rem',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: '0.75rem',
                      boxShadow: '0 1px 3px rgba(16, 185, 129, 0.1)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                      <div
                        style={{
                          width: '28px',
                          height: '28px',
                          borderRadius: '8px',
                          background: '#16a34a',
                          color: '#ffffff',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontWeight: 800,
                          fontSize: '0.9rem',
                        }}
                      >
                        ✓
                      </div>
                      <div>
                        <div style={{ fontWeight: 800, color: '#14532d', fontSize: '0.86rem' }}>
                          Matched Supplier Replacement Receipts for Invoice: <span style={{ fontFamily: 'monospace', textDecoration: 'underline' }}>{supplierInvoiceNumber.trim()}</span>
                        </div>
                        <div style={{ fontSize: '0.76rem', color: '#166534', marginTop: '2px' }}>
                          Found <strong>{matchedReplacements.length}</strong> replacement record(s). Quantities previously accepted into inventory via replacement receipts will be automatically excluded from stock addition to prevent duplicates.
                        </div>
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <span
                        style={{
                          background: '#ffffff',
                          color: '#15803d',
                          border: '1px solid #bbf7d0',
                          padding: '0.25rem 0.65rem',
                          borderRadius: '20px',
                          fontSize: '0.75rem',
                          fontWeight: 700,
                        }}
                      >
                        Total Pre-received: {matchedReplacements.reduce((s, r) => s + (Number(r.total_saleable_qty_milli || 0) / 1000), 0)} pcs
                      </span>
                    </div>
                  </div>
                )}

                {/* EDITABLE PRODUCT TABLE */}
                <div
                  style={{
                    flex: 1,
                    minHeight: 0,
                    overflow: 'auto',
                    borderRadius: '8px',
                    border: '1px solid var(--border)',
                    background: '#ffffff',
                  }}
                >
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', whiteSpace: 'nowrap' }}>
                    <thead style={{ position: 'sticky', top: 0, zIndex: 5, background: '#f8f7ff' }}>
                      <tr>
                        <th style={{ ...thStyle, width: 36, minWidth: 36, textAlign: 'center', padding: '0.45rem 0.25rem' }}>
                          <input
                            id="bulk-select-all-checkbox"
                            ref={(el) => {
                              if (el) el.indeterminate = someVisibleSelected;
                            }}
                            type="checkbox"
                            checked={allVisibleSelected}
                            onChange={handleToggleSelectAll}
                            style={{ accentColor: 'var(--primary)', cursor: 'pointer', width: '15px', height: '15px', display: 'inline-block', verticalAlign: 'middle' }}
                            title={allVisibleSelected ? 'Deselect all visible rows' : 'Select all visible rows'}
                          />
                        </th>
                        <th style={thStyle}>ROW</th>
                        <th style={thStyle}>STATUS</th>
                        <th style={{ ...thStyle, minWidth: 200 }}>PRODUCT / ITEM NAME *</th>
                        {showHsnColumn && <th style={{ ...thStyle, width: 95, minWidth: 85 }}>HSN CODE</th>}
                        <th style={{ ...thStyle, width: 85, minWidth: 75 }}>SIZE</th>
                        <th style={{ ...thStyle, width: 105, minWidth: 95 }}>SKU / CODE</th>
                        <th style={{ ...thStyle, width: 145, minWidth: 140 }}>BARCODE / EAN</th>
                        <th style={{ ...thStyle, minWidth: 140 }}>CATEGORY *</th>
                        <th style={{ ...thStyle, minWidth: 110 }}>UOM</th>
                        <th style={{ ...thStyle, minWidth: 95 }}>COST PRICE ₹</th>
                        <th style={{ ...thStyle, minWidth: 95 }}>SELLING ₹ *</th>
                        <th style={{ ...thStyle, minWidth: 80 }}>OFFER %</th>
                        <th style={{ ...thStyle, minWidth: 80 }}>INCOMING</th>
                        <th style={{ ...thStyle, minWidth: 80 }}>CURRENT</th>
                        <th style={{ ...thStyle, minWidth: 80 }}>FINAL STOCK</th>
                        <th style={{ ...thStyle, minWidth: 85 }}>REORDER</th>
                        <th style={{ ...thStyle, width: 35 }}></th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleRows.length === 0 ? (
                        <tr>
                          <td colSpan={showHsnColumn ? 18 : 17} style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-muted)' }}>
                            No rows match the selected &quot;{filter}&quot; filter.
                          </td>
                        </tr>
                      ) : (
                        visibleRows.map((row, idx) => {
                          const recon = getRowReplacementReconciliation(row);
                          const incomingStock = parseImportNumeric(row.openingStock) || 0;
                          const isRowRestock = row.status === 'RESTOCK';

                          let matchedVariantStock = 0;
                          if (isRowRestock) {
                            const parent = existingParentByName.get(row.name.trim().toLowerCase()) || (row.matchedItem ? (branchScopedItems || []).find((it) => it.id === row.matchedItem!.id) || (existingItems || []).find((it) => it.id === row.matchedItem!.id) || row.matchedItem : null);
                            const foundVar = findMatchingVariant(parent, row.size, row.colour);
                            const stMilli = foundVar?.stockMilli ?? (foundVar as any)?.stock_milli ?? (parent as any)?.currentStockMilli ?? (parent as any)?.current_stock_milli ?? row.matchedItem?.currentStockMilli ?? 0;
                            matchedVariantStock = Math.round((stMilli / 1000) * 100) / 100;
                          }

                          const existingStock = isRowRestock ? matchedVariantStock : (row.matchedItem ? row.matchedItem.currentStockMilli / 1000 : 0);
                          const netIncomingStock = recon ? recon.remainingImportQty : incomingStock;
                          const finalStock = existingStock + netIncomingStock;

                          const hasNameErr = row.errors.some((e) => e.field === 'name' && !e.isDuplicate);
                          const isNameDup = row.errors.some((e) => e.field === 'name' && e.isDuplicate);
                          const hasPriceErr = row.errors.some((e) => e.field === 'sellingPrice');
                          const isSkuDup = row.errors.some((e) => e.field === 'sku' && e.isDuplicate);
                          const hasSkuErr = row.errors.some((e) => e.field === 'sku');
                          const hasBarcodeErr = row.errors.some((e) => e.field === 'barcode');
                          const isBarcodeDup = row.errors.some((e) => e.field === 'barcode' && e.isDuplicate);
                          const hasCatErr = row.errors.some((e) => e.field === 'category');

                          const barcodeTrim = (row.barcode || '').trim();
                          const hasBarcode = Boolean(barcodeTrim);
                          const isIbc = hasBarcode && (
                            row.barcodeType === 'INTERNAL' ||
                            (row.isBarcodeAutoGenerated && row.barcodeType !== 'MANUFACTURER')
                          );
                          const isMbc = hasBarcode && !isIbc;

                          return (
                            <React.Fragment key={row._id}>
                              <tr
                                style={{
                                  borderBottom: row.errors.length > 0 || row.matchedItem || (row.candidates && row.candidates.length > 1) ? 'none' : '1px solid var(--border)',
                                  background: selectedRowIds.has(row._id) ? '#f8f9ff' : '#ffffff',
                                }}
                              >
                                {/* SELECT CHECKBOX */}
                                <td style={{ padding: '0.45rem 0.25rem', textAlign: 'center' }}>
                                  <input
                                    id={`bulk-row-select-${row._id}`}
                                    type="checkbox"
                                    checked={selectedRowIds.has(row._id)}
                                    onChange={(e) => {
                                      const checked = e.target.checked;
                                      setSelectedRowIds((prev) => {
                                        const next = new Set(prev);
                                        if (checked) next.add(row._id);
                                        else next.delete(row._id);
                                        return next;
                                      });
                                    }}
                                    style={{ accentColor: 'var(--primary)', cursor: 'pointer', width: '15px', height: '15px', display: 'inline-block', verticalAlign: 'middle' }}
                                    title={`Select row ${idx + 1}`}
                                  />
                                </td>

                                {/* ROW # */}
                                <td style={{ padding: '0.45rem 0.6rem', color: 'var(--text-muted)', fontWeight: 600 }}>
                                  {idx + 1}
                                </td>

                                {/* STATUS BADGE */}
                                <td style={{ padding: '0.45rem 0.5rem' }}>
                                  {row.status === 'NEW_PRODUCT' && (
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '0.2rem 0.55rem', borderRadius: '12px', background: '#eef2ff', border: '1px solid #c7d2fe', color: '#4338ca', fontWeight: 700, fontSize: '0.72rem' }}>
                                      <SparklesIcon size={11} color="#4338ca" />
                                      <span>New Product</span>
                                    </span>
                                  )}
                                  {row.status === 'NEW_VARIANT' && (
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '0.2rem 0.55rem', borderRadius: '12px', background: '#e0f2fe', border: '1px solid #bae6fd', color: '#0369a1', fontWeight: 700, fontSize: '0.72rem' }}>
                                      <SparklesIcon size={11} color="#0369a1" />
                                      <span>New Variant</span>
                                    </span>
                                  )}
                                  {row.status === 'RESTOCK' && (
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '0.2rem 0.55rem', borderRadius: '12px', background: '#dcfce7', border: '1px solid #bbf7d0', color: '#15803d', fontWeight: 700, fontSize: '0.72rem' }}>
                                      <RefreshCwIcon size={11} color="#15803d" />
                                      <span>Restock</span>
                                    </span>
                                  )}
                                  {row.status === 'AMBIGUOUS' && (
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '0.2rem 0.55rem', borderRadius: '12px', background: '#fef3c7', border: '1px solid #fde68a', color: '#b45309', fontWeight: 700, fontSize: '0.72rem' }}>
                                      <AlertTriangleIcon size={11} color="#b45309" />
                                      <span>Needs Review</span>
                                    </span>
                                  )}
                                  {row.status === 'DUPLICATE' && (
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '0.2rem 0.55rem', borderRadius: '12px', background: '#ffedd5', border: '1px solid #fed7aa', color: '#c2410c', fontWeight: 700, fontSize: '0.72rem' }}>
                                      <CopyIcon size={11} color="#c2410c" />
                                      <span>Duplicate Variant</span>
                                    </span>
                                  )}
                                  {row.status === 'ERROR' && (
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '0.2rem 0.55rem', borderRadius: '12px', background: '#fee2e2', border: '1px solid #fecaca', color: '#b91c1c', fontWeight: 700, fontSize: '0.72rem' }}>
                                      <AlertCircleIcon size={11} color="#b91c1c" />
                                      <span>Error</span>
                                    </span>
                                  )}
                                  {recon && recon.reconciledQty > 0 && (
                                    <span
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '4px',
                                        padding: '0.2rem 0.55rem',
                                        marginTop: '3px',
                                        borderRadius: '12px',
                                        background: '#ecfdf5',
                                        border: '1px solid #a7f3d0',
                                        color: '#047857',
                                        fontWeight: 700,
                                        fontSize: '0.72rem',
                                      }}
                                      title={`Already Received via Replacement: ${recon.reconciledQty} ${row.unit}`}
                                    >
                                      <CheckCircleIcon size={11} color="#047857" />
                                      <span>Already Received ({recon.reconciledQty})</span>
                                    </span>
                                  )}
                                </td>

                                {/* PRODUCT NAME */}
                                <td style={{ padding: '0.45rem 0.35rem' }}>
                                  <input
                                    id={`bulk-row-name-${row._id}`}
                                    type="text"
                                    value={row.name}
                                    placeholder="Product name"
                                    onChange={(e) => updateRowField(row._id, 'name', e.target.value)}
                                    style={{
                                      ...cellInputStyle,
                                      borderColor: hasNameErr ? '#ef4444' : (isNameDup ? '#f97316' : undefined),
                                      background: hasNameErr ? '#fff1f2' : (isNameDup ? '#fff7ed' : '#ffffff'),
                                    }}
                                  />
                                </td>

                                {/* HSN CODE (hidden when no rows have HSN) */}
                                {showHsnColumn && (
                                  <td style={{ padding: '0.45rem 0.35rem' }}>
                                    <input
                                      type="text"
                                      value={row.hsn || ''}
                                      placeholder="HSN"
                                      onChange={(e) => updateRowField(row._id, 'hsn', e.target.value)}
                                      style={{
                                        ...cellInputStyle,
                                        width: '85px',
                                        padding: '0.3rem 0.4rem',
                                        textAlign: 'center',
                                      }}
                                    />
                                  </td>
                                )}

                                {/* SIZE */}
                                <td style={{ padding: '0.45rem 0.35rem' }}>
                                  <input
                                    type="text"
                                    value={row.size || ''}
                                    placeholder="Size"
                                    onChange={(e) => updateRowField(row._id, 'size', e.target.value)}
                                    style={{
                                      ...cellInputStyle,
                                      width: '75px',
                                      padding: '0.3rem 0.4rem',
                                      fontSize: '0.78rem',
                                      fontWeight: 600,
                                    }}
                                  />
                                </td>

                                {/* GENERATED / EDITABLE COMPACT SKU */}
                                <td style={{ padding: '0.45rem 0.35rem' }}>
                                  <input
                                    type="text"
                                    value={row.sku}
                                    placeholder="Auto SKU"
                                    onChange={(e) => updateRowField(row._id, 'sku', e.target.value.toUpperCase().replace(/\s+/g, '-'))}
                                    style={{
                                      ...cellInputStyle,
                                      width: '100px',
                                      padding: '0.3rem 0.4rem',
                                      fontSize: '0.74rem',
                                      fontWeight: 700,
                                      fontFamily: 'monospace',
                                      letterSpacing: '0.03em',
                                      textTransform: 'uppercase',
                                      borderColor: isSkuDup ? '#f59e0b' : (hasSkuErr ? '#ef4444' : undefined),
                                      background: isSkuDup ? '#fffbeb' : (hasSkuErr ? '#fff1f2' : '#ffffff'),
                                    }}
                                    title={row.matchedItem ? 'Preserving existing product SKU' : 'Auto-generated compact SKU (editable)'}
                                  />
                                </td>

                                {/* BARCODE / EAN */}
                                <td style={{ padding: '0.45rem 0.35rem', minWidth: 145, maxWidth: 175 }}>
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                                      {(() => {
                                        if (!hasBarcode) {
                                          return (
                                            <span
                                              style={{
                                                fontSize: '0.65rem',
                                                fontWeight: 700,
                                                padding: '1px 5px',
                                                borderRadius: '4px',
                                                background: '#fef3c7',
                                                color: '#92400e',
                                                border: '1px solid #fde68a',
                                                display: 'inline-flex',
                                                alignItems: 'center',
                                                gap: '3px',
                                              }}
                                              title="Pending: Will be auto-generated or scanned"
                                            >
                                              <BarcodeIcon size={10} color="#b45309" />
                                              <span>Pending EAN</span>
                                            </span>
                                          );
                                        }
                                        if (isMbc) {
                                          return (
                                            <span
                                              style={{
                                                fontSize: '0.65rem',
                                                fontWeight: 800,
                                                padding: '1px 5px',
                                                borderRadius: '4px',
                                                background: '#ccfbf1',
                                                color: '#0f766e',
                                                border: '1px solid #99f6e4',
                                                display: 'inline-flex',
                                                alignItems: 'center',
                                                gap: '3px',
                                              }}
                                              title="Manufacturer Barcode (MBC)"
                                            >
                                              <CameraIcon size={10} color="#0f766e" />
                                              <span>MBC</span>
                                            </span>
                                          );
                                        }
                                        return (
                                          <span
                                            style={{
                                              fontSize: '0.65rem',
                                              fontWeight: 800,
                                              padding: '1px 5px',
                                              borderRadius: '4px',
                                              background: '#f3e8ff',
                                              color: '#7e22ce',
                                              border: '1px solid #e9d5ff',
                                              display: 'inline-flex',
                                              alignItems: 'center',
                                              gap: '3px',
                                            }}
                                            title="Internal Barcode (IBC)"
                                          >
                                            <BarcodeIcon size={10} color="#7e22ce" />
                                            <span>IBC</span>
                                          </span>
                                        );
                                      })()}

                                      {row.scannedInSession && (
                                        <span
                                          id={`bulk-row-scanned-badge-${row._id}`}
                                          style={{
                                            fontSize: '0.65rem',
                                            fontWeight: 800,
                                            padding: '1px 5px',
                                            borderRadius: '4px',
                                            background: '#dcfce7',
                                            color: '#15803d',
                                            border: '1px solid #86efac',
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            gap: '2px',
                                          }}
                                          title="Manufacturer barcode scanned in this session"
                                        >
                                          <CheckIcon size={10} color="#15803d" />
                                          <span>Scanned</span>
                                        </span>
                                      )}


                                    </div>

                                    <input
                                      type="text"
                                      value={row.barcode || ''}
                                      placeholder="Enter or scan barcode"
                                      onChange={(e) => updateRowField(row._id, 'barcode', e.target.value)}
                                      style={{
                                        ...cellInputStyle,
                                        width: '100%',
                                        padding: '0.22rem 0.4rem',
                                        fontSize: '0.74rem',
                                        fontFamily: 'monospace',
                                        fontWeight: 600,
                                        borderColor: isBarcodeDup ? '#f59e0b' : (hasBarcodeErr ? '#ef4444' : (isIbc ? '#c7d2fe' : undefined)),
                                        background: isBarcodeDup ? '#fffbeb' : (hasBarcodeErr ? '#fff1f2' : (isIbc ? '#f5f3ff' : '#ffffff')),
                                      }}
                                      title={
                                        hasBarcode
                                          ? (isIbc ? 'Internal Barcode (IBC)' : 'Manufacturer Barcode (MBC)')
                                          : 'No barcode assigned yet'
                                      }
                                    />
                                    {hasBarcode && (
                                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginTop: '1px' }}>
                                        <div
                                          dangerouslySetInnerHTML={{ __html: renderBarcodeSvg(row.barcode) }}
                                          style={{ flexShrink: 0, overflow: 'hidden', height: '26px' }}
                                          title={`Scannable barcode: ${row.barcode}`}
                                        />
                                        {isIbc && (
                                          <button
                                            type="button"
                                            onClick={() => handleRegenerateSingleBarcode(row._id)}
                                            title="Regenerate internal barcode (IBC)"
                                            aria-label="Regenerate internal barcode"
                                            style={{
                                              background: '#eef2ff',
                                              border: '1px solid #c7d2fe',
                                              borderRadius: '4px',
                                              cursor: 'pointer',
                                              padding: '2px 5px',
                                              display: 'inline-flex',
                                              alignItems: 'center',
                                              justifyContent: 'center',
                                              transition: 'all 0.15s ease',
                                            }}
                                          >
                                            <RefreshCwIcon size={12} color="var(--primary)" />
                                          </button>
                                        )}
                                      </div>
                                    )}
                                    {row.barcodeError && (
                                      <div style={{ fontSize: '0.68rem', color: '#dc2626', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '3px' }}>
                                        <AlertCircleIcon size={11} color="#dc2626" />
                                        <span>{row.barcodeError}</span>
                                        <button
                                          type="button"
                                          onClick={() => handleRegenerateSingleBarcode(row._id)}
                                          style={{ textDecoration: 'underline', border: 'none', background: 'none', color: '#dc2626', cursor: 'pointer', padding: 0, fontWeight: 700 }}
                                        >
                                          Retry
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                </td>

                                {/* SUGGESTED / EDITABLE CATEGORY */}
                                <td style={{ padding: '0.45rem 0.35rem' }}>
                                  <select
                                    id={`bulk-row-category-${row._id}`}
                                    value={
                                      row.categoryId ||
                                      activeCategories.find((c) => c.name.toLowerCase() === (row.category || '').trim().toLowerCase())?.id ||
                                      ''
                                    }
                                    onChange={(e) => updateRowCategory(row._id, e.target.value)}
                                    style={{
                                      ...cellInputStyle,
                                      borderColor: hasCatErr ? '#f59e0b' : undefined,
                                      background: hasCatErr ? '#fffbeb' : '#ffffff',
                                      color: !row.categoryId && !row.category ? '#b45309' : undefined,
                                      fontWeight: row.categoryId || row.category ? 600 : 400,
                                    }}
                                  >
                                    <option value="">— Needs Category —</option>
                                    {activeCategories.map((c) => (
                                      <option key={c.id} value={c.id}>{categoryOptionLabel(c)}</option>
                                    ))}
                                  </select>
                                </td>

                                {/* UOM */}
                                <td style={{ padding: '0.45rem 0.35rem' }}>
                                  <select
                                    value={row.unit}
                                    onChange={(e) => updateRowField(row._id, 'unit', e.target.value)}
                                    style={cellInputStyle}
                                  >
                                    {UOM_OPTIONS.map((u) => (
                                      <option key={u.code} value={u.code}>{u.label}</option>
                                    ))}
                                  </select>
                                </td>

                                {/* COST PRICE */}
                                <td style={{ padding: '0.45rem 0.35rem' }}>
                                  <input
                                    type="text"
                                    value={row.costPrice}
                                    placeholder="0"
                                    onChange={(e) => updateRowField(row._id, 'costPrice', e.target.value)}
                                    style={cellInputStyle}
                                  />
                                </td>

                                {/* SELLING PRICE */}
                                <td style={{ padding: '0.45rem 0.35rem' }}>
                                  <input
                                    type="text"
                                    value={row.sellingPrice}
                                    placeholder={hasPriceErr ? 'Required' : 'Price'}
                                    onChange={(e) => updateRowField(row._id, 'sellingPrice', e.target.value)}
                                    style={{
                                      ...cellInputStyle,
                                      borderColor: hasPriceErr ? '#ef4444' : undefined,
                                      background: hasPriceErr ? '#fff1f2' : '#ffffff',
                                    }}
                                  />
                                </td>

                                {/* OFFER % */}
                                <td style={{ padding: '0.45rem 0.35rem', minWidth: 80 }}>
                                  <select
                                    value={row.offerPercentage ? (row.offerPercentage.endsWith('%') ? row.offerPercentage : `${row.offerPercentage}%`) : '0%'}
                                    onChange={(e) => updateRowField(row._id, 'offerPercentage', e.target.value)}
                                    style={{
                                      ...cellInputStyle,
                                      cursor: 'pointer',
                                      padding: '0.22rem 0.35rem',
                                      fontSize: '0.75rem',
                                      fontWeight: 500,
                                    }}
                                  >
                                    {['0%', '5%', '10%', '15%', '20%', '25%', '30%', '35%', '40%', '50%'].map((opt) => (
                                      <option key={opt} value={opt}>{opt}</option>
                                    ))}
                                    {row.offerPercentage && !['0%', '5%', '10%', '15%', '20%', '25%', '30%', '35%', '40%', '50%'].includes(row.offerPercentage.endsWith('%') ? row.offerPercentage : `${row.offerPercentage}%`) && (
                                      <option value={row.offerPercentage}>{row.offerPercentage}</option>
                                    )}
                                  </select>
                                </td>

                                {/* INCOMING STOCK */}
                                <td style={{ padding: '0.45rem 0.35rem' }}>
                                  <input
                                    type="text"
                                    value={row.openingStock}
                                    placeholder="0"
                                    onChange={(e) => updateRowField(row._id, 'openingStock', e.target.value)}
                                    style={{
                                      ...cellInputStyle,
                                      fontWeight: 600,
                                      borderColor: recon && recon.reconciledQty > 0 ? '#10b981' : undefined,
                                      background: recon && recon.reconciledQty > 0 ? '#f0fdf4' : undefined,
                                    }}
                                  />
                                  {recon && recon.reconciledQty > 0 && (
                                    <div style={{ fontSize: '0.68rem', color: '#16a34a', fontWeight: 700, marginTop: '2px', whiteSpace: 'nowrap' }}>
                                      Net Add: {recon.remainingImportQty} {row.unit}
                                    </div>
                                  )}
                                </td>

                                {/* CURRENT STOCK */}
                                <td style={{ padding: '0.45rem 0.5rem', color: 'var(--text-muted)', fontSize: '0.8rem' }}>
                                  {isRowRestock ? `${existingStock} ${row.unit}` : '0 (New)'}
                                </td>

                                {/* FINAL STOCK */}
                                <td style={{ padding: '0.45rem 0.5rem', fontWeight: 700, color: '#16a34a', fontSize: '0.82rem' }}>
                                  {finalStock} {row.unit}
                                </td>

                                {/* REORDER LEVEL */}
                                <td style={{ padding: '0.45rem 0.35rem' }}>
                                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                    <input
                                      type="number"
                                      min="0"
                                      step="1"
                                      value={row.reorderLevel}
                                      placeholder="20"
                                      onChange={(e) => updateRowField(row._id, 'reorderLevel', e.target.value)}
                                      style={{
                                        ...cellInputStyle,
                                        width: '52px',
                                        fontWeight: 600,
                                        textAlign: 'center',
                                        borderColor: row.errors.some((err) => err.field === 'reorderLevel') ? '#ef4444' : undefined,
                                        background: row.errors.some((err) => err.field === 'reorderLevel') ? '#fff1f2' : '#ffffff',
                                      }}
                                    />
                                    <span style={{ fontSize: '0.74rem', color: '#64748b', fontWeight: 600 }}>
                                      {row.unit}
                                    </span>
                                  </div>
                                </td>

                                {/* ACTIONS */}
                                <td style={{ padding: '0.45rem 0.35rem', textAlign: 'center' }}>
                                  <button
                                    onClick={() => removeRow(row._id)}
                                    style={{
                                      background: 'none',
                                      border: 'none',
                                      color: '#94a3b8',
                                      cursor: 'pointer',
                                      padding: '4px',
                                      borderRadius: '4px',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      justifyContent: 'center',
                                      transition: 'color 0.15s ease',
                                    }}
                                    onMouseEnter={(e) => (e.currentTarget.style.color = '#ef4444')}
                                    onMouseLeave={(e) => (e.currentTarget.style.color = '#94a3b8')}
                                    title="Remove row"
                                  >
                                    <Trash2Icon size={14} />
                                  </button>
                                </td>
                              </tr>

                              {/* INLINE NOTICE / ERROR / AMBIGUITY ROW */}
                              {(row.errors.length > 0 || row.matchedItem || (row.candidates && row.candidates.length > 1) || row.resolution || Boolean(recon)) && (
                                <tr style={{ borderBottom: '1px solid var(--border)', background: '#ffffff' }}>
                                  <td colSpan={showHsnColumn ? 20 : 19} style={{ padding: '0.2rem 0.6rem 0.55rem 2.8rem', fontSize: '0.78rem' }}>
                                    {/* Unified Matching & Restocking Decision Card for single-match products */}
                                    {row.matchedItem && (!row.candidates || row.candidates.length <= 1) && (() => {
                                      const isRestockChosen = row.resolution === 'LINK' || (row.status === 'RESTOCK' && row.resolution !== 'NEW');
                                      const isNewChosen = !isRestockChosen;

                                      return (
                                        <div
                                          style={{
                                            background: '#f8fafc',
                                            border: '1px solid #e2e8f0',
                                            borderRadius: '6px',
                                            padding: '0.35rem 0.65rem',
                                            margin: '0.2rem 0',
                                            display: 'flex',
                                            alignItems: 'center',
                                            justifyContent: 'space-between',
                                            flexWrap: 'wrap',
                                            gap: '0.5rem',
                                          }}
                                        >
                                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                                            <CheckCircleIcon size={14} color="#16a34a" />
                                            <strong style={{ fontSize: '0.8rem', color: '#1e293b' }}>
                                              Matched Existing Catalog Product
                                            </strong>
                                          </div>

                                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                            <button
                                              type="button"
                                              onClick={() => chooseCreateNewProduct(row._id)}
                                              style={{
                                                background: isNewChosen ? 'var(--primary)' : '#ffffff',
                                                color: isNewChosen ? '#ffffff' : 'var(--primary)',
                                                border: isNewChosen ? '1.5px solid var(--primary)' : '1.5px solid var(--border)',
                                                padding: '0.3rem 0.75rem',
                                                borderRadius: '6px',
                                                fontSize: '0.76rem',
                                                fontWeight: 700,
                                                cursor: 'pointer',
                                                display: 'inline-flex',
                                                alignItems: 'center',
                                                gap: '5px',
                                                boxShadow: isNewChosen ? '0 1px 3px rgba(79, 70, 229, 0.25)' : 'none',
                                                transition: 'all 0.15s ease',
                                              }}
                                            >
                                              {isNewChosen ? <CheckIcon size={12} color="#ffffff" /> : <PlusIcon size={13} color="#4338ca" />}
                                              <span>Create New Product</span>
                                            </button>

                                            <button
                                              type="button"
                                              onClick={() => chooseRestockProduct(row._id)}
                                              style={{
                                                background: isRestockChosen ? '#059669' : '#ffffff',
                                                color: isRestockChosen ? '#ffffff' : '#047857',
                                                border: isRestockChosen ? '1.5px solid #047857' : '1.5px solid #a7f3d0',
                                                padding: '0.3rem 0.75rem',
                                                borderRadius: '6px',
                                                fontSize: '0.76rem',
                                                fontWeight: 700,
                                                cursor: 'pointer',
                                                display: 'inline-flex',
                                                alignItems: 'center',
                                                gap: '5px',
                                                boxShadow: isRestockChosen ? '0 1px 3px rgba(5, 150, 105, 0.25)' : 'none',
                                                transition: 'all 0.15s ease',
                                              }}
                                            >
                                              {isRestockChosen ? <CheckIcon size={12} color="#ffffff" /> : <RefreshCwIcon size={12} color="#047857" />}
                                              <span>Restock Existing Product</span>
                                            </button>
                                          </div>
                                        </div>
                                      );
                                    })()}

                                    {/* Ambiguous match choices / Candidate Comparison Table */}
                                    {row.candidates && row.candidates.length > 1 && !row.resolution && (
                                      <div
                                        style={{
                                          background: '#fffdf5',
                                          border: '1.5px solid #fde68a',
                                          borderRadius: '8px',
                                          padding: '0.75rem 1rem',
                                          margin: '0.35rem 0',
                                          boxShadow: '0 2px 6px rgba(217, 119, 6, 0.08)',
                                        }}
                                      >
                                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem', flexWrap: 'wrap', gap: '0.5rem' }}>
                                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                            <AlertTriangleIcon size={18} color="#b45309" />
                                            <div>
                                              <strong style={{ color: '#b45309', fontSize: '0.85rem' }}>
                                                Ambiguous Catalog Matches Found for &quot;{row.name}&quot;
                                              </strong>
                                              <div style={{ fontSize: '0.75rem', color: '#92400e' }}>
                                                Multiple possible database items matched this row. Review candidate details below and decide whether to restock an existing item or create a brand-new product.
                                              </div>
                                            </div>
                                          </div>
                                          <button
                                            type="button"
                                            onClick={() => createAsNewProduct(row._id)}
                                            style={{
                                              background: '#ffffff',
                                              border: '1.5px solid var(--primary)',
                                              borderRadius: '6px',
                                              color: 'var(--primary)',
                                              padding: '0.35rem 0.85rem',
                                              fontSize: '0.78rem',
                                              fontWeight: 700,
                                              cursor: 'pointer',
                                              boxShadow: '0 1px 3px var(--primary-glow, rgba(59, 30, 54, 0.15))',
                                              display: 'inline-flex',
                                              alignItems: 'center',
                                              gap: '0.35rem',
                                            }}
                                          >
                                            <SparklesIcon size={13} color="#4338ca" />
                                            <span>Create as New Product (New SKU &amp; Barcode)</span>
                                          </button>
                                        </div>

                                        {/* Candidate Table */}
                                        <div style={{ overflowX: 'auto', borderRadius: '6px', border: '1px solid #fef3c7', background: '#ffffff' }}>
                                          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.75rem', textAlign: 'left' }}>
                                            <thead>
                                              <tr style={{ background: '#fef3c7', color: '#92400e', borderBottom: '1px solid #fde68a' }}>
                                                <th style={{ padding: '0.4rem 0.6rem' }}>CANDIDATE PRODUCT</th>
                                                <th style={{ padding: '0.4rem 0.6rem' }}>SKU</th>
                                                <th style={{ padding: '0.4rem 0.6rem' }}>BARCODE / EAN</th>
                                                <th style={{ padding: '0.4rem 0.6rem' }}>CATEGORY</th>
                                                <th style={{ padding: '0.4rem 0.6rem' }}>UOM</th>
                                                <th style={{ padding: '0.4rem 0.6rem' }}>PACK SIZE</th>
                                                <th style={{ padding: '0.4rem 0.6rem' }}>CURRENT STOCK</th>
                                                <th style={{ padding: '0.4rem 0.6rem' }}>WHY IT MATCHED</th>
                                                <th style={{ padding: '0.4rem 0.6rem', textAlign: 'right' }}>ACTION</th>
                                              </tr>
                                            </thead>
                                            <tbody>
                                              {row.candidates.map((cand) => (
                                                <tr key={cand.id} style={{ borderBottom: '1px solid #fef3c7' }}>
                                                  <td style={{ padding: '0.4rem 0.6rem', fontWeight: 600, color: '#1e293b' }}>
                                                    {cand.name}
                                                  </td>
                                                  <td style={{ padding: '0.4rem 0.6rem', fontFamily: 'monospace', color: '#475569' }}>
                                                    {cand.sku || '—'}
                                                  </td>
                                                  <td style={{ padding: '0.4rem 0.6rem', fontFamily: 'monospace', color: '#475569' }}>
                                                    {cand.barcode || '—'}
                                                  </td>
                                                  <td style={{ padding: '0.4rem 0.6rem', color: '#475569' }}>
                                                    {cand.category || '—'}
                                                  </td>
                                                  <td style={{ padding: '0.4rem 0.6rem', color: '#475569' }}>
                                                    {cand.unit || '—'}
                                                  </td>
                                                  <td style={{ padding: '0.4rem 0.6rem', color: '#475569' }}>
                                                    {cand.packSize || extractPackSize(cand.name)?.raw || '—'}
                                                  </td>
                                                  <td style={{ padding: '0.4rem 0.6rem', fontWeight: 600, color: '#1e293b' }}>
                                                    {cand.currentStockMilli / 1000} {cand.unit}
                                                  </td>
                                                  <td style={{ padding: '0.4rem 0.6rem', color: '#b45309', fontStyle: 'italic' }}>
                                                    {cand.matchReason || 'Close catalog name/variant match'}
                                                  </td>
                                                  <td style={{ padding: '0.4rem 0.6rem', textAlign: 'right' }}>
                                                    <button
                                                      type="button"
                                                      onClick={() => linkToCandidate(row._id, cand)}
                                                      style={{
                                                        background: '#16a34a',
                                                        color: '#ffffff',
                                                        border: 'none',
                                                        borderRadius: '5px',
                                                        padding: '0.25rem 0.65rem',
                                                        fontSize: '0.73rem',
                                                        fontWeight: 600,
                                                        cursor: 'pointer',
                                                        display: 'inline-flex',
                                                        alignItems: 'center',
                                                        gap: '0.35rem',
                                                      }}
                                                    >
                                                      <LinkIcon size={12} color="#ffffff" />
                                                      <span>Link to this Product</span>
                                                    </button>
                                                  </td>
                                                </tr>
                                              ))}
                                            </tbody>
                                          </table>
                                        </div>
                                      </div>
                                    )}

                                    {/* Resolution indicator if resolved from multiple ambiguous candidates */}
                                    {row.resolution && row.candidates && row.candidates.length > 1 && (
                                      <div
                                        style={{
                                          background: row.resolution === 'LINK' ? '#f0fdf4' : '#f8f7ff',
                                          border: row.resolution === 'LINK' ? '1px solid #bbf7d0' : '1px solid #e0e7ff',
                                          borderRadius: '6px',
                                          padding: '0.45rem 0.75rem',
                                          margin: '0.25rem 0',
                                          display: 'flex',
                                          justifyContent: 'space-between',
                                          alignItems: 'center',
                                          fontSize: '0.78rem',
                                        }}
                                      >
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                          {row.resolution === 'LINK' && row.matchedItem ? (
                                            <>
                                              <CheckCircleIcon size={14} color="#166534" />
                                              <span style={{ color: '#166534', fontWeight: 600 }}>
                                                Matched Existing Catalog Product
                                              </span>
                                            </>
                                          ) : (
                                            <>
                                              <SparklesIcon size={14} color="#4338ca" />
                                              <span style={{ color: '#4338ca', fontWeight: 600 }}>
                                                Create New Product
                                              </span>
                                            </>
                                          )}
                                        </div>
                                        <button
                                          type="button"
                                          onClick={() => resetAmbiguityResolution(row._id)}
                                          style={{
                                            background: 'none',
                                            border: '1px solid #cbd5e1',
                                            borderRadius: '4px',
                                            padding: '2px 8px',
                                            fontSize: '0.72rem',
                                            cursor: 'pointer',
                                            color: '#475569',
                                          }}
                                        >
                                          Change / Re-choose
                                        </button>
                                      </div>
                                    )}

                                    {/* Supplier Replacement Reconciliation Notice Card */}
                                    {recon && (
                                      <div
                                        style={{
                                          margin: '4px 0',
                                          padding: '0.45rem 0.75rem',
                                          borderRadius: '6px',
                                          background: recon.isDiscrepant ? '#fffbeb' : '#f0fdf4',
                                          border: recon.isDiscrepant ? '1px solid #fde68a' : '1px solid #bbf7d0',
                                          borderLeft: recon.isDiscrepant ? '3px solid #f59e0b' : '3px solid #16a34a',
                                          display: 'flex',
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          flexWrap: 'wrap',
                                          gap: '0.6rem',
                                        }}
                                      >
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                                          <CheckCircleIcon size={16} color={recon.isDiscrepant ? '#d97706' : '#16a34a'} />
                                          <div>
                                            <div style={{ fontWeight: 700, color: recon.isDiscrepant ? '#92400e' : '#166534', fontSize: '0.8rem' }}>
                                              {recon.isDiscrepant
                                                ? `⚠️ Replacement Discrepancy: Received ${recon.alreadyReceivedQty} ${row.unit}, but Invoice lists ${recon.excelQty} ${row.unit}`
                                                : recon.isFullyReconciled
                                                ? `✓ Already Received via Supplier Replacement (${recon.replacementNumber})`
                                                : `✓ Partial Supplier Replacement Match (${recon.replacementNumber})`}
                                            </div>
                                            <div style={{ fontSize: '0.73rem', color: recon.isDiscrepant ? '#b45309' : '#15803d', marginTop: '2px' }}>
                                              Original Claim: <strong>{recon.claimedQty} {row.unit}</strong> | Extra Delivered: <strong>{recon.extraQty} {row.unit}</strong> | Total Pre-received: <strong>{recon.alreadyReceivedQty} {row.unit}</strong>
                                            </div>
                                          </div>
                                        </div>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', fontSize: '0.76rem' }}>
                                          <span style={{ color: '#475569' }}>
                                            Invoice Excel Qty: <strong style={{ color: '#0f172a' }}>{recon.excelQty}</strong>
                                          </span>
                                          <span style={{ color: '#16a34a', fontWeight: 600 }}>
                                            Pre-received: <strong>-{recon.reconciledQty}</strong>
                                          </span>
                                          <span
                                            style={{
                                              padding: '0.2rem 0.55rem',
                                              borderRadius: '4px',
                                              background: recon.remainingImportQty > 0 ? '#dbeafe' : '#f1f5f9',
                                              color: recon.remainingImportQty > 0 ? '#1e40af' : '#475569',
                                              fontWeight: 700,
                                              border: '1px solid ' + (recon.remainingImportQty > 0 ? '#bfdbfe' : '#e2e8f0'),
                                            }}
                                          >
                                            {recon.remainingImportQty === 0
                                              ? 'Stock Excluded (Already in Inventory)'
                                              : `Net Stock Addition: ${recon.remainingImportQty} ${row.unit}`}
                                          </span>
                                        </div>
                                      </div>
                                    )}

                                    {/* Error messages callout */}
                                    {row.errors.length > 0 && (
                                      <div
                                        style={{
                                          marginTop: '4px',
                                          padding: '0.35rem 0.65rem',
                                          borderRadius: '6px',
                                          background: '#fff1f2',
                                          border: '1px solid #fecaca',
                                          borderLeft: '3px solid #ef4444',
                                          display: 'flex',
                                          flexDirection: 'column',
                                          gap: '2px',
                                        }}
                                      >
                                        {row.errors.map((err, idx) => (
                                          <div
                                            key={idx}
                                            style={{
                                              color: err.isDuplicate ? '#b45309' : '#b91c1c',
                                              fontWeight: 600,
                                              fontSize: '0.75rem',
                                              display: 'flex',
                                              alignItems: 'center',
                                              gap: '5px',
                                            }}
                                          >
                                            <AlertCircleIcon size={12} color={err.isDuplicate ? '#d97706' : '#dc2626'} />
                                            <span>{err.message}</span>
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                {/* TABLE ACTION BUTTONS */}
                <div style={{ display: 'flex', gap: '0.65rem', alignItems: 'center', flexWrap: 'wrap' }}>
                  <button
                    id="bulk-add-row-btn"
                    onClick={addEmptyRow}
                    style={{
                      padding: '0.4rem 0.85rem', borderRadius: '8px', border: '1px solid var(--border)',
                      background: '#ffffff', color: 'var(--text-main)', fontSize: '0.82rem',
                      fontWeight: 600, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '0.35rem',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    <PlusIcon size={14} color="var(--text-main)" />
                    <span>Add Row</span>
                  </button>

                  {errorRows.length > 0 && (
                    <button
                      id="bulk-remove-errors-btn"
                      onClick={removeAllErrors}
                      style={{
                        padding: '0.4rem 0.85rem', borderRadius: '8px', border: '1px solid #fecaca',
                        background: '#fff1f2', color: '#dc2626', fontSize: '0.82rem',
                        fontWeight: 600, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '0.35rem',
                      }}
                    >
                      <Trash2Icon size={13} color="#dc2626" />
                      <span>Remove {errorRows.length} error row(s)</span>
                    </button>
                  )}

                  {duplicateRows.length > 0 && (
                    <button
                      id="bulk-remove-duplicates-btn"
                      onClick={removeAllDuplicates}
                      style={{
                        padding: '0.4rem 0.85rem', borderRadius: '8px', border: '1px solid #fde68a',
                        background: '#fffbeb', color: '#d97706', fontSize: '0.82rem',
                        fontWeight: 600, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '0.35rem',
                      }}
                    >
                      <CopyIcon size={13} color="#d97706" />
                      <span>Remove {duplicateRows.length} duplicate row(s)</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* ══════════════════════════════════════════════════════════════════════
              STEP 3: CONFIRM PREVIEW
             ══════════════════════════════════════════════════════════════════════ */}
            {step === 'confirm' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', maxWidth: '980px', margin: '0 auto', width: '100%' }}>
                {/* Header */}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
                    <div
                      style={{
                        width: '38px',
                        height: '38px',
                        borderRadius: '10px',
                        background: 'var(--primary-soft, rgba(59, 30, 54, 0.1))',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      <LayersIcon size={20} color="var(--primary)" />
                    </div>
                    <div>
                      <div style={{ fontWeight: 700, fontSize: '1.2rem', color: 'var(--text-main)' }}>
                        Confirm Import &amp; Restock Execution
                      </div>
                      <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                        Review product linking, variant matching, and restock actions before updating inventory
                      </div>
                    </div>
                  </div>

                  {/* Supplier info badge */}
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.5rem',
                      padding: '0.45rem 0.85rem',
                      borderRadius: '8px',
                      background: effectiveSupplierName ? '#fef3c7' : '#f1f5f9',
                      border: `1px solid ${effectiveSupplierName ? '#fde68a' : '#e2e8f0'}`,
                      fontSize: '0.82rem',
                    }}
                  >
                    <TruckIcon size={15} color={effectiveSupplierName ? '#d97706' : '#64748b'} />
                    <span style={{ fontWeight: 600, color: effectiveSupplierName ? '#b45309' : '#475569' }}>
                      {effectiveSupplierName || 'Direct Import (No Supplier)'}
                    </span>
                    {selectedSupplier && selectedSupplier.gstin && (
                      <span style={{ fontSize: '0.74rem', color: '#92400e', background: '#fef9c3', padding: '1px 5px', borderRadius: '4px' }}>
                        GST: {selectedSupplier.gstin}
                      </span>
                    )}
                  </div>
                </div>

                {(isBulkProductLimitExceeded || apiError) && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.75rem',
                      padding: '0.85rem 1rem',
                      borderRadius: '10px',
                      background: '#fef2f2',
                      border: '1px solid #fecaca',
                      color: '#b91c1c',
                      fontSize: '0.85rem',
                      fontWeight: 600,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                      {isBulkProductLimitExceeded || apiError.toLowerCase().includes('limit') ? (
                        <Crown size={18} color="#d97706" style={{ flexShrink: 0 }} />
                      ) : (
                        <AlertCircleIcon size={18} color="#dc2626" />
                      )}
                      <span>{apiError || bulkProductLimitMessage}</span>
                    </div>
                    {(isBulkProductLimitExceeded || apiError.toLowerCase().includes('limit')) && onUpgradePlan && (
                      <button
                        type="button"
                        onClick={() => onUpgradePlan('Unlimited Products DB')}
                        className="plan-locked-chip-dark"
                        style={{ flex: 'unset', minHeight: '34px', padding: '0.35rem 0.85rem', whiteSpace: 'nowrap' }}
                      >
                        <Crown size={14} color="#facc15" />
                        <span style={{ fontSize: '0.78rem', fontWeight: 700 }}>Upgrade Plan</span>
                      </button>
                    )}
                  </div>
                )}

                {/* 1. Six Summary Cards */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: '0.75rem' }}>
                  {/* Total Input Rows */}
                  <div style={{ ...statCardStyle, background: '#ffffff', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
                    <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: 'var(--primary-soft, #eef2ff)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 0.4rem' }}>
                      <LayersIcon size={16} color="var(--primary)" />
                    </div>
                    <div style={{ fontSize: '1.6rem', fontWeight: 800, color: 'var(--primary)' }}>{totalInputRows}</div>
                    <div style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-muted)' }}>Total Input Rows</div>
                  </div>

                  {/* New Products to Create */}
                  <div style={{ ...statCardStyle, background: '#ffffff', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
                    <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: newProductsCount > 0 ? '#ede9fe' : '#f1f5f9', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 0.4rem' }}>
                      <SparklesIcon size={16} color={newProductsCount > 0 ? '#5b21b6' : '#94a3b8'} />
                    </div>
                    <div style={{ fontSize: '1.6rem', fontWeight: 800, color: newProductsCount > 0 ? '#5b21b6' : '#64748b' }}>{newProductsCount}</div>
                    <div style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-muted)' }}>New Products to Create</div>
                  </div>

                  {/* New Variants to Create */}
                  <div style={{ ...statCardStyle, background: '#ffffff', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
                    <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: newVariantsCount > 0 ? '#e0f2fe' : '#f1f5f9', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 0.4rem' }}>
                      <TagIcon size={15} color={newVariantsCount > 0 ? '#0284c7' : '#94a3b8'} />
                    </div>
                    <div style={{ fontSize: '1.6rem', fontWeight: 800, color: newVariantsCount > 0 ? '#0284c7' : '#64748b' }}>{newVariantsCount}</div>
                    <div style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-muted)' }}>New Variants to Create</div>
                  </div>

                  {/* Existing Products / Variants Matched */}
                  <div style={{ ...statCardStyle, background: '#ffffff', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
                    <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#dcfce7', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 0.4rem' }}>
                      <CheckCircleIcon size={16} color="#16a34a" />
                    </div>
                    <div style={{ fontSize: '1.6rem', fontWeight: 800, color: '#16a34a' }}>{existingMatchedCount}</div>
                    <div style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-muted)' }}>Existing Products / Variants Matched</div>
                  </div>

                  {/* Existing Restocks */}
                  <div style={{ ...statCardStyle, background: '#ffffff', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
                    <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#dcfce7', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 0.4rem' }}>
                      <RefreshCwIcon size={16} color="#16a34a" />
                    </div>
                    <div style={{ fontSize: '1.6rem', fontWeight: 800, color: '#16a34a' }}>{existingRestocksCount}</div>
                    <div style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-muted)' }}>Existing Restocks</div>
                  </div>

                  {/* Total Inward Units */}
                  <div style={{ ...statCardStyle, background: '#ffffff', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
                    <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#e0f2fe', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 0.4rem' }}>
                      <PackageBoxIcon size={16} color="#0284c7" />
                    </div>
                    <div style={{ fontSize: '1.6rem', fontWeight: 800, color: '#0284c7' }}>{totalInwardUnits}</div>
                    <div style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-muted)' }}>Total Inward Units</div>
                  </div>
                </div>

                {/* Purchase Financial Summary */}
                <div
                  id="bulk-purchase-financial-summary"
                  style={{
                    background: '#ffffff',
                    border: '1.5px solid #e2e8f0',
                    borderRadius: '12px',
                    padding: '1rem 1.25rem',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '1rem',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
                    <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#f5ecf0', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <TruckIcon size={16} color="#653B4B" />
                    </div>
                    <div>
                      <div style={{ fontWeight: 700, fontSize: '0.92rem', color: '#653B4B' }}>
                        {effectiveSupplierName || 'Stock Import / Purchase'}
                      </div>
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                        {supplierInvoiceNumber ? `Supplier Invoice: ${supplierInvoiceNumber}` : 'Direct Stock Inward'}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '1.5rem', flexWrap: 'wrap' }}>
                    <div>
                      <div style={{ fontSize: '0.72rem', fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Taxable Amount</div>
                      <div style={{ fontSize: '1.1rem', fontWeight: 700, color: 'var(--text-main)', fontFamily: 'monospace' }}>
                        ₹{purchaseTaxableTotal.toFixed(2)}
                      </div>
                    </div>
                    <div>
                      <div style={{ fontSize: '0.72rem', fontWeight: 600, color: '#653B4B', textTransform: 'uppercase' }}>GST Amount (ITC)</div>
                      <div style={{ fontSize: '1.1rem', fontWeight: 700, color: '#653B4B', fontFamily: 'monospace' }}>
                        ₹{(parseFloat(gstAmountRupees) || 0).toFixed(2)}
                      </div>
                    </div>
                    <div>
                      <div style={{ fontSize: '0.72rem', fontWeight: 600, color: '#166534', textTransform: 'uppercase' }}>Total Purchase Amount</div>
                      <div style={{ fontSize: '1.15rem', fontWeight: 800, color: '#166534', fontFamily: 'monospace' }}>
                        ₹{(purchaseTaxableTotal + (parseFloat(gstAmountRupees) || 0)).toFixed(2)}
                      </div>
                    </div>
                  </div>
                </div>

                {/* 2. Product Linking & Restock Information Section */}
                <div
                  style={{
                    background: '#f0fdf4',
                    border: '1px solid #bbf7d0',
                    borderRadius: '12px',
                    padding: '1.25rem',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.75rem',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                    <div
                      style={{
                        width: '28px',
                        height: '28px',
                        borderRadius: '8px',
                        background: '#dcfce7',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      <CheckCircleIcon size={16} color="#16a34a" />
                    </div>
                    <div style={{ fontWeight: 700, fontSize: '1rem', color: '#166534' }}>
                      Product Linking &amp; Restock Information
                    </div>
                  </div>
                  <p style={{ margin: 0, fontSize: '0.86rem', color: '#15803d', lineHeight: 1.6 }}>
                    Existing products and variants have been matched with your uploaded data. Their incoming quantities will be added to the linked existing variants. No duplicate products or variants will be created.
                  </p>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.25rem' }}>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.35rem',
                        padding: '0.3rem 0.65rem',
                        borderRadius: '6px',
                        background: '#dcfce7',
                        border: '1px solid #86efac',
                        color: '#166534',
                        fontSize: '0.78rem',
                        fontWeight: 600,
                      }}
                    >
                      <CheckIcon size={13} color="#16a34a" />
                      Matched to Existing Product
                    </span>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.35rem',
                        padding: '0.3rem 0.65rem',
                        borderRadius: '6px',
                        background: '#dcfce7',
                        border: '1px solid #86efac',
                        color: '#166534',
                        fontSize: '0.78rem',
                        fontWeight: 600,
                      }}
                    >
                      <CheckIcon size={13} color="#16a34a" />
                      Matched to Existing Variant
                    </span>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.35rem',
                        padding: '0.3rem 0.65rem',
                        borderRadius: '6px',
                        background: '#dcfce7',
                        border: '1px solid #86efac',
                        color: '#166534',
                        fontSize: '0.78rem',
                        fontWeight: 600,
                      }}
                    >
                      <RefreshCwIcon size={12} color="#16a34a" />
                      Restock Quantity Will Be Added
                    </span>
                  </div>
                </div>

                {/* 3. Restock Details Table */}
                {restockDetailsList.length > 0 && (
                  <div
                    style={{
                      background: '#ffffff',
                      border: '1px solid var(--border)',
                      borderRadius: '12px',
                      padding: '1.25rem',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.85rem',
                      boxShadow: '0 1px 3px rgba(0,0,0,0.02)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <RefreshCwIcon size={16} color="#16a34a" />
                        <span style={{ fontWeight: 700, fontSize: '0.98rem', color: 'var(--text-main)' }}>
                          Restock Details ({restockDetailsList.length})
                        </span>
                      </div>
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                        Incoming quantities will be added directly to existing variant stock
                      </div>
                    </div>

                    <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: '8px' }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.84rem' }}>
                        <thead>
                          <tr style={{ background: 'var(--bg-subtle, #f8fafc)', borderBottom: '1px solid var(--border)', color: 'var(--text-main)' }}>
                            <th style={{ padding: '0.65rem 0.85rem', textAlign: 'left', fontWeight: 700 }}>Product Name</th>
                            <th style={{ padding: '0.65rem 0.85rem', textAlign: 'left', fontWeight: 700 }}>Variant</th>
                            <th style={{ padding: '0.65rem 0.85rem', textAlign: 'right', fontWeight: 700 }}>Existing Stock</th>
                            <th style={{ padding: '0.65rem 0.85rem', textAlign: 'right', fontWeight: 700 }}>Incoming Quantity</th>
                            <th style={{ padding: '0.65rem 0.85rem', textAlign: 'right', fontWeight: 700 }}>Final Stock</th>
                            <th style={{ padding: '0.65rem 0.85rem', textAlign: 'center', fontWeight: 700 }}>Import Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {restockDetailsList.map((item, idx) => (
                            <tr
                              key={item.rowId || idx}
                              style={{
                                borderBottom: idx < restockDetailsList.length - 1 ? '1px solid #f1f5f9' : 'none',
                                background: idx % 2 === 0 ? '#ffffff' : '#fafafa',
                              }}
                            >
                              <td style={{ padding: '0.65rem 0.85rem', fontWeight: 600, color: 'var(--text-main)' }}>
                                {item.productName}
                              </td>
                              <td style={{ padding: '0.65rem 0.85rem', color: 'var(--text-muted)' }}>
                                <span style={{ padding: '0.15rem 0.45rem', borderRadius: '4px', background: '#f1f5f9', border: '1px solid #e2e8f0', fontSize: '0.78rem', fontWeight: 500 }}>
                                  {item.variant}
                                </span>
                              </td>
                              <td style={{ padding: '0.65rem 0.85rem', textAlign: 'right', color: 'var(--text-muted)', fontWeight: 600 }}>
                                {item.existingStock}
                              </td>
                              <td style={{ padding: '0.65rem 0.85rem', textAlign: 'right', color: '#16a34a', fontWeight: 700 }}>
                                +{item.incomingQuantity}
                              </td>
                              <td style={{ padding: '0.65rem 0.85rem', textAlign: 'right', color: 'var(--primary)', fontWeight: 800 }}>
                                {item.finalStock}
                              </td>
                              <td style={{ padding: '0.65rem 0.85rem', textAlign: 'center' }}>
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '0.25rem',
                                    padding: '0.2rem 0.55rem',
                                    borderRadius: '9999px',
                                    background: '#dcfce7',
                                    border: '1px solid #86efac',
                                    color: '#166534',
                                    fontSize: '0.75rem',
                                    fontWeight: 700,
                                  }}
                                >
                                  <CheckIcon size={12} color="#16a34a" />
                                  {item.importAction}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* 4. Show New Product and Variant Creation Separately */}
                {(newRows.length > 0 || newVariantRows.length > 0) ? (
                  <div
                    style={{
                      background: '#faf5ff',
                      border: '1px solid #e9d5ff',
                      borderRadius: '12px',
                      padding: '1.25rem',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.85rem',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <SparklesIcon size={16} color="#7c3aed" />
                        <span style={{ fontWeight: 700, fontSize: '0.98rem', color: '#581c87' }}>
                          New Products / Variants to Create ({newRows.length + newVariantRows.length})
                        </span>
                      </div>
                      <div style={{ fontSize: '0.78rem', color: '#7e22ce' }}>
                        Only genuinely new items will be registered in catalog
                      </div>
                    </div>
                    <p style={{ margin: 0, fontSize: '0.84rem', color: '#6b21a8', lineHeight: 1.5 }}>
                      Only genuinely new parent products or variants will be created. Existing matched products and variants are strictly excluded from creation to prevent any duplicates.
                    </p>

                    <div style={{ overflowX: 'auto', border: '1px solid #e9d5ff', borderRadius: '8px', background: '#ffffff' }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.84rem' }}>
                        <thead>
                          <tr style={{ background: '#f5f3ff', borderBottom: '1px solid #e9d5ff', color: '#581c87' }}>
                            <th style={{ padding: '0.65rem 0.85rem', textAlign: 'left', fontWeight: 700 }}>Item Type</th>
                            <th style={{ padding: '0.65rem 0.85rem', textAlign: 'left', fontWeight: 700 }}>Product Name</th>
                            <th style={{ padding: '0.65rem 0.85rem', textAlign: 'left', fontWeight: 700 }}>Variant</th>
                            <th style={{ padding: '0.65rem 0.85rem', textAlign: 'right', fontWeight: 700 }}>Inward Quantity</th>
                            <th style={{ padding: '0.65rem 0.85rem', textAlign: 'center', fontWeight: 700 }}>Import Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {newProductsList.map((item, idx) => (
                            <tr key={`new-p-${item.rowId || idx}`} style={{ borderBottom: '1px solid #f3e8ff' }}>
                              <td style={{ padding: '0.65rem 0.85rem' }}>
                                <span style={{ display: 'inline-block', padding: '0.15rem 0.45rem', borderRadius: '4px', background: '#ede9fe', color: '#5b21b6', fontSize: '0.72rem', fontWeight: 700 }}>
                                  New Parent Product
                                </span>
                              </td>
                              <td style={{ padding: '0.65rem 0.85rem', fontWeight: 600, color: 'var(--text-main)' }}>
                                {item.productName}
                              </td>
                              <td style={{ padding: '0.65rem 0.85rem', color: 'var(--text-muted)' }}>
                                {item.variant}
                              </td>
                              <td style={{ padding: '0.65rem 0.85rem', textAlign: 'right', fontWeight: 700, color: '#4338ca' }}>
                                +{item.incomingQuantity}
                              </td>
                              <td style={{ padding: '0.65rem 0.85rem', textAlign: 'center' }}>
                                <span style={{ fontSize: '0.75rem', fontWeight: 600, color: '#6d28d9' }}>
                                  Register New Catalog Product
                                </span>
                              </td>
                            </tr>
                          ))}
                          {newVariantsList.map((item, idx) => (
                            <tr key={`new-v-${item.rowId || idx}`} style={{ borderBottom: '1px solid #f3e8ff' }}>
                              <td style={{ padding: '0.65rem 0.85rem' }}>
                                <span style={{ display: 'inline-block', padding: '0.15rem 0.45rem', borderRadius: '4px', background: '#e0f2fe', color: '#0369a1', fontSize: '0.72rem', fontWeight: 700 }}>
                                  New Variant
                                </span>
                              </td>
                              <td style={{ padding: '0.65rem 0.85rem', fontWeight: 600, color: 'var(--text-main)' }}>
                                {item.productName}
                              </td>
                              <td style={{ padding: '0.65rem 0.85rem', color: 'var(--text-muted)' }}>
                                {item.variant}
                              </td>
                              <td style={{ padding: '0.65rem 0.85rem', textAlign: 'right', fontWeight: 700, color: '#0284c7' }}>
                                +{item.incomingQuantity}
                              </td>
                              <td style={{ padding: '0.65rem 0.85rem', textAlign: 'center' }}>
                                <span style={{ fontSize: '0.75rem', fontWeight: 600, color: '#0284c7' }}>
                                  Add Variant to Existing Parent
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : (
                  <div
                    style={{
                      background: '#f8fafc',
                      border: '1px solid #e2e8f0',
                      borderRadius: '10px',
                      padding: '0.85rem 1.15rem',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.65rem',
                      fontSize: '0.84rem',
                      color: '#475569',
                    }}
                  >
                    <CheckCircleIcon size={16} color="#16a34a" />
                    <span>
                      <strong>No new parent products or variants to create.</strong> 100% of uploaded rows are matched to existing catalog records and will be restocked without creating duplicate items.
                    </span>
                  </div>
                )}

                {/* 5. Execution Details & Safeguards */}
                <div style={{ background: '#f8f7ff', border: '1px solid var(--border)', borderRadius: '12px', padding: '1.25rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontWeight: 700, fontSize: '0.9rem', marginBottom: '0.65rem', color: 'var(--text-main)' }}>
                    <CheckCircleIcon size={16} color="var(--primary)" />
                    <span>Execution Details &amp; Safeguards</span>
                  </div>
                  <ul style={{ margin: 0, paddingLeft: '1.25rem', fontSize: '0.85rem', color: 'var(--text-muted)', lineHeight: 1.8 }}>
                    {existingMatchedCount > 0 && (
                      <li>
                        <strong style={{ color: '#16a34a' }}>Existing products and variants matched successfully ({existingMatchedCount})</strong> will be linked to their existing database records.
                      </li>
                    )}
                    {existingRestocksCount > 0 && (
                      <li>
                        <strong style={{ color: '#16a34a' }}>Incoming quantities</strong> will be added to the correct matched variants.
                      </li>
                    )}
                    <li>
                      Existing product names, IDs, and barcodes will be preserved.
                    </li>
                    <li>
                      No duplicate parent products or variants will be created for matched records.
                    </li>
                    <li>
                      {newProductsCount > 0 || newVariantsCount > 0 ? (
                        <>New products (<strong style={{ color: '#4338ca' }}>{newProductsCount}</strong>) and variants (<strong style={{ color: '#7c3aed' }}>{newVariantsCount}</strong>) will be created only when no valid match exists.</>
                      ) : (
                        <>New products and variants will be created only when no valid match exists (0 new records to create in this batch).</>
                      )}
                    </li>
                    <li>
                      Stock movements and purchase records will be recorded using the existing inventory logic.
                    </li>
                    <li>
                      Repeated imports will remain protected against duplicate stock additions through the existing idempotency mechanism.
                    </li>
                    {effectiveSupplierName ? (
                      <li>
                        All <strong style={{ color: 'var(--primary)' }}>{eligibleRows.length} imported product rows</strong> and inward stock movements will be linked to supplier <strong style={{ color: '#b45309' }}>{effectiveSupplierName}</strong>.
                      </li>
                    ) : (
                      <li>
                        All <strong style={{ color: 'var(--primary)' }}>{eligibleRows.length} imported product rows</strong> and opening stock movements will be imported (<strong style={{ color: '#475569' }}>Supplier is not selected</strong>).
                      </li>
                    )}
                    {globalUpdatePrices && (
                      <li>
                        Catalog prices and HSN codes for restocked items will be updated to the latest supplier invoice rates.
                      </li>
                    )}
                    {(errorRows.length > 0 || duplicateRows.length > 0 || ambiguousRows.length > 0) && (
                      <li>
                        <strong style={{ color: '#dc2626' }}>{errorRows.length + duplicateRows.length + ambiguousRows.length} unconfirmed rows</strong> will be safely skipped.
                      </li>
                    )}
                    <li>
                      Idempotency protected with batch key <code style={{ background: '#ffffff', padding: '0.15rem 0.4rem', borderRadius: '4px', border: '1px solid var(--border)', fontSize: '0.8rem' }}>{importBatchId.current}</code>.
                    </li>
                  </ul>
                </div>

                {rawRows.some((r) => !r.matchedItem && (!r.barcode || !r.barcode.trim())) && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.65rem',
                      padding: '0.85rem 1rem',
                      borderRadius: '10px',
                      background: '#fef2f2',
                      border: '1px solid #fecaca',
                      color: '#b91c1c',
                      fontSize: '0.85rem',
                      fontWeight: 600,
                    }}
                  >
                    <AlertTriangleIcon size={18} color="#dc2626" />
                    <span>
                      {rawRows.filter((r) => !r.matchedItem && (!r.barcode || !r.barcode.trim())).length} new product(s) are pending barcodes. Please return to Review and click &quot;Generate Internal Barcodes&quot; or scan barcodes.
                    </span>
                  </div>
                )}

                {apiError && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.65rem',
                      padding: '0.85rem 1rem',
                      borderRadius: '10px',
                      background: '#fef2f2',
                      border: '1px solid #fecaca',
                      color: '#b91c1c',
                      fontSize: '0.85rem',
                      fontWeight: 600,
                    }}
                  >
                    <AlertCircleIcon size={18} color="#dc2626" />
                    <span>{apiError}</span>
                  </div>
                )}
              </div>
            )}

            {/* ══════════════════════════════════════════════════════════════════════
              STEP 4: RESULTS
             ══════════════════════════════════════════════════════════════════════ */}
            {step === 'results' && importResult && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.75rem' }}>
                  <div style={{ ...statCardStyle, background: '#ffffff', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
                    <div style={{ width: '36px', height: '36px', borderRadius: '10px', background: '#f1f5f9', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 0.45rem' }}>
                      <LayersIcon size={18} color="var(--primary)" />
                    </div>
                    <div style={{ fontSize: '1.75rem', fontWeight: 800, color: 'var(--primary)' }}>{importResult.totalRows}</div>
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Total Rows</div>
                  </div>
                  <div style={{ ...statCardStyle, background: '#ffffff', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
                    <div style={{ width: '36px', height: '36px', borderRadius: '10px', background: '#e0e7ff', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 0.45rem' }}>
                      <SparklesIcon size={18} color="#4338ca" />
                    </div>
                    <div style={{ fontSize: '1.75rem', fontWeight: 800, color: '#4338ca' }}>{importResult.created}</div>
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>New Products Created</div>
                  </div>
                  <div style={{ ...statCardStyle, background: '#ffffff', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
                    <div style={{ width: '36px', height: '36px', borderRadius: '10px', background: '#dcfce7', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 0.45rem' }}>
                      <RefreshCwIcon size={18} color="#16a34a" />
                    </div>
                    <div style={{ fontSize: '1.75rem', fontWeight: 800, color: '#16a34a' }}>{importResult.restocked}</div>
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Products Restocked</div>
                  </div>
                  <div style={{ ...statCardStyle, background: '#ffffff', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
                    <div style={{ width: '36px', height: '36px', borderRadius: '10px', background: '#e0f2fe', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 0.45rem' }}>
                      <BarcodeIcon size={18} color="#0284c7" />
                    </div>
                    <div style={{ fontSize: '1.75rem', fontWeight: 800, color: '#0284c7' }}>{importResult.barcodesSaved ?? 0}</div>
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Barcodes Saved</div>
                  </div>
                  <div style={{ ...statCardStyle, background: '#ffffff', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
                    <div style={{ width: '36px', height: '36px', borderRadius: '10px', background: importResult.skipped > 0 ? '#fee2e2' : '#f1f5f9', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 0.45rem' }}>
                      <AlertTriangleIcon size={18} color={importResult.skipped > 0 ? '#dc2626' : '#9ca3af'} />
                    </div>
                    <div style={{ fontSize: '1.75rem', fontWeight: 800, color: importResult.skipped > 0 ? '#dc2626' : 'var(--text-muted)' }}>{importResult.skipped}</div>
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Skipped / Unchanged</div>
                  </div>
                </div>

                {importResult.created + importResult.restocked > 0 && (
                  <div
                    style={{
                      padding: '1rem 1.25rem',
                      borderRadius: '12px',
                      background: 'linear-gradient(135deg, #ecfdf5 0%, #f0fdf4 100%)',
                      border: '1px solid #a7f3d0',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.85rem',
                      boxShadow: '0 2px 8px rgba(16, 185, 129, 0.08)',
                    }}
                  >
                    <div
                      style={{
                        width: '38px',
                        height: '38px',
                        borderRadius: '10px',
                        background: '#d1fae5',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      <CheckCircleIcon size={22} color="#059669" />
                    </div>
                    <div>
                      <div style={{ fontSize: '0.94rem', color: '#065f46', fontWeight: 700 }}>
                        Import Batch Completed Successfully
                      </div>
                      <div style={{ fontSize: '0.84rem', color: '#047857', marginTop: '0.2rem' }}>
                        Successfully imported {importResult.created} new product{importResult.created !== 1 ? 's' : ''}, restocked {importResult.restocked} existing product{importResult.restocked !== 1 ? 's' : ''}, and saved {importResult.barcodesSaved ?? 0} barcode mapping{importResult.barcodesSaved !== 1 ? 's' : ''}!
                      </div>
                      <div style={{ fontSize: '0.8rem', color: '#059669', marginTop: '0.3rem', display: 'flex', alignItems: 'center', gap: '0.85rem', flexWrap: 'wrap' }}>
                        <span>Linked Supplier: <strong>{importResult.supplierName || selectedSupplier?.name || 'None (Optional)'}</strong></span>
                        {importResult.purchaseNumber && (
                          <span>• Purchase Order: <strong>{importResult.purchaseNumber}</strong></span>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {/* Results table */}
                <div style={{ overflowX: 'auto', borderRadius: '10px', border: '1px solid var(--border)', background: '#ffffff', maxHeight: '35vh' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
                    <thead style={{ position: 'sticky', top: 0, background: '#f8f7ff' }}>
                      <tr>
                        <th style={thStyle}>Row #</th>
                        <th style={thStyle}>Product Name</th>
                        <th style={thStyle}>Action</th>
                        <th style={thStyle}>Result Details</th>
                      </tr>
                    </thead>
                    <tbody>
                      {importResult.results.map((r) => (
                        <tr key={r.rowIndex} style={{ borderBottom: '1px solid var(--border)' }}>
                          <td style={{ padding: '0.5rem 0.75rem', fontWeight: 600, color: 'var(--text-muted)' }}>Row {r.rowIndex}</td>
                          <td style={{ padding: '0.5rem 0.75rem', fontWeight: 600, color: 'var(--text-main)' }}>{r.name || '(unnamed)'}</td>
                          <td style={{ padding: '0.5rem 0.75rem' }}>
                            {r.status === 'created' && (
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', padding: '0.2rem 0.6rem', borderRadius: '12px', fontSize: '0.75rem', fontWeight: 700, background: '#eef2ff', color: '#4338ca' }}>
                                <SparklesIcon size={12} color="#4338ca" />
                                <span>Created (New)</span>
                              </span>
                            )}
                            {r.status === 'restocked' && (
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', padding: '0.2rem 0.6rem', borderRadius: '12px', fontSize: '0.75rem', fontWeight: 700, background: '#dcfce7', color: '#15803d' }}>
                                <RefreshCwIcon size={12} color="#15803d" />
                                <span>Restocked</span>
                              </span>
                            )}
                            {r.status === 'skipped' && (
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', padding: '0.2rem 0.6rem', borderRadius: '12px', fontSize: '0.75rem', fontWeight: 700, background: '#fee2e2', color: '#b91c1c' }}>
                                <AlertCircleIcon size={12} color="#b91c1c" />
                                <span>Skipped</span>
                              </span>
                            )}
                          </td>
                          <td style={{ padding: '0.5rem 0.75rem', color: r.status === 'skipped' ? '#dc2626' : 'var(--text-muted)' }}>
                            {r.status === 'skipped' ? r.reason : `Item ID: ${r.itemId}`}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Action Buttons */}
                <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                  {importResult.skipped > 0 && (
                    <button
                      id="bulk-download-failed-btn"
                      onClick={handleDownloadFailedRows}
                      style={{
                        padding: '0.55rem 1.1rem',
                        borderRadius: '8px',
                        border: '1px solid #fca5a5',
                        background: '#fff1f2',
                        color: '#b91c1c',
                        fontSize: '0.84rem',
                        fontWeight: 600,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.45rem',
                        transition: 'all 0.15s ease',
                      }}
                    >
                      <DownloadIcon size={14} color="#b91c1c" />
                      <span>Download Failed Rows (CSV)</span>
                    </button>
                  )}
                  <button
                    id="bulk-download-report-btn"
                    onClick={handleDownloadImportReport}
                    style={{
                      padding: '0.55rem 1.1rem',
                      borderRadius: '8px',
                      border: '1px solid var(--border)',
                      background: '#ffffff',
                      color: 'var(--text-main)',
                      fontSize: '0.84rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.45rem',
                      boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    <FileSpreadsheetIcon size={14} color="var(--primary)" />
                    <span>Download Complete Summary Report (CSV)</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* ── FOOTER ── */}
          <div
            style={{
              borderTop: '1px solid var(--border)',
              padding: '0.9rem 1.5rem',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexShrink: 0,
              gap: '0.75rem',
              background: 'var(--bg-main)',
            }}
          >
            {step === 'choose' && (
              <>
                <button onClick={onClose} className="btn btn-secondary">
                  Cancel
                </button>
                <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                  Max 500 products per import batch
                </div>
              </>
            )}

            {step === 'review' && (
              <>
                <button
                  id="bulk-start-over-btn"
                  onClick={() => { setStep('choose'); setRawRows([]); setBarcodeValidationActive(false); setPriceValidationActive(false); setGstAmountRupees('0.00'); }}
                  className="btn btn-secondary"
                  style={{ padding: '0.55rem 1rem', fontSize: '0.85rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontWeight: 600 }}
                >
                  <ArrowLeftIcon size={14} />
                  <span>Start Over</span>
                </button>

                <div style={{ display: 'flex', alignItems: 'center', gap: '1.25rem' }}>
                  <span style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                    {errorRows.length + duplicateRows.length + ambiguousRows.length > 0 ? (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.4rem',
                          padding: '0.35rem 0.8rem',
                          borderRadius: '20px',
                          background: '#fffbeb',
                          border: '1px solid #fde68a',
                          color: '#b45309',
                          fontSize: '0.82rem',
                          fontWeight: 600,
                        }}
                      >
                        <AlertTriangleIcon size={14} color="#d97706" />
                        <span>
                          <strong>{errorRows.length + duplicateRows.length + ambiguousRows.length} row(s)</strong> will be skipped unless resolved
                        </span>
                      </span>
                    ) : !effectiveSupplierName ? (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.45rem',
                          padding: '0.35rem 0.85rem',
                          borderRadius: '20px',
                          background: '#f8fafc',
                          border: '1px solid #cbd5e1',
                          color: '#475569',
                          fontSize: '0.82rem',
                          fontWeight: 600,
                        }}
                        title="Supplier selection is optional. You can proceed with import."
                      >

                        <span>Supplier is not entered • All <strong>{eligibleRows.length}</strong> rows ready</span>
                      </span>
                    ) : (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.4rem',
                          padding: '0.35rem 0.8rem',
                          borderRadius: '20px',
                          background: '#ecfdf5',
                          border: '1px solid #a7f3d0',
                          color: '#047857',
                          fontSize: '0.82rem',
                          fontWeight: 600,
                        }}
                      >
                        <CheckCircleIcon size={14} color="#10b981" />
                        <span>Supplier: <strong>{effectiveSupplierName}</strong> • All <strong>{eligibleRows.length}</strong> rows ready</span>
                      </span>
                    )}
                  </span>

                  <button
                    id="bulk-review-import-btn"
                    onClick={() => {
                      const hasMissingPrice = validatedRows.some(
                        (r) => r.status !== 'DUPLICATE' && (!r.sellingPrice || !r.sellingPrice.trim() || parseImportNumeric(r.sellingPrice) === null || parseImportNumeric(r.sellingPrice)! < 0)
                      );
                      const hasPendingBarcodes = validatedRows.some(
                        (r) => !r.matchedItem && r.status !== 'RESTOCK' && (!r.barcode || !r.barcode.trim())
                      );
                      if (!priceValidationActive && hasMissingPrice) {
                        setPriceValidationActive(true);
                        return;
                      }
                      if (hasPendingBarcodes) {
                        setBarcodeValidationActive(true);
                        return;
                      }
                      setStep('confirm');
                    }}
                    disabled={eligibleRows.length === 0}
                    style={{
                      background: eligibleRows.length > 0 ? 'var(--primary)' : '#cbd5e1',
                      color: '#ffffff',
                      border: 'none',
                      borderRadius: '10px',
                      padding: '0.65rem 1.4rem',
                      fontWeight: 700,
                      fontSize: '0.9rem',
                      cursor: eligibleRows.length > 0 ? 'pointer' : 'not-allowed',
                      boxShadow: eligibleRows.length > 0 ? '0 4px 14px var(--primary-glow, rgba(59, 30, 54, 0.25))' : 'none',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.5rem',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    <span>Review &amp; Import ({eligibleRows.length})</span>
                    <ArrowRightIcon size={15} color="#ffffff" />
                  </button>
                </div>
              </>
            )}

            {step === 'confirm' && (
              <>
                <button
                  onClick={() => setStep('review')}
                  className="btn btn-secondary"
                  disabled={isSubmitting}
                  style={{ padding: '0.55rem 1rem', fontSize: '0.85rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontWeight: 600 }}
                >
                  <ArrowLeftIcon size={14} />
                  <span>Back to Review</span>
                </button>

                {!effectiveSupplierName && (
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.45rem',
                      padding: '0.35rem 0.85rem',
                      borderRadius: '20px',
                      background: '#f8fafc',
                      border: '1px solid #cbd5e1',
                      color: '#475569',
                      fontSize: '0.82rem',
                      fontWeight: 600,
                    }}
                  >
                    <TruckIcon size={14} color="#64748b" />
                    <span style={{ color: 'red' }}>Supplier is not entered</span>
                  </span>
                )}

                {isBulkProductLimitExceeded || (apiError && apiError.toLowerCase().includes('limit reached')) ? (
                  <button
                    id="bulk-confirm-import-btn"
                    type="button"
                    className="plan-locked-chip-dark"
                    onClick={() => {
                      if (onUpgradePlan) {
                        onUpgradePlan('Unlimited Products DB');
                      } else {
                        setApiError(bulkProductLimitMessage);
                        showToast({ type: 'error', message: bulkProductLimitMessage });
                      }
                    }}
                    style={{ flex: 'unset', minWidth: 210, padding: '0.55rem 1.2rem' }}
                    title={bulkProductLimitMessage || apiError}
                  >
                    <Crown size={16} color="#facc15" style={{ flexShrink: 0 }} />
                    <span className="plan-locked-stack">
                      <span className="plan-locked-title">Limit Reached ({newProductRowsInImport} new)</span>
                      <span className="plan-locked-sub-dark">Upgrade Plan</span>
                    </span>
                  </button>
                ) : (
                  <button
                    id="bulk-confirm-import-btn"
                    onClick={handleExecuteImport}
                    disabled={isSubmitting || eligibleRows.length === 0}
                    style={{
                      background: isSubmitting || eligibleRows.length === 0 ? '#cbd5e1' : 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                      color: '#ffffff',
                      border: 'none',
                      borderRadius: '10px',
                      minWidth: 200,
                      padding: '0.65rem 1.4rem',
                      fontSize: '0.9rem',
                      fontWeight: 700,
                      cursor: isSubmitting || eligibleRows.length === 0 ? 'not-allowed' : 'pointer',
                      boxShadow: !isSubmitting && eligibleRows.length > 0 ? '0 4px 14px rgba(16, 185, 129, 0.35)' : 'none',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '0.5rem',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    {isSubmitting ? (
                      <>
                        <RefreshCwIcon size={15} color="#ffffff" spinning={true} />
                        <span>Importing &amp; Restocking...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircleIcon size={16} color="#ffffff" />
                        <span>Confirm &amp; Import ({eligibleRows.length})</span>
                        <ArrowRightIcon size={14} color="#ffffff" />
                      </>
                    )}
                  </button>
                )}
              </>
            )}

            {step === 'results' && (
              <>
                <button
                  onClick={() => { setStep('choose'); setRawRows([]); setImportResult(null); setBarcodeValidationActive(false); setPriceValidationActive(false); setGstAmountRupees('0.00'); }}
                  className="btn btn-secondary"
                  style={{ padding: '0.55rem 1rem', fontSize: '0.85rem', display: 'inline-flex', alignItems: 'center', gap: '0.45rem', fontWeight: 600 }}
                >
                  <RotateCcwIcon size={14} />
                  <span>Import More Products</span>
                </button>

                <button
                  id="bulk-import-done-btn"
                  onClick={() => { onImportDone(); onClose(); }}
                  style={{
                    background: 'var(--primary)',
                    color: '#ffffff',
                    border: 'none',
                    borderRadius: '10px',
                    padding: '0.65rem 1.4rem',
                    fontWeight: 700,
                    fontSize: '0.9rem',
                    cursor: 'pointer',
                    boxShadow: '0 4px 14px var(--primary-glow, rgba(59, 30, 54, 0.25))',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.45rem',
                    transition: 'all 0.15s ease',
                  }}
                >
                  <CheckIcon size={15} color="#ffffff" />
                  <span>Done — Go to Products</span>
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {isScanModalOpen && (
        <ScanManufacturerBarcodeModal
          targets={barcodeTargets}
          takenCatalogBarcodes={takenCatalogBarcodes}
          initialSelectedId={scanModalInitialId}
          shopName={shopName}
          onAssign={handleAssignFromScanModal}
          onClose={() => {
            setIsScanModalOpen(false);
            setScanModalInitialId(null);
          }}
        />
      )}
      {/* ── ROW IMAGE UPLOAD & PREVIEW STUDIO MODAL ── */}
      {editingImageRow && (
        <div
          className="modal-overlay"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 1450,
            backgroundColor: 'rgba(15, 23, 42, 0.65)',
            backdropFilter: 'blur(4px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '1rem',
          }}
          onClick={() => setEditingImageRow(null)}
        >
          <div
            className="modal-content"
            style={{
              maxWidth: '460px',
              width: '100%',
              borderRadius: '16px',
              overflow: 'hidden',
              boxShadow: '0 25px 60px -15px rgba(15, 23, 42, 0.4)',
              background: '#ffffff',
              border: '1px solid #e2e8f0',
              display: 'flex',
              flexDirection: 'column',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div
              style={{
                padding: '1rem 1.25rem',
                borderBottom: '1px solid #e2e8f0',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
                <div
                  style={{
                    width: '36px',
                    height: '36px',
                    borderRadius: '10px',
                    background: 'rgba(99, 102, 241, 0.1)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: 'var(--primary)',
                    flexShrink: 0,
                  }}
                >
                  <CameraIcon size={18} />
                </div>
                <div>
                  <h4 style={{ margin: 0, fontSize: '0.98rem', fontWeight: 700, color: '#0f172a' }}>
                    Product Photo
                  </h4>
                  <div
                    style={{
                      fontSize: '0.78rem',
                      color: '#64748b',
                      maxWidth: '280px',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    title={editingImageRow.name}
                  >
                    {editingImageRow.name || 'Unnamed Product'}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setEditingImageRow(null)}
                style={{
                  background: '#f1f5f9',
                  border: 'none',
                  color: '#64748b',
                  width: '30px',
                  height: '30px',
                  borderRadius: '8px',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: 0,
                  fontSize: '0.9rem',
                  fontWeight: 700,
                }}
              >
                ✕
              </button>
            </div>

            {/* Body */}
            <div style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {/* Preview Dropzone */}
              <div
                style={{
                  width: '100%',
                  height: '180px',
                  borderRadius: '12px',
                  border: tempRowImageUrl ? '2px solid #818cf8' : '2px dashed #cbd5e1',
                  background: tempRowImageUrl ? '#ffffff' : '#f8fafc',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  position: 'relative',
                  overflow: 'hidden',
                }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={async (e) => {
                  e.preventDefault();
                  if (e.dataTransfer.files && e.dataTransfer.files[0]) {
                    try {
                      setIsOptimizingRowImage(true);
                      const dataUrl = await fileToOptimizedDataUrl(e.dataTransfer.files[0]);
                      setTempRowImageUrl(dataUrl);
                    } catch (err: any) {
                      alert(err.message || 'Failed to process image');
                    } finally {
                      setIsOptimizingRowImage(false);
                    }
                  }
                }}
              >
                {tempRowImageUrl ? (
                  <img
                    src={tempRowImageUrl}
                    alt={editingImageRow.name}
                    referrerPolicy="no-referrer"
                    style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                    onError={(e) => handleProductImageError(e, tempRowImageUrl)}
                  />
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px', color: '#94a3b8' }}>
                    <CameraIcon size={32} />
                    <span style={{ fontSize: '0.82rem', fontWeight: 600 }}>Drag and drop photo here</span>
                    <span style={{ fontSize: '0.72rem', color: '#cbd5e1' }}>Supports JPG, PNG, WebP (auto-optimized)</span>
                  </div>
                )}

                {isOptimizingRowImage && (
                  <div
                    style={{
                      position: 'absolute',
                      inset: 0,
                      background: 'rgba(255,255,255,0.88)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontWeight: 700,
                      color: 'var(--primary)',
                      fontSize: '0.82rem',
                    }}
                  >
                    Optimizing image...
                  </div>
                )}
              </div>

              {/* Upload from Computer / Remove Button */}
              <div style={{ display: 'flex', gap: '0.65rem' }}>
                <label
                  style={{
                    flex: 1,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '0.45rem',
                    padding: '0.55rem 1rem',
                    borderRadius: '8px',
                    background: 'var(--primary)',
                    color: '#ffffff',
                    fontSize: '0.82rem',
                    fontWeight: 600,
                    cursor: 'pointer',
                    boxShadow: '0 1px 3px var(--primary-glow, rgba(59, 30, 54, 0.25))',
                    transition: 'all 0.15s ease',
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="17 8 12 3 7 8" />
                    <line x1="12" y1="3" x2="12" y2="15" />
                  </svg>
                  <span>{tempRowImageUrl ? 'Replace Photo' : 'Upload from Computer'}</span>
                  <input
                    type="file"
                    accept="image/*"
                    style={{ display: 'none' }}
                    onChange={async (e) => {
                      if (e.target.files && e.target.files[0]) {
                        try {
                          setIsOptimizingRowImage(true);
                          const dataUrl = await fileToOptimizedDataUrl(e.target.files[0]);
                          setTempRowImageUrl(dataUrl);
                        } catch (err: any) {
                          alert(err.message || 'Failed to process image');
                        } finally {
                          setIsOptimizingRowImage(false);
                        }
                      }
                      e.target.value = '';
                    }}
                  />
                </label>

                {tempRowImageUrl && (
                  <button
                    type="button"
                    onClick={() => setTempRowImageUrl('')}
                    style={{
                      background: '#fee2e2',
                      border: '1px solid #fecaca',
                      color: '#dc2626',
                      borderRadius: '8px',
                      padding: '0.55rem 0.85rem',
                      fontSize: '0.8rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.35rem',
                    }}
                  >
                    <span>Remove</span>
                  </button>
                )}
              </div>

              {/* Paste Google Drive / Web URL Input */}
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
                  <label style={{ fontSize: '0.76rem', fontWeight: 700, color: '#334155' }}>
                    Google Drive Link or Web Image URL:
                  </label>
                  {isGoogleDriveUrl(tempRowImageUrl) && (
                    <span style={{ fontSize: '0.68rem', fontWeight: 700, padding: '1px 6px', borderRadius: '4px', background: '#dcfce7', color: '#15803d', display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="20 6 9 17 4 12" /></svg>
                      Google Drive Linked
                    </span>
                  )}
                </div>
                <input
                  type="text"
                  placeholder="Paste Google Drive share link (drive.google.com/...) or image URL"
                  value={tempRowImageUrl.startsWith('data:') ? '' : tempRowImageUrl}
                  onChange={(e) => setTempRowImageUrl(resolveDriveImageUrl(e.target.value))}
                  style={{
                    ...cellInputStyle,
                    fontSize: '0.8rem',
                    padding: '0.45rem 0.65rem',
                  }}
                />
                <div style={{ fontSize: '0.7rem', color: '#64748b', marginTop: '0.3rem' }}>
                  Paste any Google Drive share link (ensure link sharing is set to &quot;Anyone with the link can view&quot;).
                </div>
              </div>
            </div>

            {/* Footer */}
            <div
              style={{
                padding: '0.85rem 1.25rem',
                borderTop: '1px solid #e2e8f0',
                background: '#f8fafc',
                display: 'flex',
                justifyContent: 'flex-end',
                gap: '0.65rem',
              }}
            >
              <button
                type="button"
                onClick={() => setEditingImageRow(null)}
                className="btn btn-secondary"
                style={{ padding: '0.45rem 1rem', fontSize: '0.82rem' }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  updateRowField(editingImageRow.rowId, 'imageUrl', tempRowImageUrl.trim());
                  setEditingImageRow(null);
                }}
                className="btn btn-primary"
                style={{ padding: '0.45rem 1.2rem', fontSize: '0.82rem', fontWeight: 700 }}
              >
                Save Photo
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// ── Styles ────────────────────────────────────────────────────────────────────

const thStyle: React.CSSProperties = {
  padding: '0.65rem 0.5rem',
  fontWeight: 700,
  fontSize: '0.74rem',
  color: 'var(--text-main)',
  textAlign: 'left',
  borderBottom: '1px solid var(--border)',
};

const cellInputStyle: React.CSSProperties = {
  width: '100%',
  padding: '0.35rem 0.45rem',
  borderRadius: '6px',
  border: '1px solid var(--border)',
  background: '#ffffff',
  color: 'var(--text-main)',
  fontSize: '0.8rem',
  boxSizing: 'border-box',
  outline: 'none',
  fontFamily: 'inherit',
};

const statCardStyle: React.CSSProperties = {
  padding: '1rem',
  borderRadius: '12px',
  background: 'var(--bg-main)',
  border: '1px solid var(--border)',
  textAlign: 'center',
};
