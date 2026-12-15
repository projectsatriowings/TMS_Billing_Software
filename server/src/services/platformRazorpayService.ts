import { env } from '../env.ts';
import { HttpError } from '../http.ts';

export interface RazorpayGatewayOrderResult {
  id: string;
  status: string;
  amount: number;
  currency: string;
}

export interface RazorpayOrderPaymentItem {
  id: string;
  status: string;
  amount: number;
  error_description?: string;
  error_reason?: string;
}

export interface PlatformBillingTestHooks {
  createOrder?: (params: {
    amountMinor: number;
    currency: string;
    receipt: string;
    notes: Record<string, string>;
  }) => Promise<RazorpayGatewayOrderResult>;
  fetchOrderPayments?: (gatewayOrderId: string) => Promise<RazorpayOrderPaymentItem[]>;
}

let testHooks: PlatformBillingTestHooks | null = null;

export function setPlatformBillingTestHooks(hooks: PlatformBillingTestHooks | null) {
  testHooks = hooks;
}

export function getPlatformBillingTestHooks(): PlatformBillingTestHooks | null {
  return testHooks;
}

function getRazorpayBasicAuthHeader(): string {
  if (!env.platformRazorpayKeyId || !env.platformRazorpayKeySecret) {
    throw new HttpError(
      503,
      'PAYMENT_GATEWAY_NOT_CONFIGURED',
      'Platform Razorpay credentials are not configured on the server.'
    );
  }
  const token = Buffer.from(`${env.platformRazorpayKeyId}:${env.platformRazorpayKeySecret}`, 'utf8').toString('base64');
  return `Basic ${token}`;
}

export async function createRazorpayGatewayOrder(params: {
  amountMinor: number;
  currency: string;
  receipt: string;
  notes: Record<string, string>;
}): Promise<RazorpayGatewayOrderResult> {
  if (testHooks?.createOrder) {
    return testHooks.createOrder(params);
  }

  const authHeader = getRazorpayBasicAuthHeader();
  const resp = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount: params.amountMinor,
      currency: params.currency,
      receipt: params.receipt,
      notes: params.notes,
    }),
    signal: AbortSignal.timeout(15_000),
  });

  const data: any = await resp.json().catch(() => ({}));
  if (!resp.ok || !data?.id) {
    const errDesc = data?.error?.description || 'Failed to create payment order with Razorpay.';
    throw new HttpError(502, 'RAZORPAY_ORDER_FAILED', errDesc);
  }
  return {
    id: String(data.id),
    status: String(data.status || 'created'),
    amount: Number(data.amount ?? params.amountMinor),
    currency: String(data.currency || params.currency),
  };
}

export async function fetchRazorpayOrderPayments(gatewayOrderId: string): Promise<RazorpayOrderPaymentItem[]> {
  if (testHooks?.fetchOrderPayments) {
    return testHooks.fetchOrderPayments(gatewayOrderId);
  }

  const authHeader = getRazorpayBasicAuthHeader();
  const resp = await fetch(`https://api.razorpay.com/v1/orders/${encodeURIComponent(gatewayOrderId)}/payments`, {
    method: 'GET',
    headers: { Authorization: authHeader },
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) return [];
  const data: any = await resp.json().catch(() => ({}));
  return Array.isArray(data?.items) ? data.items : [];
}
