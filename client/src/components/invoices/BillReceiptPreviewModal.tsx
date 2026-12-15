import React, { useState, useEffect, useRef } from 'react';
import { withAuthToken, getToken, getActiveBranchScope, downloadInvoicePdf, triggerBlobDownload, type Invoice } from '../../api.ts';

export interface BillReceiptPreviewModalProps {
  invoiceId: string | null;
  onClose: () => void;
  invoices?: Invoice[];
  onToast?: (message: string, type?: 'success' | 'error' | 'info') => void;
}

export const BillReceiptPreviewModal: React.FC<BillReceiptPreviewModalProps> = ({
  invoiceId,
  onClose,
  invoices = [],
  onToast,
}) => {
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [receiptHtml, setReceiptHtml] = useState<string | null>(null);
  const [isPrinting, setIsPrinting] = useState<boolean>(false);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const targetInv = invoices.find((i) => i.id === invoiceId);
  const isCreditNote = Boolean(
    targetInv?.kind === 'credit_note' || (invoiceId && invoiceId.startsWith('cn_'))
  );
  const isWholesale = (targetInv?.invoiceType || (targetInv as any)?.invoice_type) === 'wholesale';
  const billNumber = targetInv?.number || (isCreditNote ? 'Credit Note' : 'Invoice');

  const previewPath = withAuthToken(
    isCreditNote
      ? `/api/credit-notes/${invoiceId}/print?paper=thermal80`
      : isWholesale
        ? `/api/invoices/${invoiceId}/print?paper=wholesale_a4`
        : `/api/invoices/${invoiceId}/print?paper=thermal80`
  );

  const printPath = withAuthToken(
    isCreditNote
      ? `/api/credit-notes/${invoiceId}/print?paper=thermal80&autoprint=true`
      : isWholesale
        ? `/api/invoices/${invoiceId}/print?paper=wholesale_a4&autoprint=true`
        : `/api/invoices/${invoiceId}/print?paper=thermal80&autoprint=true`
  );

  const fetchReceipt = async () => {
    if (!invoiceId) return;
    setLoading(true);
    setError(null);
    try {
      const token = getToken();
      const activeBranch = getActiveBranchScope();
      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;
      if (activeBranch && activeBranch !== 'all') headers['x-branch-id'] = activeBranch;

      const url = withAuthToken(previewPath);
      const res = await fetch(url, { headers });
      if (!res.ok) {
        let errMsg = `Failed to load receipt (HTTP ${res.status})`;
        try {
          const body = await res.json();
          errMsg = body.error?.message || body.message || errMsg;
        } catch {
          // not json
        }
        throw new Error(errMsg);
      }
      const html = await res.text();
      setReceiptHtml(html);
    } catch (err: any) {
      console.error('Failed to fetch receipt preview:', err);
      setError(err.message || 'Unable to load receipt preview. Please check your connection.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (invoiceId) {
      fetchReceipt();
    } else {
      setReceiptHtml(null);
      setError(null);
      setLoading(false);
    }
  }, [invoiceId]);

  // Handle escape key
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  if (!invoiceId) return null;

  const handlePrint = () => {
    try {
      if (iframeRef.current && iframeRef.current.contentWindow) {
        iframeRef.current.contentWindow.focus();
        iframeRef.current.contentWindow.print();
      } else {
        window.open(withAuthToken(printPath), '_blank');
      }
    } catch {
      window.open(withAuthToken(printPath), '_blank');
    }
  };

  const handleDownloadPdf = async () => {
    if (!invoiceId) return;
    try {
      setIsPrinting(true);
      const blob = await downloadInvoicePdf(invoiceId, isWholesale ? 'wholesale_a4' : 'thermal80');
      triggerBlobDownload(blob, `${isWholesale ? 'Wholesale_Invoice' : 'Invoice'}_${targetInv?.number || invoiceId}.pdf`);
      if (onToast) onToast('PDF downloaded successfully', 'success');
    } catch (err: any) {
      if (onToast) onToast(err.message || 'Failed to download PDF', 'error');
    } finally {
      setIsPrinting(false);
    }
  };

  return (
    <div
      className="modal-overlay"
      style={{
        zIndex: 1000020,
        backgroundColor: 'rgba(15, 23, 42, 0.75)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '1rem',
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="modal-content"
        style={{
          maxWidth: isWholesale ? '940px' : '480px',
          width: '95%',
          maxHeight: '92vh',
          display: 'flex',
          flexDirection: 'column',
          background: '#ffffff',
          borderRadius: '16px',
          boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.35)',
          overflow: 'hidden',
          padding: 0,
          position: 'relative',
        }}
      >
        {/* Modal Header */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            padding: '1rem 1.25rem',
            borderBottom: '1px solid #e2e8f0',
            background: '#f8fafc',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span style={{ fontSize: '1.25rem' }}>
              {isCreditNote ? '↩️' : isWholesale ? '📑' : '🧾'}
            </span>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700, color: '#0f172a' }}>
                {isCreditNote
                  ? `Credit Note Preview: ${billNumber}`
                  : isWholesale
                    ? `Wholesale Tax Invoice: ${billNumber}`
                    : `Retail Thermal Receipt: ${billNumber}`}
              </h3>
              <p style={{ margin: '1px 0 0 0', fontSize: '0.78rem', color: '#64748b' }}>
                {isCreditNote
                  ? 'Official return & credit note voucher'
                  : isWholesale
                    ? 'Standard A4 GST tax invoice with full tax breakup'
                    : 'Customer thermal bill preview (80mm/58mm)'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{
              background: 'none',
              border: 'none',
              fontSize: '1.25rem',
              cursor: 'pointer',
              color: '#64748b',
              padding: '4px 8px',
              borderRadius: '6px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
            title="Close"
          >
            ✕
          </button>
        </div>

        {/* Modal Body */}
        <div
          style={{
            flex: 1,
            overflowY: 'auto',
            background: '#e2e8f0',
            padding: '1rem',
            minHeight: '380px',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: loading || error ? 'center' : 'flex-start',
          }}
        >
          {loading && (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '12px',
                padding: '3rem 1rem',
                color: '#475569',
              }}
            >
              <div
                style={{
                  width: '38px',
                  height: '38px',
                  border: '3px solid #cbd5e1',
                  borderTopColor: '#2563eb',
                  borderRadius: '50%',
                  animation: 'spin 0.8s linear infinite',
                }}
              />
              <span style={{ fontSize: '0.9rem', fontWeight: 600 }}>Loading bill receipt preview...</span>
            </div>
          )}

          {error && !loading && (
            <div
              style={{
                background: '#ffffff',
                border: '1px solid #fecaca',
                borderRadius: '12px',
                padding: '1.5rem',
                maxWidth: '400px',
                textAlign: 'center',
                boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.05)',
              }}
            >
              <div
                style={{
                  width: '44px',
                  height: '44px',
                  borderRadius: '50%',
                  background: '#fee2e2',
                  color: '#dc2626',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  margin: '0 auto 12px auto',
                  fontSize: '1.25rem',
                }}
              >
                ⚠️
              </div>
              <h4 style={{ margin: '0 0 8px 0', fontSize: '1rem', fontWeight: 700, color: '#991b1b' }}>
                Unable to Load Receipt Preview
              </h4>
              <p style={{ margin: '0 0 16px 0', fontSize: '0.85rem', color: '#64748b', lineHeight: 1.4 }}>
                {error}
              </p>
              <div style={{ display: 'flex', gap: '8px', justifyContent: 'center' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={fetchReceipt}
                  style={{ padding: '0.4rem 1rem', fontSize: '0.85rem' }}
                >
                  🔄 Retry
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={onClose}
                  style={{ padding: '0.4rem 1rem', fontSize: '0.85rem' }}
                >
                  Close
                </button>
              </div>
            </div>
          )}

          {receiptHtml && !loading && !error && (
            <iframe
              ref={iframeRef}
              srcDoc={receiptHtml}
              style={{
                width: '100%',
                height: isWholesale ? '70vh' : '520px',
                minHeight: '480px',
                border: 'none',
                borderRadius: '8px',
                boxShadow: '0 4px 12px rgba(0, 0, 0, 0.1)',
                background: '#ffffff',
              }}
              title="Receipt Preview"
            />
          )}
        </div>

        {/* Modal Footer */}
        <div
          style={{
            padding: '0.75rem 1.25rem',
            borderTop: '1px solid #e2e8f0',
            background: '#ffffff',
            display: 'flex',
            gap: '0.75rem',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ display: 'flex', gap: '0.5rem', flex: 1 }}>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handlePrint}
              disabled={loading || Boolean(error)}
              style={{
                flex: 1,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                fontWeight: 600,
                fontSize: '0.875rem',
                padding: '0.55rem 1rem',
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                <polyline points="6 9 6 2 18 2 18 9"></polyline>
                <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path>
                <rect x="6" y="14" width="12" height="8"></rect>
              </svg>
              <span>{isWholesale ? 'Print A4 Invoice' : isCreditNote ? 'Print Credit Note' : 'Print Thermal Receipt'}</span>
            </button>

            {isWholesale && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleDownloadPdf}
                disabled={loading || isPrinting || Boolean(error)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontWeight: 600,
                  fontSize: '0.875rem',
                  padding: '0.55rem 1rem',
                }}
              >
                <span>📥 Download PDF</span>
              </button>
            )}
          </div>

          <button
            type="button"
            className="btn btn-secondary"
            onClick={onClose}
            style={{ padding: '0.55rem 1.15rem', fontSize: '0.875rem' }}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
