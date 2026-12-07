/**
 * Geometric OCR Table Extractor
 * Reconstructs tab-aligned layout lines and a structured 2D `tableData` grid from
 * word bounding boxes (Google Cloud Vision OR Tesseract { blocks: true }),
 * independent of supplier column header naming.
 */

export interface OcrWordBox {
  text: string;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  page?: number;
  confidence?: number | null;
}

interface VisualRow {
  page: number;
  yCenter: number;
  medianH: number;
  words: OcrWordBox[];
}

interface CellCluster {
  text: string;
  x0: number;
  x1: number;
}

const PURE_BORDER_RX = /^[\|¦│║\[\]{}]+$/;
const TALL_BORDER_RX = /^[\|¦│║!Il\]\[]{1,2}$/;

const BROAD_HEADER_KEYWORD_RX =
  /\b(?:sr\.?|sl\.?|s\.?no\.?|no\.?|item|items|product|products|particulars|desc(?:ription)?|goods|garment|style|article|material|title|name|model|size|dimension|colou?r|shade|variant|hsn|sac|tariff|commodity|barcode|ean|upc|sku|qty\.?|quantity|qnty|pcs|nos|units?|count|uom|measurement|pkg|pack|mtr|kg|rate|price|mrp|retail|list|cost|basic|per\s*unit|disc(?:ount)?|less|rebate|taxable|assessable|gross|val(?:ue)?|gst|cgst|sgst|igst|central\s*tax|state\s*tax|integrated\s*tax|tax|vat|amt|amount|total|net|voucher)\b/i;

const TABLE_STOP_RX =
  /^(?:sub\s*-?\s*total|grand\s*-?\s*total|net\s*-?\s*total|final\s*-?\s*total|invoice\s*-?\s*total|bill\s*-?\s*total|total(?:\s+amount|\s+qty|\s+value|\s*\d|\s*$)|round\s*off|amount\s+in\s+words|total\s+in\s+words|paid\s+by|payment\s+mode|terms\s*(?:&|and)\s*conditions|authori[sz]ed\s+signatory|signature|bank\s+details|thank\s+you)/i;

function sanitizeToken(raw: string): string {
  let t = (raw || '').trim();
  if (!t) return '';
  // Strip table border characters glued onto words/numbers (e.g., "6206]", "5%)", "4500]", "2|")
  t = t.replace(/^[\|¦│║\[\]]+/, '').replace(/[\|¦│║\[\]]+$/, '').trim();
  if (/^[0-9,]+(?:\.[0-9]+)?%?\)$/.test(t)) {
    t = t.slice(0, -1);
  }
  return t.trim();
}

function splitSlashQtyRate(word: OcrWordBox): OcrWordBox[] {
  // Handle OCR cell-border misread between qty and rate: "1/1500.00" or "2/900.00"
  const m = word.text.match(/^(\d{1,4})\/(\d[\d,]*\.\d{1,2})$/);
  if (!m) return [word];
  const width = Math.max(2, word.x1 - word.x0);
  const qtyEnd = word.x0 + Math.max(2, width * 0.22);
  const rateStart = word.x0 + Math.max(qtyEnd - word.x0 + 4, width * 0.36);
  return [
    { ...word, text: m[1], x1: qtyEnd },
    { ...word, text: m[2], x0: Math.min(word.x1 - 1, rateStart) },
  ];
}

function clusterRowWordsByGap(words: OcrWordBox[], minGapPx: number): CellCluster[] {
  if (words.length === 0) return [];
  const sorted = [...words].sort((a, b) => a.x0 - b.x0);
  const clusters: CellCluster[] = [];
  let cur: CellCluster = { text: sorted[0].text, x0: sorted[0].x0, x1: sorted[0].x1 };

  for (let i = 1; i < sorted.length; i++) {
    const w = sorted[i];
    const gap = w.x0 - cur.x1;
    if (gap > minGapPx) {
      clusters.push(cur);
      cur = { text: w.text, x0: w.x0, x1: w.x1 };
    } else {
      cur.text = `${cur.text} ${w.text}`.trim();
      cur.x1 = Math.max(cur.x1, w.x1);
    }
  }
  clusters.push(cur);
  return clusters;
}

function groupWordsIntoRows(words: OcrWordBox[]): { rows: VisualRow[]; borderXPositions: number[] } {
  const byPage = new Map<number, OcrWordBox[]>();
  const borderXPositions: number[] = [];
  for (const raw of words) {
    const cleanText = sanitizeToken(raw.text);
    if (!cleanText || PURE_BORDER_RX.test(cleanText)) {
      if (PURE_BORDER_RX.test((raw.text || '').trim())) {
        borderXPositions.push((raw.x0 + raw.x1) / 2);
      }
      continue;
    }
    const w = Math.max(1, raw.x1 - raw.x0);
    const h = Math.max(1, raw.y1 - raw.y0);
    if (w <= 12 && h >= 22 && TALL_BORDER_RX.test(cleanText)) {
      borderXPositions.push((raw.x0 + raw.x1) / 2);
      continue;
    }

    const expanded = splitSlashQtyRate({ ...raw, text: cleanText });
    const page = raw.page ?? 1;
    if (!byPage.has(page)) byPage.set(page, []);
    byPage.get(page)!.push(...expanded);
  }

  const allRows: VisualRow[] = [];
  const sortedPages = [...byPage.keys()].sort((a, b) => a - b);

  for (const page of sortedPages) {
    const pageWords = byPage.get(page)!;
    if (pageWords.length === 0) continue;

    const heights = pageWords.map((w) => Math.max(4, w.y1 - w.y0)).sort((a, b) => a - b);
    const medianH = heights[Math.floor(heights.length / 2)] || 12;
    const yTol = Math.max(7, medianH * 0.65);

    const sorted = [...pageWords].sort((a, b) => (a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2 || a.x0 - b.x0);
    const rows: VisualRow[] = [];

    for (const w of sorted) {
      const yc = (w.y0 + w.y1) / 2;
      const target = rows.find((r) => Math.abs(r.yCenter - yc) <= yTol);
      if (target) {
        target.words.push(w);
        target.yCenter =
          target.words.reduce((acc, item) => acc + (item.y0 + item.y1) / 2, 0) / target.words.length;
      } else {
        rows.push({ page, yCenter: yc, medianH, words: [w] });
      }
    }

    rows.sort((a, b) => a.yCenter - b.yCenter);
    for (const r of rows) {
      r.words.sort((a, b) => a.x0 - b.x0);
    }
    allRows.push(...rows);
  }

  return { rows: allRows, borderXPositions };
}

function rowTextPreview(row: VisualRow): string {
  return row.words.map((w) => w.text).join(' ').replace(/\s+/g, ' ').trim();
}

function isNumericLookingRow(row: VisualRow): boolean {
  const txt = rowTextPreview(row);
  if (!txt || TABLE_STOP_RX.test(txt)) return false;
  const numericTokens = row.words.filter((w) => /^[₹$]?[\d,]+(?:\.\d+)?%?$/.test(w.text)).length;
  return numericTokens >= 2 && row.words.length >= 3;
}

function findHeaderRowIndex(rows: VisualRow[]): number {
  let bestIdx = -1;
  let bestScore = -1;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const line = rowTextPreview(row);
    if (!line || TABLE_STOP_RX.test(line)) continue;
    // Skip GST/tax invoice title or metadata key-value rows
    if (/^(?:tax\s+invoice|invoice|bill\s+no|gstin|shop\s+name|address|phone|mobile|customer|place\s+of\s+supply)/i.test(line)) {
      continue;
    }

    const gapPx = Math.max(10, row.medianH * 0.85);
    const clusters = clusterRowWordsByGap(row.words, gapPx);
    if (clusters.length < 3) continue;

    // Count broad header keyword hits across clusters
    let kwHits = 0;
    let alphaClusters = 0;
    for (const c of clusters) {
      if (BROAD_HEADER_KEYWORD_RX.test(c.text)) kwHits++;
      if (/[a-zA-Z]{2,}/.test(c.text) && !/\d+\.\d{2}/.test(c.text)) alphaClusters++;
    }

    // Check if the rows immediately below contain aligned numeric rows
    let followingNumericRows = 0;
    for (let k = i + 1; k < Math.min(rows.length, i + 6); k++) {
      if (isNumericLookingRow(rows[k])) followingNumericRows++;
    }

    // Either matches >= 2 header keywords OR has >= 4 non-numeric column headers right above numeric data rows
    if (kwHits >= 2 || (alphaClusters >= 4 && followingNumericRows >= 1 && clusters.length >= 4)) {
      const score = kwHits * 3 + clusters.length + followingNumericRows * 2;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
  }

  return bestIdx;
}

function splitWordAcrossBoundary(word: OcrWordBox, splitX: number): [OcrWordBox, OcrWordBox] | null {
  const t = word.text;
  const width = word.x1 - word.x0;
  if (width <= 12) return null;

  // Prefer single leading qty digit when remainder has comma grouping: "11,200.00" -> "1" + "1,200.00"
  const commaPriceGlued = t.match(/^(\d)(\d,\d{3}(?:\.\d{2})?)$/);
  if (commaPriceGlued) {
    const leftSideRatio = (splitX - word.x0) / width;
    if (leftSideRatio >= 0.05 && leftSideRatio <= 0.48) {
      return [
        { ...word, text: commaPriceGlued[1], x1: splitX - 1 },
        { ...word, text: commaPriceGlued[2], x0: splitX + 1 },
      ];
    }
  }

  // Case A: 1-2 digit qty glued onto decimal price starting with non-zero digit: "2900.00" -> "2" + "900.00"
  const gluedDec = t.match(/^(\d)([1-9][\d,]*\.\d{2})$/);
  if (gluedDec) {
    const leftSideRatio = (splitX - word.x0) / width;
    if (leftSideRatio >= 0.05 && leftSideRatio <= 0.48) {
      return [
        { ...word, text: gluedDec[1], x1: splitX - 1 },
        { ...word, text: gluedDec[2], x0: splitX + 1 },
      ];
    }
  }

  // Case B: missing decimal point glued after 1 digit qty ("1320000" -> "1" + "3200.00")
  const gluedInt = t.match(/^(\d)([1-9]\d{3,5})$/);
  if (gluedInt && gluedInt[2].endsWith('00')) {
    const leftSideRatio = (splitX - word.x0) / width;
    if (leftSideRatio >= 0.05 && leftSideRatio <= 0.48) {
      const intPart = gluedInt[2].slice(0, -2);
      const fracPart = gluedInt[2].slice(-2);
      return [
        { ...word, text: gluedInt[1], x1: splitX - 1 },
        { ...word, text: `${intPart}.${fracPart}`, x0: splitX + 1 },
      ];
    }
  }

  return null;
}

function buildRowCellsFromColumnSpans(
  words: OcrWordBox[],
  colBounds: Array<{ left: number; right: number; splitAfter?: number }>
): string[] {
  // Split any word spanning across a column boundary between columns
  const expanded: OcrWordBox[] = [];
  for (const w of words) {
    let wasSplit = false;
    for (let c = 0; c < colBounds.length - 1; c++) {
      const splitX = colBounds[c].splitAfter;
      if (splitX !== undefined && w.x0 < splitX - 3 && w.x1 > splitX + 3) {
        const pair = splitWordAcrossBoundary(w, splitX);
        if (pair) {
          expanded.push(pair[0], pair[1]);
          wasSplit = true;
          break;
        }
      }
    }
    if (!wasSplit) expanded.push(w);
  }

  const cells: string[] = Array(colBounds.length).fill('');
  for (const w of expanded) {
    const xCenter = (w.x0 + w.x1) / 2;
    let colIdx = colBounds.findIndex((b) => xCenter >= b.left && xCenter < b.right);
    if (colIdx < 0) colIdx = xCenter < colBounds[0].left ? 0 : colBounds.length - 1;
    cells[colIdx] = cells[colIdx] ? `${cells[colIdx]} ${w.text}`.trim() : w.text;
  }

  return cells.map((c) => c.replace(/\s+/g, ' ').trim());
}

function looksLikeSameCellContinuation(prevRow: VisualRow, curRow: VisualRow): boolean {
  // Multi-line text inside a narrow column (e.g., "Free / Maroon" wrapping onto "Maroon" below)
  if (curRow.words.length > 2) return false;
  const gap = curRow.yCenter - prevRow.yCenter;
  if (gap > prevRow.medianH * 2.1) return false;
  // Continuation line should only occupy 1 column and not look like a new serial item or total
  const curText = rowTextPreview(curRow);
  if (/^\d{1,3}$/.test(curText) || TABLE_STOP_RX.test(curText)) return false;
  return true;
}

export function extractLayoutAndTableFromWords(wordBoxes: OcrWordBox[]): {
  layoutLines: string[];
  tableData: string[][];
} {
  if (!Array.isArray(wordBoxes) || wordBoxes.length === 0) {
    return { layoutLines: [], tableData: [] };
  }

  const { rows, borderXPositions } = groupWordsIntoRows(wordBoxes);
  if (rows.length === 0) return { layoutLines: [], tableData: [] };

  const headerIdx = findHeaderRowIndex(rows);
  if (headerIdx < 0) {
    const layoutLines = rows.map((r) => {
      const clusters = clusterRowWordsByGap(r.words, Math.max(16, r.medianH * 1.6));
      return clusters.map((c) => c.text).join('\t');
    });
    return { layoutLines, tableData: [] };
  }

  const headerRow = rows[headerIdx];
  const headerClusters = clusterRowWordsByGap(headerRow.words, Math.max(10, headerRow.medianH * 0.85));

  // Build column boundaries: snap to detected vertical border "|" glyphs in the gap when present,
  // or guard wide left-aligned text columns near the next column's left edge instead of naive midpoint
  const splitXs: number[] = [];
  for (let idx = 0; idx < headerClusters.length - 1; idx++) {
    const cur = headerClusters[idx];
    const next = headerClusters[idx + 1];
    const gapBorders = borderXPositions.filter((bx) => bx > cur.x1 - 2 && bx < next.x0 + 2);
    if (gapBorders.length > 0) {
      const sortedB = [...gapBorders].sort((a, b) => a - b);
      splitXs.push(sortedB[Math.floor(sortedB.length / 2)]);
    } else if (next.x0 - cur.x1 > 55 && /[a-zA-Z]/.test(cur.text)) {
      // Wide text column (e.g., Item / Particulars): allow multi-word names up to near next column
      splitXs.push(next.x0 - 10);
    } else {
      splitXs.push((cur.x1 + next.x0) / 2);
    }
  }

  const colBounds: Array<{ left: number; right: number; splitAfter?: number }> = headerClusters.map((_c, idx) => ({
    left: idx === 0 ? -Infinity : splitXs[idx - 1],
    right: idx === headerClusters.length - 1 ? Infinity : splitXs[idx],
    splitAfter: idx < headerClusters.length - 1 ? splitXs[idx] : undefined,
  }));

  // Refine header strings (include tight stacked subheader line right below if it has no numbers, e.g. "value ₹")
  let dataStartIdx = headerIdx + 1;
  const headerCells = headerClusters.map((c) => c.text);
  if (dataStartIdx < rows.length) {
    const maybeSubHeader = rows[dataStartIdx];
    const subPreview = rowTextPreview(maybeSubHeader);
    if (
      maybeSubHeader.yCenter - headerRow.yCenter <= headerRow.medianH * 2.0 &&
      maybeSubHeader.words.length <= headerClusters.length &&
      !/\d/.test(subPreview) &&
      !isNumericLookingRow(maybeSubHeader) &&
      !/^[a-zA-Z0-9].{15,}/.test(subPreview)
    ) {
      const subCells = buildRowCellsFromColumnSpans(maybeSubHeader.words, colBounds);
      for (let c = 0; c < headerCells.length; c++) {
        if (subCells[c]) headerCells[c] = `${headerCells[c]} ${subCells[c]}`.trim();
      }
      dataStartIdx++;
    }
  }

  // Collect table rows until summary/footer
  const tableDataRows: string[][] = [];
  for (let r = dataStartIdx; r < rows.length; r++) {
    const row = rows[r];
    if (row.page !== headerRow.page && r > dataStartIdx + 2) {
      // Stop if crossed into unrelated next page unless header repeats
    }
    const preview = rowTextPreview(row);
    if (!preview) continue;
    if (TABLE_STOP_RX.test(preview)) break;

    // Check if this is a wrapped continuation inside one column of the previous row
    if (tableDataRows.length > 0 && looksLikeSameCellContinuation(rows[r - 1], row)) {
      const contCells = buildRowCellsFromColumnSpans(row.words, colBounds);
      const nonEmptyIndices = contCells.map((v, idx) => (v ? idx : -1)).filter((idx) => idx >= 0);
      if (nonEmptyIndices.length === 1) {
        const cIdx = nonEmptyIndices[0];
        const prevRowCells = tableDataRows[tableDataRows.length - 1];
        prevRowCells[cIdx] = prevRowCells[cIdx] ? `${prevRowCells[cIdx]} ${contCells[cIdx]}` : contCells[cIdx];
        continue;
      }
    }

    const cells = buildRowCellsFromColumnSpans(row.words, colBounds);
    // Drop blank numbered rows like "5 | | | ..."
    const nonEmptyCount = cells.filter(Boolean).length;
    if (nonEmptyCount === 1 && /^\d{1,3}$/.test(cells.find(Boolean) || '')) continue;
    if (nonEmptyCount >= 2) {
      tableDataRows.push(cells);
    }
  }

  // Build layout lines: rows before header + table rows (tab-separated) + rows after table
  const layoutLines: string[] = [];
  for (let i = 0; i < headerIdx; i++) {
    const clusters = clusterRowWordsByGap(rows[i].words, Math.max(16, rows[i].medianH * 1.6));
    const line = clusters.map((c) => c.text).join('\t').trim();
    if (line) layoutLines.push(line);
  }
  layoutLines.push(headerCells.join('\t'));
  for (const rowCells of tableDataRows) {
    layoutLines.push(rowCells.join('\t'));
  }

  const tableEndY = rows[rows.length - 1]?.yCenter ?? 0;
  for (let i = dataStartIdx; i < rows.length; i++) {
    const preview = rowTextPreview(rows[i]);
    if (TABLE_STOP_RX.test(preview) || rows[i].yCenter > tableEndY) {
      for (let j = i; j < rows.length; j++) {
        const clusters = clusterRowWordsByGap(rows[j].words, Math.max(16, rows[j].medianH * 1.6));
        const line = clusters.map((c) => c.text).join('\t').trim();
        if (line) layoutLines.push(line);
      }
      break;
    }
  }

  const tableData = tableDataRows.length > 0 ? [headerCells, ...tableDataRows] : [];
  return { layoutLines, tableData };
}
