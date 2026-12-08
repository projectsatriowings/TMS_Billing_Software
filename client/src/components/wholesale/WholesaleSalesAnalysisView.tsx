import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, TrendingUp, Users, Package } from 'lucide-react';
import { fetchWholesaleAnalytics, type WholesaleAnalyticsDTO } from '../../api';
import { fmtMoney } from '../../../../shared/money.ts';

interface Props {
  selectedBranch: string;
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

const PERIOD_PRESETS = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'week', label: 'This Week' },
  { key: 'month', label: 'This Month' },
  { key: 'custom', label: 'Custom' },
  { key: 'all', label: 'All Time' },
] as const;

export const WholesaleSalesAnalysisView: React.FC<Props> = ({ selectedBranch, showToast }) => {
  const [preset, setPreset] = useState<string>('month');
  const [fromDate, setFromDate] = useState<string>('');
  const [toDate, setToDate] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(false);
  const [data, setData] = useState<WholesaleAnalyticsDTO | null>(null);

  const loadAnalytics = useCallback(async () => {
    try {
      setLoading(true);
      const res = await fetchWholesaleAnalytics({
        datePreset: preset,
        fromDate: preset === 'custom' ? fromDate : undefined,
        toDate: preset === 'custom' ? toDate : undefined,
        branchId: selectedBranch,
      });
      setData(res);
    } catch (err: any) {
      showToast(err?.message || 'Failed to load wholesale analytics', 'error');
    } finally {
      setLoading(false);
    }
  }, [preset, fromDate, toDate, selectedBranch, showToast]);

  useEffect(() => {
    void loadAnalytics();
  }, [loadAnalytics]);

  const kpis = data?.kpis;
  const marginPct =
    kpis && kpis.netTaxableMinor > 0
      ? ((kpis.grossProfitMinor / kpis.netTaxableMinor) * 100).toFixed(1)
      : '0.0';

  return (
    <div className="wholesale-billing-container">
      {/* Period Selector */}
      <div className="wholesale-card" style={{ marginBottom: '1rem' }}>
        <div className="wholesale-toolbar" style={{ marginBottom: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <TrendingUp size={18} className="wholesale-step-icon" />
            <strong style={{ fontSize: '0.98rem', color: 'var(--ws-primary-hover)' }}>Wholesale Sales Analysis</strong>
          </div>

          <div className="wholesale-filter-pills">
            {PERIOD_PRESETS.map((p) => (
              <button
                key={p.key}
                type="button"
                className={`wholesale-pill-btn ${preset === p.key ? 'active' : ''}`}
                onClick={() => setPreset(p.key)}
              >
                {p.label}
              </button>
            ))}
          </div>

          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
            {preset === 'custom' && (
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
            <button
              type="button"
              className="wholesale-icon-btn"
              style={{ padding: '0.45rem 0.75rem' }}
              onClick={() => loadAnalytics()}
              disabled={loading}
            >
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="wholesale-kpi-grid">
        <div className="wholesale-kpi-card">
          <div className="wholesale-kpi-label">Gross Sales</div>
          <div className="wholesale-kpi-value">{fmtMoney(kpis?.grossSalesMinor ?? 0)}</div>
          <div className="wholesale-kpi-sub">{kpis?.invoiceCount ?? 0} posted B2B invoice(s)</div>
        </div>
        <div className="wholesale-kpi-card">
          <div className="wholesale-kpi-label">Net Taxable</div>
          <div className="wholesale-kpi-value">{fmtMoney(kpis?.netTaxableMinor ?? 0)}</div>
          <div className="wholesale-kpi-sub">Collected: {fmtMoney(kpis?.collectedMinor ?? 0)}</div>
        </div>
        <div className="wholesale-kpi-card">
          <div className="wholesale-kpi-label">Total GST Collected</div>
          <div className="wholesale-kpi-value">
            {fmtMoney(kpis?.totalTaxMinor ?? 0)}
          </div>
          <div className="wholesale-kpi-sub">
            CGST {fmtMoney(kpis?.cgstMinor ?? 0)} • SGST {fmtMoney(kpis?.sgstMinor ?? 0)} • IGST {fmtMoney(kpis?.igstMinor ?? 0)}
          </div>
        </div>
        <div className="wholesale-kpi-card">
          <div className="wholesale-kpi-label">COGS &amp; Gross Profit</div>
          <div className="wholesale-kpi-value">
            {fmtMoney(kpis?.grossProfitMinor ?? 0)}
          </div>
          <div className="wholesale-kpi-sub">
            COGS {fmtMoney(kpis?.cogsMinor ?? 0)} • Margin {marginPct}%
          </div>
        </div>
        <div className="wholesale-kpi-card">
          <div className="wholesale-kpi-label">Outstanding Receivables</div>
          <div className="wholesale-kpi-value">
            {fmtMoney(kpis?.outstandingReceivablesMinor ?? 0)}
          </div>
          <div className="wholesale-kpi-sub">All active Khata customer dues</div>
        </div>
        <div className="wholesale-kpi-card">
          <div className="wholesale-kpi-label">Returns / Credit Notes</div>
          <div className="wholesale-kpi-value">
            {fmtMoney(kpis?.returnsMinor ?? 0)}
          </div>
          <div className="wholesale-kpi-sub">{kpis?.creditNotesCount ?? 0} credit note(s) issued</div>
        </div>
      </div>

      {/* Top Buyers & Top Wholesale SKUs */}
      <div className="wholesale-analysis-two-col">
        <div className="wholesale-card">
          <div className="wholesale-step1-header" style={{ marginBottom: '0.75rem' }}>
            <div className="wholesale-step-title-wrap">
              <Users size={17} className="wholesale-step-icon" />
              <span className="wholesale-step-title">Top Wholesale Buyers</span>
            </div>
          </div>
          <div className="wholesale-table-wrap">
            <table className="wholesale-data-table">
              <thead>
                <tr>
                  <th>Buyer</th>
                  <th style={{ textAlign: 'right' }}>Invoices</th>
                  <th style={{ textAlign: 'right' }}>Gross Sales</th>
                  <th style={{ textAlign: 'right' }}>Due Balance</th>
                </tr>
              </thead>
              <tbody>
                {!data || data.topBuyers.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="wholesale-cart-empty">No B2B buyer sales in this period.</td>
                  </tr>
                ) : (
                  data.topBuyers.map((b, idx) => (
                    <tr key={b.customerId || `${b.name}-${idx}`}>
                      <td>
                        <div className="wholesale-line-name">{b.companyName || b.name}</div>
                        <div className="wholesale-line-meta">{b.gstin || 'Unregistered'}</div>
                      </td>
                      <td style={{ textAlign: 'right' }}>{b.invoiceCount}</td>
                      <td style={{ textAlign: 'right', fontWeight: 700, color: 'var(--ws-primary-hover)' }}>{fmtMoney(b.grossSalesMinor)}</td>
                      <td style={{ textAlign: 'right', color: 'var(--ws-primary)', fontWeight: 600 }}>
                        {fmtMoney(b.balanceMinor)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="wholesale-card">
          <div className="wholesale-step1-header" style={{ marginBottom: '0.75rem' }}>
            <div className="wholesale-step-title-wrap">
              <Package size={17} className="wholesale-step-icon" />
              <span className="wholesale-step-title">Top Wholesale SKUs</span>
            </div>
          </div>
          <div className="wholesale-table-wrap">
            <table className="wholesale-data-table">
              <thead>
                <tr>
                  <th>Item / HSN</th>
                  <th style={{ textAlign: 'right' }}>Qty</th>
                  <th style={{ textAlign: 'right' }}>Revenue</th>
                  <th style={{ textAlign: 'right' }}>Profit</th>
                </tr>
              </thead>
              <tbody>
                {!data || data.topSkus.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="wholesale-cart-empty">No SKU volume recorded in this period.</td>
                  </tr>
                ) : (
                  data.topSkus.map((s, idx) => (
                    <tr key={s.itemId || `${s.name}-${idx}`}>
                      <td>
                        <div className="wholesale-line-name">{s.name}</div>
                        <div className="wholesale-line-meta">
                          {s.sku ? `SKU: ${s.sku} • ` : ''}HSN: {s.hsn || '—'}
                        </div>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        {(s.qtyMilli / 1000).toFixed(s.qtyMilli % 1000 === 0 ? 0 : 2)} {s.unit}
                      </td>
                      <td style={{ textAlign: 'right', fontWeight: 700, color: 'var(--ws-primary-hover)' }}>{fmtMoney(s.revenueMinor)}</td>
                      <td style={{ textAlign: 'right', color: 'var(--ws-primary)', fontWeight: 600 }}>
                        {fmtMoney(s.profitMinor)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};

