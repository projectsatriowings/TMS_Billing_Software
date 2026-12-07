import React, { useState, useRef, useEffect } from 'react';
import {
  scanPurchaseInvoiceOcr,
  type PurchaseInvoiceOcrResult,
  type PurchaseInvoiceOcrItem,
  type Party,
  type Item,
} from '../../api';
import { UploadCloud, Camera, Check, X, AlertTriangle, FileText } from 'lucide-react';
import './PurchaseBentoModal.css';

interface Props {
  suppliers: Party[];
  catalogItems: Item[];
  onClose: () => void;
  onApplyOcr: (result: PurchaseInvoiceOcrResult) => void;
}

export const PurchaseInvoiceOcrModal: React.FC<Props> = ({
  suppliers,
  catalogItems,
  onClose,
  onApplyOcr,
}) => {
  const [step, setStep] = useState<'upload' | 'camera' | 'scanning' | 'review'>('upload');
  const [isDragging, setIsDragging] = useState(false);
  const [fileName, setFileName] = useState('');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewMime, setPreviewMime] = useState<string>('');
  const [showRawText, setShowRawText] = useState(false);
  const [error, setError] = useState('');
  const [ocrResult, setOcrResult] = useState<PurchaseInvoiceOcrResult | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const stopCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  };

  useEffect(() => {
    return () => stopCamera();
  }, []);

  const processDataUrl = async (dataUrl: string, name: string, mime?: string) => {
    setError('');
    setFileName(name);
    setPreviewUrl(dataUrl);
    setPreviewMime(mime || (dataUrl.startsWith('data:application/pdf') ? 'application/pdf' : 'image/jpeg'));
    setStep('scanning');

    try {
      const res = await scanPurchaseInvoiceOcr({
        fileName: name,
        fileData: dataUrl,
        mimeType: mime,
      });
      setOcrResult(res.ocr);
      setStep('review');
    } catch (err: any) {
      setError(err?.message || 'OCR extraction failed.');
      setStep('upload');
    }
  };

  const handleFileSelected = async (file: File | null) => {
    if (!file) return;
    setError('');
    if (file.size > 10 * 1024 * 1024) {
      setError('File exceeds 10 MB maximum upload limit.');
      return;
    }

    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Failed to read selected file.'));
      reader.readAsDataURL(file);
    });

    await processDataUrl(dataUrl, file.name, file.type || undefined);
  };

  const startCamera = async () => {
    setError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      streamRef.current = stream;
      setStep('camera');
      setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch(() => {});
        }
      }, 60);
    } catch {
      // Fallback to native file camera capture input if getUserMedia is unavailable
      fileInputRef.current?.click();
    }
  };

  const capturePhoto = async () => {
    const video = videoRef.current;
    if (!video) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth || 1280;
    canvas.height = video.videoHeight || 960;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
      stopCamera();
      await processDataUrl(dataUrl, `camera_bill_${Date.now()}.jpg`, 'image/jpeg');
    }
  };

  const updateItem = (idx: number, patch: Partial<PurchaseInvoiceOcrItem>) => {
    setOcrResult((prev) => {
      if (!prev) return prev;
      const items = [...prev.items];
      items[idx] = { ...items[idx], ...patch };
      return { ...prev, items };
    });
  };

  const removeItem = (idx: number) => {
    setOcrResult((prev) => {
      if (!prev) return prev;
      return { ...prev, items: prev.items.filter((_, i) => i !== idx) };
    });
  };

  return (
    <div className="pbm-modal-overlay">
      <div className="pbm-modal-container pbm-ocr-container">
        {/* Header */}
        <div className="pbm-header">
          <div className="pbm-header-left">
            <div className="pbm-header-icon-box">
              <Camera size={20} />
            </div>
            <div>
              <h3 className="pbm-header-title">Scan Purchase Invoice (Google Cloud Vision OCR)</h3>
              <div className="pbm-header-sub">
                Upload or capture a supplier bill (JPG, PNG, PDF up to 10 MB) and review before saving
              </div>
            </div>
          </div>
          <button
            type="button"
            className="pbm-btn-close"
            onClick={() => {
              stopCamera();
              onClose();
            }}
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="pbm-body">
          {error && (
            <div style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c', padding: '0.75rem 1rem', borderRadius: '12px', fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <AlertTriangle size={16} />
              <span>{error}</span>
            </div>
          )}

          {step === 'upload' && (
            <div
              className={`pbm-ocr-dropzone ${isDragging ? 'dragging' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                handleFileSelected(e.dataTransfer.files?.[0] ?? null);
              }}
              onClick={() => fileInputRef.current?.click()}
            >
              <UploadCloud size={42} color="#6d4aff" />
              <h4 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800 }}>Drop Supplier Bill Image or PDF Here</h4>
              <p style={{ margin: 0, fontSize: '0.84rem', color: '#64748b' }}>
                Supports JPEG, PNG, WEBP, and multi-page PDF documents (max 10 MB)
              </p>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp,application/pdf"
                capture="environment"
                style={{ display: 'none' }}
                onChange={(e) => handleFileSelected(e.target.files?.[0] ?? null)}
              />
              <div style={{ display: 'flex', justifyContent: 'center', gap: '0.75rem', flexWrap: 'wrap' }} onClick={(e) => e.stopPropagation()}>
                <button type="button" className="pbm-btn-primary" style={{ padding: '0.55rem 1.1rem', fontSize: '0.84rem' }} onClick={() => fileInputRef.current?.click()}>
                  <FileText size={15} /> Select File / PDF
                </button>
                <button type="button" className="btn btn-secondary" onClick={startCamera}>
                  <Camera size={15} /> Live Camera Capture
                </button>
              </div>
            </div>
          )}

          {step === 'camera' && (
            <div className="pbm-ocr-camera-box">
              <video ref={videoRef} className="pbm-ocr-camera-video" playsInline muted />
              <div style={{ display: 'flex', gap: '0.75rem' }}>
                <button type="button" className="pbm-btn-primary" style={{ padding: '0.55rem 1.25rem' }} onClick={capturePhoto}>
                  <Camera size={15} /> Capture &amp; Scan
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    stopCamera();
                    setStep('upload');
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {step === 'scanning' && (
            <div className="pbm-ocr-processing">
              <div className="pbm-ocr-spinner" />
              <div style={{ fontSize: '1.02rem', fontWeight: 800, color: '#0f172a' }}>Extracting Invoice via Google Cloud Vision...</div>
              <div style={{ fontSize: '0.84rem', color: '#64748b' }}>
                Scanning {fileName} and matching suppliers &amp; catalog SKUs
              </div>
            </div>
          )}

          {step === 'review' && ocrResult && (
            <div className="pbm-ocr-review-layout">
              {/* Left Sticky Preview Pane */}
              <div className="pbm-ocr-preview-pane">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: '0.85rem' }}>Uploaded Document</strong>
                  <span style={{ fontSize: '0.72rem', color: '#64748b' }}>{ocrResult.pages} page(s)</span>
                </div>
                {previewUrl && (
                  <div className="pbm-ocr-preview-frame">
                    {previewMime === 'application/pdf' ? (
                      <iframe src={previewUrl} title="Invoice Preview" />
                    ) : (
                      <img src={previewUrl} alt="Invoice Preview" />
                    )}
                  </div>
                )}
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ fontSize: '0.76rem' }}
                  onClick={() => setShowRawText((v) => !v)}
                >
                  {showRawText ? 'Hide Raw OCR Text' : 'Show Raw OCR Text'}
                </button>
                {showRawText && <pre className="pbm-ocr-raw-text">{ocrResult.rawText}</pre>}
              </div>

              {/* Right Review & Edit Pane */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                {ocrResult.warnings.length > 0 && (
                  <div style={{ background: '#fffbeb', border: '1px solid #fde68a', color: '#92400e', padding: '0.75rem 1rem', borderRadius: '12px', fontSize: '0.8rem' }}>
                    {ocrResult.warnings.map((w, i) => <div key={i}>• {w}</div>)}
                  </div>
                )}

                <div className="pbm-bento-tile">
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))', gap: '0.75rem' }}>
                    <div>
                      <label className="field-label">Matched Supplier</label>
                      <select
                        className="form-input"
                        style={{ width: '100%' }}
                        value={ocrResult.supplier.matchedSupplierId || ''}
                        onChange={(e) => {
                          const sup = suppliers.find((s) => s.id === e.target.value);
                          setOcrResult((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  supplier: {
                                    ...prev.supplier,
                                    matchedSupplierId: sup?.id ?? null,
                                    matchedSupplierName: sup?.name ?? null,
                                  },
                                }
                              : prev
                          );
                        }}
                      >
                        <option value="">-- Select Supplier ({ocrResult.supplier.extractedName || 'Unknown'}) --</option>
                        {suppliers.map((s) => (
                          <option key={s.id} value={s.id}>{s.name} {s.gstin ? `(${s.gstin})` : ''}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="field-label">Supplier Invoice #</label>
                      <input
                        type="text"
                        className="form-input"
                        style={{ width: '100%' }}
                        value={ocrResult.invoice.invoiceNumber}
                        onChange={(e) =>
                          setOcrResult((prev) => prev ? { ...prev, invoice: { ...prev.invoice, invoiceNumber: e.target.value } } : prev)
                        }
                      />
                    </div>
                    <div>
                      <label className="field-label">Invoice Date</label>
                      <input
                        type="date"
                        className="form-input"
                        style={{ width: '100%' }}
                        value={ocrResult.invoice.invoiceDate}
                        onChange={(e) =>
                          setOcrResult((prev) => prev ? { ...prev, invoice: { ...prev.invoice, invoiceDate: e.target.value } } : prev)
                        }
                      />
                    </div>
                    <div>
                      <label className="field-label">Other Charges (₹)</label>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        className="form-input"
                        style={{ width: '100%' }}
                        value={ocrResult.invoice.otherChargesRupees}
                        onChange={(e) =>
                          setOcrResult((prev) => prev ? { ...prev, invoice: { ...prev.invoice, otherChargesRupees: Number(e.target.value || 0) } } : prev)
                        }
                      />
                    </div>
                  </div>
                </div>

                <div className="pbm-bento-tile" style={{ overflowX: 'auto' }}>
                  <table className="data-table" style={{ width: '100%' }}>
                    <thead>
                      <tr>
                        <th>Extracted Item</th>
                        <th>Catalog Match</th>
                        <th>Qty</th>
                        <th>Cost (₹)</th>
                        <th>Discount (₹)</th>
                        <th>GST %</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {ocrResult.items.map((item, idx) => {
                        const isMatched = Boolean(item.matchedItemId);
                        return (
                          <tr key={idx}>
                            <td>
                              <input
                                type="text"
                                className={`form-input ${!isMatched ? 'pbm-ocr-uncertain' : ''}`}
                                style={{ width: '175px' }}
                                value={item.name}
                                onChange={(e) => updateItem(idx, { name: e.target.value })}
                              />
                              <div style={{ marginTop: '4px' }}>
                                {isMatched ? (
                                  <span className="pbm-ocr-matched-badge">✓ Matched</span>
                                ) : (
                                  <span className="pbm-ocr-uncertain-badge">Review Match</span>
                                )}
                              </div>
                            </td>
                            <td>
                              <select
                                className="form-input"
                                style={{ width: '180px' }}
                                value={item.matchedItemId || ''}
                                onChange={(e) => {
                                  const cat = catalogItems.find((c) => c.id === e.target.value);
                                  updateItem(idx, {
                                    matchedItemId: cat?.id ?? null,
                                    matchedItemName: cat?.name ?? null,
                                    sku: cat?.sku ?? null,
                                    trackBatch: Boolean((cat as any)?.trackBatch),
                                  });
                                }}
                              >
                                <option value="">-- Unmatched --</option>
                                {catalogItems.map((c) => (
                                  <option key={c.id} value={c.id}>{c.name} {c.sku ? `(${c.sku})` : ''}</option>
                                ))}
                              </select>
                            </td>
                            <td>
                              <input
                                type="number"
                                min="0.001"
                                step="any"
                                className="form-input"
                                style={{ width: '72px' }}
                                value={item.qty}
                                onChange={(e) => updateItem(idx, { qty: Math.max(0, Number(e.target.value || 0)) })}
                              />
                            </td>
                            <td>
                              <input
                                type="number"
                                min="0"
                                step="0.01"
                                className="form-input"
                                style={{ width: '84px' }}
                                value={item.costRupees}
                                onChange={(e) => updateItem(idx, { costRupees: Math.max(0, Number(e.target.value || 0)) })}
                              />
                            </td>
                            <td>
                              <input
                                type="number"
                                min="0"
                                step="0.01"
                                className="form-input"
                                style={{ width: '74px' }}
                                value={item.discountRupees}
                                onChange={(e) => updateItem(idx, { discountRupees: Math.max(0, Number(e.target.value || 0)) })}
                              />
                            </td>
                            <td>
                              <input
                                type="number"
                                min="0"
                                step="1"
                                className="form-input"
                                style={{ width: '64px' }}
                                value={Math.round(item.taxRateBp / 100)}
                                onChange={(e) => updateItem(idx, { taxRateBp: Math.max(0, Number(e.target.value || 0) * 100) })}
                              />
                            </td>
                            <td>
                              <button type="button" className="btn btn-secondary" style={{ padding: '4px 8px', color: '#b91c1c' }} onClick={() => removeItem(idx)}>
                                <X size={13} />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div style={{ padding: '0.85rem 1.35rem', borderTop: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0, background: '#ffffff' }}>
          <div style={{ fontSize: '0.76rem', color: '#64748b' }}>
            {ocrResult ? `${ocrResult.pages} page(s) • ${ocrResult.items.length} item(s) • Provider: Google Vision` : 'Review extracted data before applying to purchase form'}
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            {step === 'review' && (
              <button type="button" className="btn btn-secondary" onClick={() => { setOcrResult(null); setPreviewUrl(null); setStep('upload'); }}>
                Scan Another File
              </button>
            )}
            <button type="button" className="btn btn-secondary" onClick={() => { stopCamera(); onClose(); }}>Cancel</button>
            {step === 'review' && ocrResult && (
              <button
                type="button"
                className="pbm-btn-primary"
                style={{ padding: '0.5rem 1.15rem', fontSize: '0.84rem' }}
                onClick={() => onApplyOcr(ocrResult)}
              >
                <Check size={15} /> Apply to Purchase Entry
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
