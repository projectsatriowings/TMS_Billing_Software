import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  CreditCard,
  Loader2,
  RefreshCw,
  AlertTriangle,
  ShieldCheck,
  RotateCcw,
} from 'lucide-react';
import { RazorpayCheckoutController } from '../../services/razorpayCheckout';
import type { CreateOrderParams, PaymentState, RazorpayCheckoutResult } from '../../types/payment';

interface RazorpayCheckoutProps {
  orderParams: CreateOrderParams;
  amountLabel: string;
  title?: string;
  subtitle?: string;
  prefill?: { name?: string; email?: string; contact?: string };
  buttonLabel?: string;
  disabled?: boolean;
  onSuccess: (result: RazorpayCheckoutResult) => void;
  onPending?: (result: RazorpayCheckoutResult) => void;
  onFailure?: (error: string, orderId?: string) => void;
  onCancel?: (orderId?: string) => void;
}

export const RazorpayCheckout: React.FC<RazorpayCheckoutProps> = ({
  orderParams,
  amountLabel,
  title,
  subtitle,
  prefill,
  buttonLabel,
  disabled = false,
  onSuccess,
  onPending,
  onFailure,
  onCancel,
}) => {
  const [state, setState] = useState<PaymentState>('idle');
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [lastOrderId, setLastOrderId] = useState<string | null>(null);

  const callbacksRef = useRef({ onSuccess, onPending, onFailure, onCancel });
  useEffect(() => {
    callbacksRef.current = { onSuccess, onPending, onFailure, onCancel };
  }, [onSuccess, onPending, onFailure, onCancel]);

  const controllerRef = useRef<RazorpayCheckoutController | null>(null);
  useEffect(() => {
    const ctrl = new RazorpayCheckoutController({
      onStateChange: (nextState, msg) => {
        setState(nextState);
        if (msg !== undefined) setStatusMessage(msg);
      },
      onOrderCreated: (order) => {
        setLastOrderId(order.orderId);
      },
      onSuccess: (res) => callbacksRef.current.onSuccess(res),
      onPending: (res) => callbacksRef.current.onPending?.(res),
      onFailure: (err, orderId) => callbacksRef.current.onFailure?.(err, orderId),
      onCancel: (orderId) => callbacksRef.current.onCancel?.(orderId),
    });
    controllerRef.current = ctrl;
    return () => {
      ctrl.destroy();
      controllerRef.current = null;
    };
  }, []);

  const isBusy =
    state === 'creating_order' ||
    state === 'loading_sdk' ||
    state === 'checkout_open' ||
    state === 'verifying' ||
    state === 'reconciling';

  const handlePay = () => {
    controllerRef.current?.startPayment(orderParams, prefill, {
      description: title,
    });
  };

  const handleCheckStatus = () => {
    controllerRef.current?.reconcileOrder(lastOrderId || undefined);
  };

  const handleRetryProvisioning = () => {
    controllerRef.current?.retryProvisioning();
  };

  return (
    <div
      style={{
        border: '1px solid #e2e8f0',
        borderRadius: '14px',
        padding: '1rem 1.15rem',
        background: '#f8fafc',
        display: 'flex',
        flexDirection: 'column',
        gap: '0.8rem',
      }}
    >
      {(title || subtitle) && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
          <div>
            {title && <div style={{ fontSize: '0.94rem', fontWeight: 800, color: '#0f172a' }}>{title}</div>}
            {subtitle && <div style={{ fontSize: '0.78rem', color: '#64748b', marginTop: '2px' }}>{subtitle}</div>}
          </div>
          <div style={{ fontSize: '1.15rem', fontWeight: 800, color: '#351d36' }}>{amountLabel}</div>
        </div>
      )}

      {state === 'paid' && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '0.7rem 0.9rem',
            borderRadius: '10px',
            background: '#ecfdf5',
            border: '1px solid #a7f3d0',
            color: '#065f46',
            fontSize: '0.84rem',
            fontWeight: 700,
          }}
        >
          <CheckCircle2 size={17} />
          <span>{statusMessage || 'Payment verified and subscription activated!'}</span>
        </div>
      )}

      {state === 'provisioning_pending' && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '0.6rem',
            padding: '0.75rem 0.9rem',
            borderRadius: '10px',
            background: '#fffbeb',
            border: '1px solid #fde68a',
            color: '#92400e',
            fontSize: '0.83rem',
            fontWeight: 600,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Loader2 size={16} className="spin" />
            <span>{statusMessage || 'Payment verified! Setting up your workspace...'}</span>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary" onClick={handleRetryProvisioning}>
              <RotateCcw size={14} /> Retry Workspace Setup
            </button>
          </div>
        </div>
      )}

      {(state === 'failed' || state === 'cancelled') && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '0.6rem',
            padding: '0.75rem 0.9rem',
            borderRadius: '10px',
            background: state === 'failed' ? '#fef2f2' : '#fffbeb',
            border: `1px solid ${state === 'failed' ? '#fecaca' : '#fde68a'}`,
            color: state === 'failed' ? '#991b1b' : '#92400e',
            fontSize: '0.83rem',
            fontWeight: 600,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <AlertTriangle size={16} />
            <span>{statusMessage}</span>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-primary" onClick={handlePay} disabled={disabled}>
              <CreditCard size={14} /> Try Payment Again
            </button>
            {lastOrderId && (
              <button type="button" className="btn btn-secondary" onClick={handleCheckStatus}>
                <RefreshCw size={14} /> Check Payment Status
              </button>
            )}
          </div>
        </div>
      )}

      {isBusy && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '0.7rem 0.9rem',
            borderRadius: '10px',
            background: '#eef2ff',
            border: '1px solid #c7d2fe',
            color: '#3730a3',
            fontSize: '0.83rem',
            fontWeight: 600,
          }}
        >
          <Loader2 size={16} className="spin" />
          <span>{statusMessage || 'Processing...'}</span>
        </div>
      )}

      {state === 'idle' && (
        <button
          type="button"
          className="btn btn-primary"
          style={{ width: '100%', justifyContent: 'center', padding: '0.72rem 1rem', fontWeight: 700 }}
          onClick={handlePay}
          disabled={disabled}
        >
          <CreditCard size={16} /> {buttonLabel || `Pay ${amountLabel} Securely`}
        </button>
      )}

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', fontSize: '0.73rem', color: '#64748b' }}>
        <ShieldCheck size={13} color="#059669" />
        <span>Secured by Razorpay • UPI, Cards, Netbanking &amp; Wallets</span>
      </div>
    </div>
  );
};

