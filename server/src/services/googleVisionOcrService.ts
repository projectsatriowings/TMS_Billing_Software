import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vision from '@google-cloud/vision';
import { PDFParse } from 'pdf-parse';
import { env } from '../env.ts';
import { bad, HttpError } from '../http.ts';
import { extractLayoutAndTableFromWords, type OcrWordBox } from './ocrTableExtractor.ts';

const { ImageAnnotatorClient } = vision;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const MAX_OCR_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
const VISION_TIMEOUT_MS = 35_000;
const VISION_SYNC_PDF_PAGE_BATCH = 5;
const DEFAULT_MAX_PDF_PAGES = 15;
const OCR_CACHE_TTL_MS = 5 * 60 * 1000;
const OCR_CACHE_MAX_ENTRIES = 40;

export interface OcrDocumentInput {
  buffer: Buffer;
  fileName?: string;
  mimeType?: string;
  languageHints?: string[];
  cacheScope?: string;
  maxPdfPages?: number;
}

export interface OcrExtractionResult {
  rawText: string;
  layoutLines: string[];
  tableData?: string[][];
  pages: number;
  confidence: number | null;
  provider: 'google_vision';
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf';
  deduplicated?: boolean;
}

const ocrCache = new Map<string, { result: OcrExtractionResult; ts: number }>();
let cachedClient: { client: InstanceType<typeof ImageAnnotatorClient>; keyPath: string; mtimeMs: number } | null = null;

export function resolveGoogleCredentialsPath(): string | null {
  const configured = (env.googleApplicationCredentials || process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
  if (!configured) return null;

  const candidates = path.isAbsolute(configured)
    ? [configured]
    : [
        path.resolve(process.cwd(), configured),
        path.resolve(__dirname, '../../../', configured),
        path.resolve(__dirname, '../../', configured),
        path.resolve(__dirname, '../', configured),
      ];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {}
  }
  return configured; // Return unresolved path so caller reports explicit invalid credentials error
}

function getVisionClient(): InstanceType<typeof ImageAnnotatorClient> {
  const keyPath = resolveGoogleCredentialsPath();
  if (!keyPath) {
    throw new HttpError(
      503,
      'OCR_NOT_CONFIGURED',
      'Google Cloud Vision OCR is not configured. Set GOOGLE_APPLICATION_CREDENTIALS in .env.'
    );
  }
  if (!fs.existsSync(keyPath)) {
    throw new HttpError(
      503,
      'OCR_INVALID_CREDENTIALS',
      `Google Vision service account key file not found at "${keyPath}".`
    );
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(keyPath);
    const raw = fs.readFileSync(keyPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed.client_email || !parsed.private_key) {
      throw new Error('Missing client_email or private_key');
    }
    const pk = String(parsed.private_key);
    if (
      parsed.project_id === 'your-gcp-project-id' ||
      pk.includes('...') ||
      !pk.includes('-----BEGIN')
    ) {
      throw new Error('Service account key contains template placeholder values; paste a valid GCP JSON key');
    }
  } catch (err: any) {
    throw new HttpError(
      503,
      'OCR_INVALID_CREDENTIALS',
      `Invalid Google Vision service account JSON at "${keyPath}": ${err?.message || 'malformed JSON'}`
    );
  }

  if (cachedClient && cachedClient.keyPath === keyPath && cachedClient.mtimeMs === stat.mtimeMs) {
    return cachedClient.client;
  }

  const client = new ImageAnnotatorClient({ keyFilename: keyPath });
  cachedClient = { client, keyPath, mtimeMs: stat.mtimeMs };
  return client;
}

export function decodeBase64Upload(fileData: string): Buffer {
  const trimmed = (fileData || '').trim();
  if (!trimmed) throw bad('Invoice file data is required.', 'VALIDATION', { field: 'fileData' });
  const cleanBase64 = trimmed.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  if (!cleanBase64 || !/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
    throw bad('Invalid base64 file payload.', 'INVALID_FILE_DATA');
  }
  const buffer = Buffer.from(cleanBase64, 'base64');
  if (buffer.byteLength === 0) throw bad('Uploaded invoice file is empty.', 'EMPTY_FILE');
  return buffer;
}

export function validateOcrFile(
  buffer: Buffer,
  fileName?: string,
  declaredMime?: string
): 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf' {
  if (!buffer || buffer.byteLength === 0) {
    throw bad('Uploaded invoice file is empty.', 'EMPTY_FILE');
  }
  if (buffer.byteLength > MAX_OCR_FILE_BYTES) {
    throw bad('Invoice file exceeds the 10 MB maximum size limit.', 'FILE_TOO_LARGE');
  }

  // Magic-byte inspection
  const isPdf = buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  const isPng =
    buffer.byteLength >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  const isJpeg = buffer.byteLength >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isWebp =
    buffer.byteLength >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP';

  if (isPdf) return 'application/pdf';
  if (isPng) return 'image/png';
  if (isJpeg) return 'image/jpeg';
  if (isWebp) return 'image/webp';

  const ext = (fileName || '').toLowerCase();
  const mime = (declaredMime || '').toLowerCase();
  if (mime === 'application/pdf' || ext.endsWith('.pdf')) {
    throw bad('File claims to be PDF but does not have valid PDF headers.', 'INVALID_FILE_TYPE');
  }
  if (mime === 'image/png' || ext.endsWith('.png')) {
    throw bad('File claims to be PNG but does not have valid PNG headers.', 'INVALID_FILE_TYPE');
  }
  if (mime === 'image/jpeg' || mime === 'image/jpg' || ext.endsWith('.jpg') || ext.endsWith('.jpeg')) {
    throw bad('File claims to be JPEG but does not have valid JPEG headers.', 'INVALID_FILE_TYPE');
  }
  if (mime === 'image/webp' || ext.endsWith('.webp')) {
    throw bad('File claims to be WEBP but does not have valid WEBP headers.', 'INVALID_FILE_TYPE');
  }

  throw bad('Unsupported file format. Only JPEG, PNG, WEBP, and PDF files are supported for OCR.', 'UNSUPPORTED_FILE_TYPE');
}

function getCachedOcr(cacheKey: string): OcrExtractionResult | null {
  const entry = ocrCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() - entry.ts > OCR_CACHE_TTL_MS) {
    ocrCache.delete(cacheKey);
    return null;
  }
  return { ...entry.result, deduplicated: true };
}

function setCachedOcr(cacheKey: string, result: OcrExtractionResult) {
  if (ocrCache.size >= OCR_CACHE_MAX_ENTRIES) {
    const oldestKey = ocrCache.keys().next().value;
    if (oldestKey) ocrCache.delete(oldestKey);
  }
  ocrCache.set(cacheKey, { result, ts: Date.now() });
}

function mapVisionError(err: any): HttpError {
  const msg = String(err?.message || err || 'Google Vision OCR failed');
  const code = Number(err?.code ?? 0);
  if (code === 7 || code === 16 || /permission|credential|unauthenticated|api key/i.test(msg)) {
    return new HttpError(503, 'OCR_INVALID_CREDENTIALS', `Google Vision authentication error: ${msg}`);
  }
  if (code === 4 || /deadline|timeout/i.test(msg)) {
    return new HttpError(504, 'OCR_TIMEOUT', 'Google Vision OCR timed out. Try a smaller or clearer file.');
  }
  return new HttpError(502, 'OCR_PROVIDER_ERROR', `Google Vision error: ${msg}`);
}

function buildLayoutLinesFromVisionPages(visionPages: any[]): {
  layoutLines: string[];
  tableData: string[][];
  avgConfidence: number | null;
} {
  const wordBoxes: OcrWordBox[] = [];
  let confSum = 0;
  let confCount = 0;

  for (let pageIdx = 0; pageIdx < visionPages.length; pageIdx++) {
    const page = visionPages[pageIdx];
    if (typeof page?.confidence === 'number') {
      confSum += page.confidence;
      confCount++;
    }
    const pageWidth = Number(page?.width || 1000);
    const pageHeight = Number(page?.height || 1000);

    for (const block of page?.blocks ?? []) {
      for (const para of block?.paragraphs ?? []) {
        for (const word of para?.words ?? []) {
          const text = (word?.symbols ?? []).map((s: any) => s?.text ?? '').join('');
          if (!text) continue;
          const wordConf = typeof word?.confidence === 'number' ? word.confidence : null;
          if (wordConf !== null) {
            confSum += wordConf;
            confCount++;
          }
          const verts = word?.boundingBox?.vertices ?? [];
          const normVerts = word?.boundingBox?.normalizedVertices ?? [];
          let xs: number[] = [];
          let ys: number[] = [];
          if (verts.length > 0) {
            xs = verts.map((v: any) => Number(v?.x ?? 0));
            ys = verts.map((v: any) => Number(v?.y ?? 0));
          } else if (normVerts.length > 0) {
            xs = normVerts.map((v: any) => Number(v?.x ?? 0) * pageWidth);
            ys = normVerts.map((v: any) => Number(v?.y ?? 0) * pageHeight);
          }
          if (xs.length === 0 || ys.length === 0) continue;
          const minX = Math.min(...xs);
          const maxX = Math.max(...xs);
          const minY = Math.min(...ys);
          const maxY = Math.max(...ys);
          wordBoxes.push({
            text,
            x0: minX,
            x1: Math.max(minX + 1, maxX),
            y0: minY,
            y1: Math.max(minY + 1, maxY),
            page: pageIdx + 1,
            confidence: wordConf,
          });
        }
      }
    }
  }

  const { layoutLines, tableData } = extractLayoutAndTableFromWords(wordBoxes);

  return {
    layoutLines,
    tableData,
    avgConfidence: confCount > 0 ? Math.round((confSum / confCount) * 1000) / 1000 : null,
  };
}

export async function extractTextWithGoogleVision(input: OcrDocumentInput): Promise<OcrExtractionResult> {
  const mimeType = validateOcrFile(input.buffer, input.fileName, input.mimeType);
  const client = getVisionClient();

  const fileHash = crypto.createHash('sha256').update(input.buffer).digest('hex');
  const cacheKey = `${input.cacheScope || 'global'}:${mimeType}:${fileHash}`;
  const cached = getCachedOcr(cacheKey);
  if (cached) return cached;

  const languageHints = input.languageHints?.length ? input.languageHints : ['en'];
  let rawText = '';
  let layoutLines: string[] = [];
  let tableData: string[][] = [];
  let pagesCount = 1;
  let avgConfidence: number | null = null;

  try {
    if (mimeType === 'application/pdf') {
      const maxPages = Math.min(Math.max(input.maxPdfPages ?? DEFAULT_MAX_PDF_PAGES, 1), 25);
      let knownTotalPages: number | null = null;
      let pdfParser: PDFParse | null = null;
      try {
        pdfParser = new PDFParse({ data: input.buffer });
        const info = await pdfParser.getText();
        if (info?.total && info.total > 0) knownTotalPages = info.total;
      } catch {
        // Ignore PDF pre-check errors; Vision will handle pages
      } finally {
        if (pdfParser) {
          try { await pdfParser.destroy(); } catch {}
        }
      }

      const pagesToScan = knownTotalPages ? Math.min(knownTotalPages, maxPages) : Math.min(5, maxPages);
      const textChunks: string[] = [];
      const visionPages: any[] = [];

      for (let start = 1; start <= pagesToScan; start += VISION_SYNC_PDF_PAGE_BATCH) {
        const end = Math.min(start + VISION_SYNC_PDF_PAGE_BATCH - 1, pagesToScan);
        const batchPages = Array.from({ length: end - start + 1 }, (_, i) => start + i);
        const [batchRes] = await client.batchAnnotateFiles(
          {
            requests: [
              {
                inputConfig: { content: input.buffer, mimeType: 'application/pdf' },
                features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
                pages: batchPages,
                imageContext: { languageHints },
              },
            ],
          },
          { timeout: VISION_TIMEOUT_MS }
        );
        const fileResp = batchRes?.responses?.[0];
        if (fileResp?.error) throw mapVisionError(fileResp.error);
        const pageResponses: any[] = Array.isArray(fileResp?.responses) ? fileResp.responses : [];
        pagesCount = fileResp?.totalPages ? Number(fileResp.totalPages) : Math.max(pagesCount, pageResponses.length);
        for (const pageResp of pageResponses) {
          if (pageResp?.error) continue;
          const pageText = (pageResp?.fullTextAnnotation?.text || '').trim();
          if (pageText) textChunks.push(pageText);
          if (Array.isArray(pageResp?.fullTextAnnotation?.pages)) {
            visionPages.push(...pageResp.fullTextAnnotation.pages);
          }
        }
      }

      rawText = textChunks.join('\n').trim();
      const layout = buildLayoutLinesFromVisionPages(visionPages);
      layoutLines = layout.layoutLines;
      tableData = layout.tableData;
      avgConfidence = layout.avgConfidence;
    } else {
      const [imgResp] = await (client as any).documentTextDetection(
        {
          image: { content: input.buffer },
          imageContext: { languageHints },
        },
        { timeout: VISION_TIMEOUT_MS }
      );
      if (imgResp?.error) throw mapVisionError(imgResp.error);
      rawText = (imgResp?.fullTextAnnotation?.text || imgResp?.textAnnotations?.[0]?.description || '').trim();
      const visionPages = Array.isArray(imgResp?.fullTextAnnotation?.pages) ? imgResp.fullTextAnnotation.pages : [];
      pagesCount = Math.max(1, visionPages.length || 1);
      const layout = buildLayoutLinesFromVisionPages(visionPages);
      layoutLines = layout.layoutLines;
      tableData = layout.tableData;
      avgConfidence = layout.avgConfidence;
    }
  } catch (err: any) {
    if (err instanceof HttpError) throw err;
    throw mapVisionError(err);
  }

  if (!rawText) {
    throw bad('No readable text was detected in this invoice.', 'OCR_EMPTY');
  }
  if (layoutLines.length === 0) {
    layoutLines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  }

  const result: OcrExtractionResult = {
    rawText,
    layoutLines,
    tableData: tableData.length > 0 ? tableData : undefined,
    pages: pagesCount,
    confidence: avgConfidence,
    provider: 'google_vision',
    mimeType,
  };
  setCachedOcr(cacheKey, result);
  return result;
}
