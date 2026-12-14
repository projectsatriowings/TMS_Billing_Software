import type { CustomerSubscription } from '../api';

export type PaymentState =
  | 'idle'
  | 'creating_order'
  | 'loading_sdk'
  | 'checkout_open'
  | 'verifying'
  | 'reconciling'
  | 'paid'
  | 'provisioning_pending'
  | 'failed'
  | 'cancelled';

export interface CreateOrderParams {
  planCode?: string;
  billingCycle: 'monthly' | 'yearly';
  proStoreOption?: 3 | 5;
  featureKey?: string;
}

export interface CreateOrderResponse {
  success: boolean;
  orderId: string;
  gatewayOrderId: string;
  gateway: 'razorpay';
  keyId: string;
  amountMinor: number;
  currency: string;
  planCode: string;
  proStoreOption: number | null;
  billingCycle: 'monthly' | 'yearly';
  featureKey?: string;
  featureLabel?: string;
}

export interface VerifyPaymentResponse {
  success: boolean;
  alreadyProcessed: boolean;
  provisioning: {
    tenantId: string;
    provisioningStatus: 'active' | 'shared' | 'provisioning' | 'failed';
    error?: string;
  };
  subscription: CustomerSubscription;
}

export interface OrderStatusResponse {
  success: boolean;
  orderId: string;
  gatewayOrderId: string | null;
  gateway: string;
  status: 'created' | 'pending' | 'paid' | 'failed';
  planCode: string | null;
  proStoreOption: number | null;
  billingCycle: string;
  amountMinor: number;
  currency: string;
  paymentVerified: boolean;
  failureReason: string | null;
  verifiedAt: string | null;
  createdAt: string;
  provisioningStatus: string;
  subscription?: CustomerSubscription;
}

export interface RazorpayCheckoutResult {
  orderId: string;
  gatewayOrderId: string;
  subscription?: CustomerSubscription;
  provisioningStatus?: string;
}
