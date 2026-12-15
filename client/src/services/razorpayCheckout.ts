import {
  createSubscriptionPaymentOrder,
  fetchSubscriptionOrderStatus,
  retryTenantProvisioning,
  verifySubscriptionPayment,
} from '../api';
import type {
  CreateOrderParams,
  CreateOrderResponse,
  OrderStatusResponse,
  PaymentState,
  RazorpayCheckoutResult,
  VerifyPaymentResponse,
} from '../types/payment';

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, any>) => {
      open: () => void;
      on?: (event: string, cb: (resp: any) => void) => void;
    };
  }
}

let sdkLoadPromise: Promise<void> | null = null;

export function loadRazorpaySdk(): Promise<void> {
  if (typeof window !== 'undefined' && typeof window.Razorpay === 'function') {
    return Promise.resolve();
  }
  if (sdkLoadPromise) return sdkLoadPromise;

  sdkLoadPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[src="https://checkout.razorpay.com/v1/checkout.js"]');
    if (existing) {
      if (typeof window.Razorpay === 'function') {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => {
        sdkLoadPromise = null;
        reject(new Error('Failed to load Razorpay Checkout SDK. Please check your internet connection.'));
      }, { once: true });
      return;
    }

    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.async = true;
    script.onload = () => {
      if (typeof window.Razorpay === 'function') {
        resolve();
      } else {
        sdkLoadPromise = null;
        reject(new Error('Razorpay SDK loaded but window.Razorpay is unavailable.'));
      }
    };
    script.onerror = () => {
      sdkLoadPromise = null;
      reject(new Error('Failed to load Razorpay Checkout SDK. Please check your internet connection.'));
    };
    document.head.appendChild(script);
  });

  return sdkLoadPromise;
}

export interface RazorpayControllerCallbacks {
  onStateChange: (state: PaymentState, message?: string) => void;
  onOrderCreated?: (order: CreateOrderResponse) => void;
  onSuccess?: (result: RazorpayCheckoutResult) => void;
  onPending?: (result: RazorpayCheckoutResult) => void;
  onFailure?: (error: string, orderId?: string) => void;
  onCancel?: (orderId?: string) => void;
}

export class RazorpayCheckoutController {
  private activeLock = false;
  private lastOrder: CreateOrderResponse | null = null;
  private pollTimer: number | null = null;
  private destroyed = false;

  constructor(private readonly callbacks: RazorpayControllerCallbacks) {}

  public destroy() {
    this.destroyed = true;
    this.stopPolling();
  }

  public stopPolling() {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  public getLastOrder(): CreateOrderResponse | null {
    return this.lastOrder;
  }

  public async startPayment(
    params: CreateOrderParams,
    prefill?: { name?: string; email?: string; contact?: string },
    meta?: { description?: string; brandName?: string }
  ): Promise<void> {
    if (this.activeLock || this.destroyed) return;
    this.activeLock = true;
    this.stopPolling();

    try {
      this.callbacks.onStateChange('creating_order', 'Creating secure payment order...');
      const order = await createSubscriptionPaymentOrder(params);
      if (this.destroyed) return;
      this.lastOrder = order;
      this.callbacks.onOrderCreated?.(order);

      this.callbacks.onStateChange('loading_sdk', 'Loading Razorpay Checkout...');
      await loadRazorpaySdk();
      if (this.destroyed) return;

      this.callbacks.onStateChange('checkout_open', 'Complete payment in the Razorpay window.');
      await this.openModal(order, prefill, meta);
    } catch (err: any) {
      if (!this.destroyed) {
        const msg = err?.message || 'Unable to start Razorpay checkout.';
        this.callbacks.onStateChange('failed', msg);
        this.callbacks.onFailure?.(msg, this.lastOrder?.orderId);
      }
    } finally {
      this.activeLock = false;
    }
  }

  private openModal(
    order: CreateOrderResponse,
    prefill?: { name?: string; email?: string; contact?: string },
    meta?: { description?: string; brandName?: string }
  ): Promise<void> {
    return new Promise((resolve) => {
      const RazorpayCtor = window.Razorpay;
      if (!RazorpayCtor) {
        this.callbacks.onStateChange('failed', 'Razorpay Checkout SDK is unavailable.');
        this.callbacks.onFailure?.('Razorpay Checkout SDK is unavailable.', order.orderId);
        resolve();
        return;
      }

      let handlerInvoked = false;
      let settled = false;

      const finish = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const rzp = new RazorpayCtor({
        key: order.keyId,
        amount: order.amountMinor,
        currency: order.currency || 'INR',
        name: meta?.brandName || 'Atriowings Billing Software',
        description:
          meta?.description ||
          (order.featureLabel
            ? `Add-on: ${order.featureLabel} (${order.billingCycle})`
            : `${order.planCode} Plan (${order.billingCycle})`),
        order_id: order.gatewayOrderId,
        prefill: {
          name: prefill?.name || '',
          email: prefill?.email || '',
          contact: prefill?.contact || '',
        },
        theme: {
          color: '#351d36',
        },
        handler: async (response: {
          razorpay_order_id: string;
          razorpay_payment_id: string;
          razorpay_signature: string;
        }) => {
          handlerInvoked = true;
          if (this.destroyed) {
            finish();
            return;
          }
          await this.verifyPayment(order, response);
          finish();
        },
        modal: {
          ondismiss: () => {
            // 350ms grace window so handler() wins if modal closes right after payment
            window.setTimeout(() => {
              if (handlerInvoked || this.destroyed) {
                finish();
                return;
              }
              this.callbacks.onStateChange('cancelled', 'Checkout was closed before payment completed.');
              this.callbacks.onCancel?.(order.orderId);
              finish();
            }, 350);
          },
        },
      });

      rzp.on?.('payment.failed', (resp: any) => {
        if (handlerInvoked || this.destroyed) return;
        const msg = resp?.error?.description || resp?.error?.reason || 'Payment failed. You can retry safely.';
        this.callbacks.onStateChange('failed', msg);
        this.callbacks.onFailure?.(msg, order.orderId);
        finish();
      });

      rzp.open();
    });
  }

  private async verifyPayment(
    order: CreateOrderResponse,
    response: {
      razorpay_order_id: string;
      razorpay_payment_id: string;
      razorpay_signature: string;
    }
  ): Promise<void> {
    this.callbacks.onStateChange('verifying', 'Verifying payment signature...');
    try {
      const res: VerifyPaymentResponse = await verifySubscriptionPayment({
        orderId: order.orderId,
        razorpay_order_id: response.razorpay_order_id,
        razorpay_payment_id: response.razorpay_payment_id,
        razorpay_signature: response.razorpay_signature,
      });
      if (this.destroyed) return;

      const provStatus = res.provisioning?.provisioningStatus;
      if (provStatus === 'provisioning' || provStatus === 'failed') {
        this.callbacks.onStateChange(
          'provisioning_pending',
          provStatus === 'failed'
            ? 'Payment verified! Workspace setup encountered an issue. Click Retry Workspace Setup.'
            : 'Payment verified! Setting up your workspace...'
        );
        this.callbacks.onPending?.({
          orderId: order.orderId,
          gatewayOrderId: order.gatewayOrderId,
          subscription: res.subscription,
          provisioningStatus: provStatus,
        });
        if (provStatus === 'provisioning') {
          this.startProvisioningPoll(order.orderId);
        }
        return;
      }

      this.callbacks.onStateChange('paid', 'Payment verified and subscription activated!');
      this.callbacks.onSuccess?.({
        orderId: order.orderId,
        gatewayOrderId: order.gatewayOrderId,
        subscription: res.subscription,
        provisioningStatus: provStatus,
      });
    } catch (err: any) {
      if (this.destroyed) return;
      const msg = err?.message || 'Payment verification failed. Checking payment status...';
      this.callbacks.onStateChange('failed', msg);
      this.callbacks.onFailure?.(msg, order.orderId);
    }
  }

  public async reconcileOrder(orderId?: string): Promise<OrderStatusResponse | null> {
    const targetId = orderId || this.lastOrder?.orderId || this.lastOrder?.gatewayOrderId;
    if (!targetId || this.destroyed) return null;

    this.callbacks.onStateChange('reconciling', 'Checking payment status with Razorpay...');
    try {
      const status = await fetchSubscriptionOrderStatus(targetId);
      if (this.destroyed) return status;

      if (status.paymentVerified || status.status === 'paid') {
        if (status.provisioningStatus === 'provisioning' || status.provisioningStatus === 'failed') {
          this.callbacks.onStateChange(
            'provisioning_pending',
            'Payment confirmed! Completing workspace setup...'
          );
          this.callbacks.onPending?.({
            orderId: status.orderId,
            gatewayOrderId: status.gatewayOrderId || '',
            subscription: status.subscription,
            provisioningStatus: status.provisioningStatus,
          });
          if (status.provisioningStatus === 'provisioning') {
            this.startProvisioningPoll(status.orderId);
          }
        } else {
          this.callbacks.onStateChange('paid', 'Payment confirmed and subscription activated!');
          this.callbacks.onSuccess?.({
            orderId: status.orderId,
            gatewayOrderId: status.gatewayOrderId || '',
            subscription: status.subscription,
            provisioningStatus: status.provisioningStatus,
          });
        }
      } else if (status.status === 'failed') {
        const msg = status.failureReason || 'Payment failed. Please try again.';
        this.callbacks.onStateChange('failed', msg);
        this.callbacks.onFailure?.(msg, status.orderId);
      } else {
        this.callbacks.onStateChange('cancelled', 'No captured payment found yet for this order. You can retry payment.');
      }
      return status;
    } catch (err: any) {
      if (!this.destroyed) {
        this.callbacks.onStateChange('failed', err?.message || 'Could not check payment status.');
      }
      return null;
    }
  }

  public async retryProvisioning(): Promise<void> {
    if (this.destroyed) return;
    this.callbacks.onStateChange('provisioning_pending', 'Retrying workspace setup...');
    try {
      const res = await retryTenantProvisioning();
      if (this.destroyed) return;
      if (res.success) {
        this.callbacks.onStateChange('paid', 'Workspace setup complete and subscription active!');
        this.callbacks.onSuccess?.({
          orderId: this.lastOrder?.orderId || '',
          gatewayOrderId: this.lastOrder?.gatewayOrderId || '',
          subscription: res.subscription,
          provisioningStatus: res.provisioning?.provisioningStatus,
        });
      } else {
        this.callbacks.onStateChange('provisioning_pending', res.provisioning?.error || 'Workspace setup is still pending.');
      }
    } catch (err: any) {
      if (!this.destroyed) {
        this.callbacks.onStateChange('provisioning_pending', err?.message || 'Workspace retry failed.');
      }
    }
  }

  private startProvisioningPoll(orderId: string) {
    this.stopPolling();
    let attempts = 0;
    this.pollTimer = window.setInterval(async () => {
      attempts += 1;
      if (this.destroyed || attempts > 24) {
        this.stopPolling();
        return;
      }
      try {
        const status = await fetchSubscriptionOrderStatus(orderId);
        if (status.provisioningStatus === 'active' || status.provisioningStatus === 'shared') {
          this.stopPolling();
          this.callbacks.onStateChange('paid', 'Workspace setup complete and subscription active!');
          this.callbacks.onSuccess?.({
            orderId: status.orderId,
            gatewayOrderId: status.gatewayOrderId || '',
            subscription: status.subscription,
            provisioningStatus: status.provisioningStatus,
          });
        } else if (status.provisioningStatus === 'failed') {
          this.stopPolling();
          this.callbacks.onStateChange(
            'provisioning_pending',
            'Payment verified, but workspace setup needs a retry.'
          );
        }
      } catch {
        // Keep polling transiently
      }
    }, 2500);
  }
}

