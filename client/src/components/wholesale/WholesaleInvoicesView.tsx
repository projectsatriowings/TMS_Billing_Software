import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Search,
  RefreshCw,
  Eye,
  IndianRupee,
  RotateCcw,
  Ban,
  Trash2,
  Printer,
  Download,
  MessageCircle,
  X,
  CheckCircle2,
  FileText,
  Receipt,
} from 'lucide-react';
import {
  getToken,
  fetchWholesaleInvoices,
  fetchWholesaleInvoiceDetail,
  recordWholesalePayment,
  createWholesaleReturn,
  voidWholesaleInvoice,
  deleteWholesaleInvoice,
  downloadWholesaleInvoicePdf,
  trackWholesaleWhatsappShare,
  triggerBlobDownload,
  type WholesaleInvoiceSummaryDTO,
  type WholesaleCreditNoteDTO,
  type WholesaleInvoiceDetailDTO,
} from '../../api';
import { fmtMoney } from '../../../../shared/money.ts';

interface Props {
  selectedBranch: string;
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
  onDataChanged?: () => Promise<void> | void;
}

const DATE_PRESETS = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'week', label: 'This Week' },
  { key: 'month', label: 'This Month' },
  { key: 'custom', label: 'Custom' },
  { key: 'all', label: 'All' },
] as const;

const STATUS_FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'posted', label: 'Posted' },
  { key: 'unpaid_partial', label: 'Unpaid / Partial' },
  { key: 'paid', label: 'Paid' },
  { key: 'voided', label: 'Voided' },
  { key: 'credit_notes', label: 'Credit Notes' },
] as const;

export const WholesaleInvoicesView: React.FC<Props> = ({ selectedBranch, showToast, onDataChanged }) => {
  const [datePreset, setDatePreset] = useState<string>('month');
  const [fromDate, setFromDate] = useState<string>('');
  const [toDate, setToDate] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(false);
  const [invoices, setInvoices] = useState<WholesaleInvoiceSummaryDTO[]>([]);
  const [creditNotes, setCreditNotes] = useState<WholesaleCreditNoteDTO[]>([]);

  // Detail Drawer state
  const [drawerDetail, setDrawerDetail] = useState<WholesaleInvoiceDetailDTO | null>(null);
  const [loadingDetail, setLoadingDetail] = useState<boolean>(false);

  // Payment Receipt Modal
  const [paymentTarget, setPaymentTarget] = useState<WholesaleInvoiceSummaryDTO | null>(null);
  const [payAmountRupees, setPayAmountRupees] = useState<string>('');
  const [payMode, setPayMode] = useState<'cash' | 'upi' | 'cheque' | 'bank'>('upi');
  const [payReference, setPayReference] = useState<string>('');
  const [payNote, setPayNote] = useState<string>('');
  const [savingPayment, setSavingPayment] = useState<boolean>(false);

  // Return / Credit Note Modal
  const [returnTargetDetail, setReturnTargetDetail] = useState<WholesaleInvoiceDetailDTO | null>(null);
  const [returnQtys, setReturnQtys] = useState<Record<string, string>>({});
  const [returnReason, setReturnReason] = useState<string>('Wholesale return / quality adjustment');
  const [returnCondition, setReturnCondition] = useState<'resellable' | 'damaged'>('resellable');
  const [returnRestock, setReturnRestock] = useState<boolean>(true);
  const [returnRefundMode, setReturnRefundMode] = useState<'khata' | 'cash' | 'upi' | 'bank'>('khata');
  const [savingReturn, setSavingReturn] = useState<boolean>(false);

  // Void / Delete Modals
  const [voidTarget, setVoidTarget] = useState<WholesaleInvoiceSummaryDTO | null>(null);
  const [voidReason, setVoidReason] = useState<string>('');
  const [savingVoid, setSavingVoid] = useState<boolean>(false);
  const [deleteTarget, setDeleteTarget] = useState<WholesaleInvoiceSummaryDTO | null>(null);
  const [deletingInv, setDeletingInv] = useState<boolean>(false);

  const loadInvoices = useCallback(async () => {
    try {
      setLoading(true);
      const res = await fetchWholesaleInvoices({
        datePreset,
        fromDate: datePreset === 'custom' ? fromDate : undefined,
        toDate: datePreset === 'custom' ? toDate : undefined,
        status: statusFilter,
        q: searchQuery.trim() || undefined,
        branchId: selectedBranch,
      });
      setInvoices(res.invoices || []);
      setCreditNotes(res.creditNotes || []);
    } catch (err: any) {
      showToast(err?.message || 'Failed to load wholesale invoices', 'error');
    } finally {
      setLoading(false);
    }
  }, [datePreset, fromDate, toDate, statusFilter, searchQuery, selectedBranch, showToast]);

  useEffect(() => {
    void loadInvoices();
  }, [loadInvoices]);

  const summaryKpis = useMemo(() => {
    let billedMinor = 0;
    let collectedMinor = 0;
    let outstandingMinor = 0;
    for (const inv of invoices) {
      if (inv.status === 'posted') {
        billedMinor += inv.totalMinor;
        collectedMinor += inv.paidMinor;
        outstandingMinor += inv.balanceMinor;
      }
    }
    const returnsMinor = creditNotes.reduce((acc, cn) => acc + (cn.status === 'posted' ? cn.totalMinor : 0), 0);
    return { billedMinor, collectedMinor, outstandingMinor, returnsMinor };
  }, [invoices, creditNotes]);

  const openDetailDrawer = async (inv: WholesaleInvoiceSummaryDTO) => {
    try {
      setLoadingDetail(true);
      const detail = await fetchWholesaleInvoiceDetail(inv.id);
      setDrawerDetail(detail);
    } catch (err: any) {
      showToast(err?.message || 'Failed to load invoice details', 'error');
    } finally {
      setLoadingDetail(false);
    }
  };

  const openPaymentModal = (inv: WholesaleInvoiceSummaryDTO) => {
    setPaymentTarget(inv);
    setPayAmountRupees((inv.balanceMinor / 100).toFixed(2));
    setPayMode('upi');
    setPayReference('');
    setPayNote('');
  };

  const handleSavePayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!paymentTarget) return;
    const amtMinor = Math.round((parseFloat(payAmountRupees) || 0) * 100);
    if (amtMinor <= 0) {
      showToast('Enter a positive payment amount.', 'warning');
      return;
    }
    if (amtMinor > paymentTarget.balanceMinor) {
      showToast('Payment exceeds remaining balance.', 'warning');
      return;
    }
    try {
      setSavingPayment(true);
      const res = await recordWholesalePayment(paymentTarget.id, {
        amountMinor: amtMinor,
        mode: payMode,
        reference: payReference.trim() || undefined,
        note: payNote.trim() || undefined,
      });
      showToast(
        `Receipt ${res.payment.receiptNumber || ''} recorded! Remaining balance: ${fmtMoney(res.payment.balanceMinor)}`,
        'success'
      );
      setPaymentTarget(null);
      await loadInvoices();
      if (drawerDetail && drawerDetail.invoice.id === paymentTarget.id) {
        await openDetailDrawer(paymentTarget);
      }
      if (onDataChanged) await onDataChanged();
    } catch (err: any) {
      showToast(err?.message || 'Failed to record payment', 'error');
    } finally {
      setSavingPayment(false);
    }
  };

  const openReturnModal = async (inv: WholesaleInvoiceSummaryDTO) => {
    if (inv.source === 'legacy') {
      showToast('Returns on legacy invoices are handled via Retail/POS Credit Notes.', 'info');
      return;
    }
    try {
      const detail = await fetchWholesaleInvoiceDetail(inv.id);
      const initialQtys: Record<string, string> = {};
      for (const l of detail.lines) {
        initialQtys[l.id] = '0';
      }
      setReturnQtys(initialQtys);
      setReturnReason('Wholesale return / quantity adjustment');
      setReturnCondition('resellable');
      setReturnRestock(true);
      setReturnRefundMode('khata');
      setReturnTargetDetail(detail);
    } catch (err: any) {
      showToast(err?.message || 'Failed to load invoice lines for return', 'error');
    }
  };

  const handleSubmitReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!returnTargetDetail) return;
    const linesToReturn = returnTargetDetail.lines
      .map((l) => ({
        lineId: l.id,
        qtyMilli: Math.round((parseFloat(returnQtys[l.id] || '0') || 0) * 1000),
      }))
      .filter((l) => l.qtyMilli > 0);

    if (linesToReturn.length === 0) {
      showToast('Enter return quantity (> 0) for at least one item.', 'warning');
      return;
    }
    try {
      setSavingReturn(true);
      const res = await createWholesaleReturn(returnTargetDetail.invoice.id, {
        reason: returnReason.trim() || 'Wholesale Return',
        condition: returnCondition,
        restock: returnCondition === 'resellable' && returnRestock,
        refundMode: returnRefundMode,
        lines: linesToReturn,
      });
      showToast(
        `Credit Note ${res.creditNote.returnNumber} created (${fmtMoney(res.creditNote.totalMinor)})!`,
        'success'
      );
      setReturnTargetDetail(null);
      await loadInvoices();
      if (drawerDetail && drawerDetail.invoice.id === returnTargetDetail.invoice.id) {
        await openDetailDrawer(returnTargetDetail.invoice);
      }
      if (onDataChanged) await onDataChanged();
    } catch (err: any) {
      showToast(err?.message || 'Failed to create credit note', 'error');
    } finally {
      setSavingReturn(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    if (deleteTarget.source === 'legacy') {
      showToast('Legacy invoices cannot be deleted from Wholesale Ledger.', 'info');
      setDeleteTarget(null);
      return;
    }
    try {
      setDeletingInv(true);
      await deleteWholesaleInvoice(deleteTarget.id);
      showToast(`Invoice ${deleteTarget.number} deleted.`, 'success');
      if (drawerDetail && drawerDetail.invoice.id === deleteTarget.id) {
        setDrawerDetail(null);
      }
      setDeleteTarget(null);
      await loadInvoices();
      if (onDataChanged) await onDataChanged();
    } catch (err: any) {
      showToast(err?.message || 'Failed to delete invoice', 'error');
    } finally {
      setDeletingInv(false);
    }
  };

  const handleConfirmVoid = async () => {
    if (!voidTarget) return;
    if (voidTarget.source === 'legacy') {
      showToast('Voiding legacy invoices is handled from the main Sales History tab.', 'info');
      setVoidTarget(null);
      return;
    }
    try {
      setSavingVoid(true);
      await voidWholesaleInvoice(voidTarget.id, voidReason.trim() || 'Voided by administrator');
      showToast(`Invoice ${voidTarget.number} voided and stock restored.`, 'success');
      setVoidTarget(null);
      setVoidReason('');
      await loadInvoices();
      if (drawerDetail && drawerDetail.invoice.id === voidTarget.id) {
        setDrawerDetail(null);
      }
      if (onDataChanged) await onDataChanged();
    } catch (err: any) {
      showToast(err?.message || 'Failed to void invoice', 'error');
    } finally {
      setSavingVoid(false);
    }
  };

  const handlePrint = (inv: WholesaleInvoiceSummaryDTO, paper: 'wholesale_a4' | '80mm') => {
    const base = inv.source === 'legacy' ? `/api/invoices/${inv.id}/print` : `/api/wholesale/invoices/${inv.id}/print`;
    const tok = getToken();
    window.open(`${base}?paper=${encodeURIComponent(paper)}&autoprint=true${tok ? `&token=${encodeURIComponent(tok)}` : ''}`, '_blank');
  };

  const handleDownloadPdf = async (inv: WholesaleInvoiceSummaryDTO) => {
    try {
      const blob = await downloadWholesaleInvoicePdf(inv.id, 'wholesale_a4', inv.source || 'wholesale');
      triggerBlobDownload(blob, `Wholesale_Invoice_${inv.number}.pdf`);
      showToast(`Downloaded ${inv.number}.pdf`, 'success');
    } catch (err: any) {
      showToast(err?.message || 'Failed to download PDF', 'error');
    }
  };

  const handleWhatsappShare = async (inv: WholesaleInvoiceSummaryDTO) => {
    const phone = inv.customerPhone || prompt('Enter buyer 10-digit WhatsApp mobile number:', '');
    if (!phone || !phone.trim()) return;
    try {
      const res = await trackWholesaleWhatsappShare(
        inv.id,
        { phone: phone.trim(), language: 'en' },
        inv.source || 'wholesale'
      );
      if (res.whatsappUrl) {
        window.open(res.whatsappUrl, '_blank', 'noopener,noreferrer');
      } else {
        const cleanDigits = res.normalizedPhone.replace(/\D/g, '');
        const msg = `Wholesale Invoice ${inv.number} | Date: ${inv.bdate} | Total: ${fmtMoney(inv.totalMinor)} | Balance Due: ${fmtMoney(inv.balanceMinor)}`;
        window.open(`https://wa.me/${cleanDigits}?text=${encodeURIComponent(msg)}`, '_blank', 'noopener,noreferrer');
      }
      showToast(`WhatsApp share opened for ${inv.number}`, 'success');
    } catch (err: any) {
      showToast(err?.message || 'Could not initiate WhatsApp share', 'error');
    }
  };

  const renderStatusPill = (inv: WholesaleInvoiceSummaryDTO) => {
    if (inv.status === 'voided' || inv.status === 'cancelled') {
      return <span className="wholesale-status-pill voided">Voided</span>;
    }
    if (inv.balanceMinor <= 0) {
      return <span className="wholesale-status-pill paid">Paid</span>;
    }
    if (inv.paidMinor > 0) {
      return <span className="wholesale-status-pill partial">Partial</span>;
    }
    return <span className="wholesale-status-pill unpaid">Credit / Unpaid</span>;
  };

  return (
    <div className="wholesale-billing-container">
      {/* KPI Strip */}
      <div className="wholesale-kpi-grid">
        <div className="wholesale-kpi-card">
          <div className="wholesale-kpi-label">Posted Billed ({invoices.filter((i) => i.status === 'posted').length})</div>
          <div className="wholesale-kpi-value">{fmtMoney(summaryKpis.billedMinor)}</div>
          <div className="wholesale-kpi-sub">Total invoiced in selected filter</div>
        </div>
        <div className="wholesale-kpi-card">
          <div className="wholesale-kpi-label">Collected Receipts</div>
          <div className="wholesale-kpi-value">
            {fmtMoney(summaryKpis.collectedMinor)}
          </div>
          <div className="wholesale-kpi-sub">Cash, UPI, Cheque &amp; settlements</div>
        </div>
        <div className="wholesale-kpi-card">
          <div className="wholesale-kpi-label">Khata Outstanding Dues</div>
          <div className="wholesale-kpi-value">
            {fmtMoney(summaryKpis.outstandingMinor)}
          </div>
          <div className="wholesale-kpi-sub">Pending receivable balance</div>
        </div>
        <div className="wholesale-kpi-card">
          <div className="wholesale-kpi-label">Credit Notes ({creditNotes.length})</div>
          <div className="wholesale-kpi-value">
            {fmtMoney(summaryKpis.returnsMinor)}
          </div>
          <div className="wholesale-kpi-sub">Returns &amp; balance adjustments</div>
        </div>
      </div>

      {/* Filters Card */}
      <div className="wholesale-card" style={{ marginBottom: '1rem' }}>
        <div className="wholesale-toolbar">
          <div className="wholesale-filter-pills">
            {DATE_PRESETS.map((p) => (
              <button
                key={p.key}
                type="button"
                className={`wholesale-pill-btn ${datePreset === p.key ? 'active' : ''}`}
                onClick={() => setDatePreset(p.key)}
              >
                {p.label}
              </button>
            ))}
          </div>

          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
            {datePreset === 'custom' && (
              <>
                <input
                  type="date"
                  className="wholesale-input"
                  style={{ width: 'auto' }}
                  value={fromDate}
                  onChange={(e) => setFromDate(e.target.value)}
                />
                <span style={{ color: '#64748b', fontSize: '0.8rem' }}>to</span>
                <input
                  type="date"
                  className="wholesale-input"
                  style={{ width: 'auto' }}
                  value={toDate}
                  onChange={(e) => setToDate(e.target.value)}
                />
              </>
            )}

            <div style={{ position: 'relative', minWidth: '240px' }}>
              <Search size={14} style={{ position: 'absolute', left: '0.7rem', top: '50%', transform: 'translateY(-50%)', color: '#49364a' }} />
              <input
                type="text"
                className="wholesale-input"
                style={{ paddingLeft: '2.1rem' }}
                placeholder="Search Invoice #, Buyer, GSTIN..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>

            <button
              type="button"
              className="wholesale-icon-btn"
              style={{ padding: '0.48rem 0.75rem' }}
              onClick={() => loadInvoices()}
              disabled={loading}
            >
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
        </div>

        <div className="wholesale-filter-pills">
          {STATUS_FILTERS.map((sf) => (
            <button
              key={sf.key}
              type="button"
              className={`wholesale-pill-btn ${statusFilter === sf.key ? 'active' : ''}`}
              onClick={() => setStatusFilter(sf.key)}
            >
              {sf.label}
            </button>
          ))}
        </div>
      </div>

      {/* Credit Notes Table when Credit Notes filter selected, otherwise Invoices Table */}
      <div className="wholesale-card">
        {statusFilter === 'credit_notes' ? (
          <div className="wholesale-table-wrap">
            <table className="wholesale-data-table">
              <thead>
                <tr>
                  <th>Credit Note #</th>
                  <th>Date</th>
                  <th>Parent Invoice</th>
                  <th>Buyer</th>
                  <th>Condition / Restock</th>
                  <th>Reason</th>
                  <th style={{ textAlign: 'right' }}>Credit Total</th>
                  <th style={{ textAlign: 'right' }}>Balance Adj.</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {creditNotes.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="wholesale-cart-empty">
                      No wholesale credit notes found for this filter.
                    </td>
                  </tr>
                ) : (
                  creditNotes.map((cn) => (
                    <tr key={cn.id}>
                      <td>
                        <strong>{cn.returnNumber}</strong>
                      </td>
                      <td>{cn.bdate}</td>
                      <td>{cn.parentInvoiceNumber || '—'}</td>
                      <td>
                        <div className="wholesale-line-name">{cn.customerCompanyName || cn.customerName || '—'}</div>
                        <div className="wholesale-line-meta">{cn.customerGstin || cn.customerPhone || ''}</div>
                      </td>
                      <td>
                        <span className={`wholesale-buyer-badge ${cn.restock ? 'gst-badge' : 'unreg-badge'}`}>
                          {cn.condition} • {cn.restock ? 'Restocked' : 'No Restock'}
                        </span>
                      </td>
                      <td style={{ maxWidth: '220px' }}>{cn.reason}</td>
                      <td style={{ textAlign: 'right', fontWeight: 700 }}>{fmtMoney(cn.totalMinor)}</td>
                      <td style={{ textAlign: 'right', color: 'var(--ws-success)', fontWeight: 600 }}>
                        {fmtMoney(cn.balanceAdjustedMinor)}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="wholesale-icon-btn"
                          onClick={() => {
                            const tok = getToken();
                            window.open(
                              `/api/wholesale/invoices/${cn.id}/print?autoprint=true${tok ? `&token=${encodeURIComponent(tok)}` : ''}`,
                              '_blank'
                            );
                          }}
                        >
                          <Printer size={13} /> Print CN
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="wholesale-table-wrap">
            <table className="wholesale-data-table">
              <thead>
                <tr>
                  <th>Invoice #</th>
                  <th>Date</th>
                  <th>Buyer &amp; GSTIN</th>
                  <th>Branch</th>
                  <th style={{ textAlign: 'right' }}>Total</th>
                  <th style={{ textAlign: 'right' }}>Paid</th>
                  <th style={{ textAlign: 'right' }}>Balance Due</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {loading && invoices.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="wholesale-cart-empty">
                      Loading wholesale invoices...
                    </td>
                  </tr>
                ) : invoices.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="wholesale-cart-empty">
                      No wholesale invoices match this period or filter.
                    </td>
                  </tr>
                ) : (
                  invoices.map((inv) => {
                    const isVoided = inv.status === 'voided' || inv.status === 'cancelled';
                    return (
                      <tr key={inv.id}>
                        <td>
                          <div style={{ fontWeight: 700, color: 'var(--ws-primary)' }}>{inv.number}</div>
                          <div className="wholesale-line-meta">
                            {inv.lineCount} item(s) • {inv.intra ? 'Intra' : 'Inter'}
                          </div>
                        </td>
                        <td>{inv.bdate}</td>
                        <td>
                          <div className="wholesale-line-name">{inv.customerCompanyName || inv.customerName || '—'}</div>
                          <div className="wholesale-line-meta">
                            {inv.customerGstin || inv.customerPhone || 'Unregistered'}
                          </div>
                        </td>
                        <td>{inv.branchName || 'MAIN'}</td>
                        <td style={{ textAlign: 'right', fontWeight: 700, color: 'var(--ws-primary-hover)' }}>{fmtMoney(inv.totalMinor)}</td>
                        <td style={{ textAlign: 'right', color: 'var(--ws-primary)', fontWeight: 600 }}>
                          {fmtMoney(inv.paidMinor)}
                        </td>
                        <td
                          style={{
                            textAlign: 'right',
                            fontWeight: 700,
                            color: 'var(--ws-primary-hover)',
                          }}
                        >
                          {fmtMoney(inv.balanceMinor)}
                        </td>
                        <td>{renderStatusPill(inv)}</td>
                        <td>
                          <div className="wholesale-row-actions">
                            <button
                              type="button"
                              className="wholesale-icon-btn"
                              onClick={() => openDetailDrawer(inv)}
                              title="View Invoice Details"
                            >
                              <Eye size={13} /> View
                            </button>
                            <button
                              type="button"
                              className="wholesale-icon-btn danger"
                              onClick={() => setDeleteTarget(inv)}
                              title="Delete Invoice"
                            >
                              <Trash2 size={13} /> Delete
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Detail Drawer */}
      {(drawerDetail || loadingDetail) && (
        <div className="wholesale-drawer-backdrop" onClick={() => setDrawerDetail(null)}>
          <div className="wholesale-drawer-panel" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '1rem 1.25rem', borderBottom: '1px solid var(--ws-border)' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800 }}>
                  {loadingDetail ? 'Loading...' : `Wholesale Invoice ${drawerDetail?.invoice.number}`}
                </h3>
                {drawerDetail && (
                  <div className="wholesale-line-meta">
                    {drawerDetail.invoice.bdate} • {drawerDetail.invoice.customerCompanyName || drawerDetail.invoice.customerName}
                    {drawerDetail.invoice.customerGstin ? ` • GSTIN ${drawerDetail.invoice.customerGstin}` : ''}
                  </div>
                )}
              </div>
              <button type="button" className="wholesale-icon-btn" onClick={() => setDrawerDetail(null)}>
                <X size={16} />
              </button>
            </div>

            {drawerDetail && (
              <div style={{ flex: 1, overflowY: 'auto', padding: '1.15rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                  {renderStatusPill(drawerDetail.invoice)}
                  <span className={`wholesale-pos-badge ${drawerDetail.invoice.intra ? 'intra' : 'inter'}`}>
                    {drawerDetail.invoice.intra ? 'Intra-State (CGST + SGST)' : 'Inter-State (IGST)'}
                  </span>
                </div>

                {/* Addresses */}
                {(drawerDetail.invoice.billingAddress || drawerDetail.invoice.shippingAddress) && (
                  <div style={{ background: 'var(--ws-bg-muted)', border: '1px solid var(--ws-border)', borderRadius: '8px', padding: '0.75rem', fontSize: '0.82rem' }}>
                    <div><strong>Billing:</strong> {drawerDetail.invoice.billingAddress || '—'}</div>
                    <div><strong>Shipping:</strong> {drawerDetail.invoice.shippingAddress || '—'}</div>
                  </div>
                )}

                {/* Items */}
                <div>
                  <h4 style={{ margin: '0 0 0.45rem', fontSize: '0.85rem', fontWeight: 700 }}>Line Items</h4>
                  <table className="wholesale-data-table" style={{ fontSize: '0.8rem' }}>
                    <thead>
                      <tr>
                        <th>Item</th>
                        <th style={{ textAlign: 'right' }}>Qty</th>
                        <th style={{ textAlign: 'right' }}>Rate</th>
                        <th style={{ textAlign: 'right' }}>GST</th>
                        <th style={{ textAlign: 'right' }}>Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {drawerDetail.lines.map((l) => (
                        <tr key={l.id}>
                          <td>
                            <div style={{ fontWeight: 600 }}>{l.name}</div>
                            <div className="wholesale-line-meta">HSN {l.hsn || '—'} • {l.unit}</div>
                          </td>
                          <td style={{ textAlign: 'right' }}>{(l.qtyMilli / 1000).toFixed(l.qtyMilli % 1000 === 0 ? 0 : 2)}</td>
                          <td style={{ textAlign: 'right' }}>{fmtMoney(l.sellingPriceMinor)}</td>
                          <td style={{ textAlign: 'right' }}>{(l.taxRateBp / 100).toFixed(1)}%</td>
                          <td style={{ textAlign: 'right', fontWeight: 700 }}>{fmtMoney(l.totalMinor)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Totals */}
                <div style={{ background: 'var(--ws-bg-muted)', border: '1px solid var(--ws-border)', borderRadius: '10px', padding: '0.85rem', fontSize: '0.84rem', display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Net Taxable</span><strong>{fmtMoney(drawerDetail.invoice.taxableMinor)}</strong></div>
                  {drawerDetail.invoice.intra ? (
                    <>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>CGST</span><span>{fmtMoney(drawerDetail.invoice.cgstMinor)}</span></div>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>SGST</span><span>{fmtMoney(drawerDetail.invoice.sgstMinor)}</span></div>
                    </>
                  ) : (
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>IGST</span><span>{fmtMoney(drawerDetail.invoice.igstMinor)}</span></div>
                  )}
                  <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px dashed var(--ws-border-strong)', paddingTop: '0.4rem', fontSize: '0.96rem' }}>
                    <strong>Grand Total</strong>
                    <strong>{fmtMoney(drawerDetail.invoice.totalMinor)}</strong>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--ws-success)' }}><span>Paid</span><strong>{fmtMoney(drawerDetail.invoice.paidMinor)}</strong></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', color: drawerDetail.invoice.balanceMinor > 0 ? '#dc2626' : '#64748b' }}>
                    <span>Balance Due</span><strong>{fmtMoney(drawerDetail.invoice.balanceMinor)}</strong>
                  </div>
                </div>

                {/* Payment History */}
                <div>
                  <h4 style={{ margin: '0 0 0.45rem', fontSize: '0.85rem', fontWeight: 700 }}>Payments &amp; Receipts ({drawerDetail.payments.length})</h4>
                  {drawerDetail.payments.length === 0 ? (
                    <div className="wholesale-line-meta">No payments posted yet (full Khata credit).</div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                      {drawerDetail.payments.map((p) => (
                        <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '0.5rem 0.7rem', border: '1px solid var(--ws-border)', borderRadius: '8px', fontSize: '0.8rem' }}>
                          <div>
                            <strong>{p.receiptNumber || p.mode.toUpperCase()}</strong> • {p.mode.toUpperCase()}
                            {p.reference ? ` • Ref: ${p.reference}` : ''}
                            <div className="wholesale-line-meta">{p.bdate} • {p.paymentKind} ({p.status})</div>
                          </div>
                          <strong style={{ color: p.paymentKind === 'refund' ? '#dc2626' : 'var(--ws-success)' }}>
                            {p.paymentKind === 'refund' ? '-' : '+'}{fmtMoney(p.amountMinor)}
                          </strong>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Returns / Credit Notes */}
                {drawerDetail.returns.length > 0 && (
                  <div>
                    <h4 style={{ margin: '0 0 0.45rem', fontSize: '0.85rem', fontWeight: 700 }}>Returns &amp; Credit Notes ({drawerDetail.returns.length})</h4>
                    {drawerDetail.returns.map((ret) => (
                      <div key={ret.id} style={{ padding: '0.6rem 0.75rem', border: '1px solid #fde68a', background: '#fffbeb', borderRadius: '8px', marginBottom: '0.4rem', fontSize: '0.8rem' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <strong>{ret.returnNumber} ({ret.condition})</strong>
                          <strong>{fmtMoney(ret.totalMinor)}</strong>
                        </div>
                        <div className="wholesale-line-meta">{ret.bdate} • {ret.reason} • {ret.restock ? 'Restocked' : 'Not restocked'}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Record Payment Modal */}
      {paymentTarget && (
        <div className="wholesale-modal-overlay" onClick={() => setPaymentTarget(null)}>
          <div className="wholesale-modal-box" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.9rem' }}>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800 }}>
                Record Payment — {paymentTarget.number}
              </h3>
              <button type="button" className="wholesale-icon-btn" onClick={() => setPaymentTarget(null)}>
                <X size={15} />
              </button>
            </div>
            <div style={{ background: 'var(--ws-bg-muted)', padding: '0.7rem', borderRadius: '8px', marginBottom: '0.9rem', fontSize: '0.84rem' }}>
              Buyer: <strong>{paymentTarget.customerCompanyName || paymentTarget.customerName}</strong> • Remaining Due:{' '}
              <strong style={{ color: '#dc2626' }}>{fmtMoney(paymentTarget.balanceMinor)}</strong>
            </div>
            <form onSubmit={handleSavePayment} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <div>
                <label className="wholesale-field-label">Payment Mode</label>
                <div className="wholesale-mode-grid">
                  {(['cash', 'upi', 'cheque', 'bank'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`wholesale-mode-btn ${payMode === m ? 'active' : ''}`}
                      onClick={() => setPayMode(m)}
                    >
                      {m.toUpperCase()}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label className="wholesale-field-label">Amount Received (₹)</label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  max={(paymentTarget.balanceMinor / 100).toFixed(2)}
                  className="wholesale-input"
                  value={payAmountRupees}
                  onChange={(e) => setPayAmountRupees(e.target.value)}
                  required
                />
              </div>
              <div>
                <label className="wholesale-field-label">UTR / Cheque / Reference No.</label>
                <input
                  type="text"
                  className="wholesale-input"
                  value={payReference}
                  onChange={(e) => setPayReference(e.target.value)}
                  placeholder="Optional reference number"
                />
              </div>
              <div>
                <label className="wholesale-field-label">Note</label>
                <input
                  type="text"
                  className="wholesale-input"
                  value={payNote}
                  onChange={(e) => setPayNote(e.target.value)}
                  placeholder="Optional receipt note"
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '0.4rem' }}>
                <button type="button" className="btn-wholesale-new-cust" onClick={() => setPaymentTarget(null)}>Cancel</button>
                <button type="submit" className="btn-wholesale-submit" style={{ width: 'auto', padding: '0.55rem 1.25rem' }} disabled={savingPayment}>
                  {savingPayment ? 'Recording...' : 'Record Receipt'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Return / Credit Note Modal */}
      {returnTargetDetail && (
        <div className="wholesale-modal-overlay" onClick={() => setReturnTargetDetail(null)}>
          <div className="wholesale-modal-box" style={{ width: 'min(660px, 100%)' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.9rem' }}>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800 }}>
                Create Credit Note / Return — {returnTargetDetail.invoice.number}
              </h3>
              <button type="button" className="wholesale-icon-btn" onClick={() => setReturnTargetDetail(null)}>
                <X size={15} />
              </button>
            </div>

            <form onSubmit={handleSubmitReturn} style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div className="wholesale-table-wrap">
                <table className="wholesale-data-table" style={{ fontSize: '0.8rem' }}>
                  <thead>
                    <tr>
                      <th>Item</th>
                      <th style={{ textAlign: 'right' }}>Billed Qty</th>
                      <th style={{ textAlign: 'right' }}>Return Qty</th>
                    </tr>
                  </thead>
                  <tbody>
                    {returnTargetDetail.lines.map((l) => (
                      <tr key={l.id}>
                        <td>
                          <strong>{l.name}</strong>
                          <div className="wholesale-line-meta">{fmtMoney(l.sellingPriceMinor)} / {l.unit}</div>
                        </td>
                        <td style={{ textAlign: 'right' }}>{(l.qtyMilli / 1000).toFixed(2)}</td>
                        <td style={{ textAlign: 'right' }}>
                          <input
                            type="number"
                            min={0}
                            max={l.qtyMilli / 1000}
                            step="any"
                            className="wholesale-cell-input"
                            value={returnQtys[l.id] || '0'}
                            onChange={(e) => setReturnQtys((prev) => ({ ...prev, [l.id]: e.target.value }))}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                <div>
                  <label className="wholesale-field-label">Item Condition</label>
                  <select
                    className="wholesale-input"
                    value={returnCondition}
                    onChange={(e) => {
                      const c = e.target.value as 'resellable' | 'damaged';
                      setReturnCondition(c);
                      if (c === 'damaged') setReturnRestock(false);
                    }}
                  >
                    <option value="resellable">Resellable (Good Stock)</option>
                    <option value="damaged">Damaged / Defective</option>
                  </select>
                </div>
                <div>
                  <label className="wholesale-field-label">Settlement Mode</label>
                  <select
                    className="wholesale-input"
                    value={returnRefundMode}
                    onChange={(e) => setReturnRefundMode(e.target.value as any)}
                  >
                    <option value="khata">Adjust Unpaid Khata Balance</option>
                    <option value="cash">Cash Refund (if Paid)</option>
                    <option value="upi">UPI Refund (if Paid)</option>
                    <option value="bank">Bank Refund (if Paid)</option>
                  </select>
                </div>
              </div>

              <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.84rem', fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={returnCondition === 'resellable' && returnRestock}
                  disabled={returnCondition === 'damaged'}
                  onChange={(e) => setReturnRestock(e.target.checked)}
                />
                Restore returned quantity to branch stock
              </label>

              <div>
                <label className="wholesale-field-label">Return Reason</label>
                <input
                  type="text"
                  className="wholesale-input"
                  value={returnReason}
                  onChange={(e) => setReturnReason(e.target.value)}
                  required
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                <button type="button" className="btn-wholesale-new-cust" onClick={() => setReturnTargetDetail(null)}>Cancel</button>
                <button type="submit" className="btn-wholesale-submit" style={{ width: 'auto', padding: '0.55rem 1.25rem' }} disabled={savingReturn}>
                  {savingReturn ? 'Processing...' : 'Create Credit Note'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div className="wholesale-modal-overlay" onClick={() => setDeleteTarget(null)}>
          <div className="wholesale-modal-box" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: '0 0 0.5rem', fontSize: '1.05rem', fontWeight: 800, color: '#9f1239' }}>
              Delete Wholesale Invoice {deleteTarget.number}?
            </h3>
            <p style={{ margin: '0 0 1rem', fontSize: '0.85rem', color: 'var(--ws-text-muted)' }}>
              {deleteTarget.source === 'legacy'
                ? 'Legacy retail-table invoices cannot be deleted here.'
                : 'Deleting removes this wholesale invoice, its receipts, and restores any remaining billed quantities to branch stock.'}
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button type="button" className="btn-wholesale-new-cust" onClick={() => setDeleteTarget(null)}>
                Cancel
              </button>
              {deleteTarget.source !== 'legacy' && (
                <button
                  type="button"
                  className="btn-wholesale-submit"
                  style={{ width: 'auto', padding: '0.55rem 1.25rem', background: '#9f1239' }}
                  disabled={deletingInv}
                  onClick={handleConfirmDelete}
                >
                  {deletingInv ? 'Deleting...' : 'Confirm Delete'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Void Confirmation Modal */}
      {voidTarget && (
        <div className="wholesale-modal-overlay" onClick={() => setVoidTarget(null)}>
          <div className="wholesale-modal-box" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: '0 0 0.5rem', fontSize: '1.05rem', fontWeight: 800, color: '#dc2626' }}>
              Void Wholesale Invoice {voidTarget.number}?
            </h3>
            <p style={{ margin: '0 0 0.9rem', fontSize: '0.85rem', color: 'var(--ws-text-muted)' }}>
              Voiding restores all billed quantities back to branch inventory and marks any posted receipts as reversed.
            </p>
            <label className="wholesale-field-label">Void Reason</label>
            <input
              type="text"
              className="wholesale-input"
              value={voidReason}
              onChange={(e) => setVoidReason(e.target.value)}
              placeholder="e.g. Cancelled order / Wrong buyer"
              style={{ marginBottom: '0.9rem' }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button type="button" className="btn-wholesale-new-cust" onClick={() => setVoidTarget(null)}>Cancel</button>
              <button
                type="button"
                className="btn-wholesale-submit"
                style={{ width: 'auto', padding: '0.55rem 1.25rem', background: '#dc2626' }}
                disabled={savingVoid}
                onClick={handleConfirmVoid}
              >
                {savingVoid ? 'Voiding...' : 'Confirm Void Invoice'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

