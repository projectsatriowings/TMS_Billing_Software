# RAZORPAY REUSABLE SAAS PAYMENT ARCHITECTURE

**Reference Implementation:** Atriowings Grocery Billing Software (`billing-platform` / `A2Z`)  
**Company:** Atriowings Technologies India Pvt. Ltd.  
**Purpose:** Complete technical blueprint of the SaaS subscription Razorpay integration, extracted from verified source code for reuse across Atriowings billing products (Textiles, Medical, Retail, etc.).

> **Business Boundary:** This architecture is strictly for **Atriowings collecting SaaS subscription & add-on payments from software customers**. It is completely separate from shop-level POS customer payments (`razorpayService.ts`, `qrPayments.ts`, `webhooks.ts`, `shop_payment_settings`, `payment_attempts`).

---

## 1. End-to-End Architecture Overview

1. **Authoritative Backend (`server/src/routes/tenantBilling.ts`):**
   - Creates Razorpay Orders (`POST /api/billing/subscription/create-order`) using backend plan/add-on pricing (`subscription_plans`, `platform_feature_prices`).
   - Verifies Checkout signatures (`POST /api/billing/subscription/verify-payment`) using HMAC-SHA256 + `crypto.timingSafeEqual` (`verifyWebhookSignature` in `server/src/security.ts`).
   - Converges both client verification and Razorpay webhooks (`POST /api/webhooks/platform/razorpay`) onto a single transactional, `FOR UPDATE`-locked `markTenantPaymentVerifiedAndProvision()` function.
   - Separates payment confirmation from tenant database provisioning (`provisionTenantDatabase()` in `server/src/services/tenantProvisioningService.ts`) with a 400ms fast-response race + `POST /api/billing/subscription/retry-provisioning` recovery.
   - Exposes `GET /api/billing/subscription/order/:orderId` with self-healing Razorpay `/v1/orders/:id/payments` reconciliation.
2. **Reusable Frontend (`client/src/services/razorpayCheckout.ts`, `client/src/components/payment/RazorpayCheckout.tsx`, `client/src/types/payment.ts`):**
   - Singleton dynamic loader for `https://checkout.razorpay.com/v1/checkout.js`.
   - `RazorpayCheckoutController` state machine (`idle` → `creating_order` → `loading_checkout` → `checkout_open` → `verifying_payment` / `checking_status` → terminal state).
   - 350ms `modal.ondismiss` grace window so `handler()` always wins when Razorpay closes right after payment; automatic 2.5s polling during `provisioning_pending`.
   - Connected to all customer-facing entry points: `RegisterWizard.tsx` (direct paid registration), `SubscriptionManagementView.tsx` (trial-to-paid, renewal, upgrade, expired reactivation, and individual add-on purchases), with all restricted banners/tabs routing to `SubscriptionManagementView`.
3. **Desktop Wrapper Hardening (Electron-only, `electron/main.cjs`, `electron/urlPolicy.cjs`, `electron/offline.html`, `electron/offline.js`):**
   - `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, `webSecurity: true`.
   - `setWindowOpenHandler` permits only `about:blank`, `*.razorpay.com` (port `443`, no credentials), and validated `upi://pay?pa=...` intents.
   - Payment child windows have no `preload.cjs`, allow `https:`/`about:blank` for 3DS/Netbanking redirects, deny nested popups, and clean up listeners on `closed`.

---

## 2. Database Architecture (Master Control-Plane DB)

All SaaS billing tables live in the **Master DB** (`server/src/db/schema.ts`, migrations `v80`–`v96`):

| Table | Essential to Razorpay? | Primary Key | Key Columns | Constraints / Indexes |
|---|---|---|---|---|
| `subscription_plans` (`v80`) | **Essential** | `id TEXT` | `code`, `name`, `description`, `monthly_price_minor BIGINT`, `yearly_price_minor BIGINT`, `duration_days INTEGER`, `features JSONB`, `active BOOLEAN`, `sort_order INTEGER` | `code UNIQUE` |
| `customer_subscriptions` (`v80`–`v95`) | **Essential** | `id TEXT` | `tenant_id`, `customer_user_id`, `plan_id`, `billing_cycle`, `start_date`, `expiry_date`, `status`, `payment_status`, `pro_store_option`, `module_overrides JSONB`, `limit_overrides JSONB`, `addon_requests JSONB`, `requested_*` | `tenant_id UNIQUE`, `idx_customer_subscriptions_status_exp` |
| `subscription_history` (`v80`) | **Essential (Audit)** | `id TEXT` | `subscription_id`, `tenant_id`, `action`, `previous_plan_id`, `new_plan_id`, `previous_status`, `new_status`, `billing_cycle`, `amount_minor BIGINT`, `payment_status`, `payment_ref`, `start_date`, `expiry_date`, `notes` | `idx_subscription_history_tenant (tenant_id, created_at DESC)` |
| `platform_payment_orders` (`v84`, `v96`) | **Essential** | `id TEXT` | `tenant_id`, `plan_code`, `pro_store_option INTEGER`, `billing_cycle`, `amount_minor BIGINT`, `currency TEXT`, `gateway TEXT`, `gateway_order_id`, `gateway_payment_id`, `status ('created'\|'paid'\|'failed')`, `failure_reason TEXT`, `metadata JSONB`, `verified_at` | `idx_platform_orders_tenant`, `idx_platform_orders_gw_order_uq UNIQUE WHERE gateway_order_id IS NOT NULL` |
| `platform_payment_webhook_events` (`v84`) | **Essential** | `id TEXT` | `event_id TEXT`, `gateway`, `event_type`, `tenant_id`, `payload JSONB`, `processed_at` | `event_id UNIQUE` |
| `platform_feature_prices` (`v94`) | Optional (Add-ons) | `feature_key TEXT` | `monthly_price_inr INTEGER`, `updated_by`, `updated_at` | — |
| `tenant_provisioning_logs` (`v84`) | Optional (Multi-DB) | `id TEXT` | `tenant_id`, `status`, `database_name`, `database_host`, `step`, `error_message` | — |

### Status Value Sets (`shared/plans.ts`)
- **`SubscriptionStatus`:** `'new' | 'pending_payment' | 'payment_verified' | 'provisioning' | 'provisioning_failed' | 'trial' | 'active' | 'expired' | 'suspended' | 'cancelled'`
- **`SubscriptionPaymentStatus`:** `'pending' | 'paid' | 'failed' | 'refunded' | 'trial' | 'waived'`
- **`BillingCycle`:** `'monthly' | 'yearly' | 'custom'`

---

## 3. Backend API Contracts (`server/src/routes/tenantBilling.ts` & `subscriptions.ts`)

| Endpoint | Auth | Request Payload | Response Payload |
|---|---|---|---|
| `GET /api/plans/public` | Public | — | `{ success, plans }` |
| `GET /api/subscription/me` | `requireUser` | — | `{ success, subscription, featureCatalog }` |
| `POST /api/billing/subscription/create-order` | `requireUser` + Owner/Dev | `{ planCode, billingCycle, proStoreOption?, featureKey? }` | `{ success, orderId, gatewayOrderId, gateway, keyId, amountMinor, currency, planCode, proStoreOption, billingCycle, featureKey? }` |
| `POST /api/billing/subscription/verify-payment` | `requireUser` + Owner/Dev | `{ orderId?, razorpay_order_id, razorpay_payment_id, razorpay_signature }` | `{ success, alreadyProcessed, provisioning, subscription }` |
| `GET /api/billing/subscription/order/:orderId` | `requireUser` + Owner/Dev | Path param `orderId` (internal or `gateway_order_id`) | `{ success, orderId, gatewayOrderId, gateway, status, planCode, proStoreOption, billingCycle, amountMinor, currency, paymentVerified, failureReason, verifiedAt, createdAt, provisioningStatus, subscription? }` |
| `POST /api/billing/subscription/retry-provisioning` | `requireUser` + Owner/Dev | — | `{ success, provisioning, subscription }` |
| `POST /api/webhooks/platform/razorpay` | `x-razorpay-signature` (raw body) | Razorpay Event JSON | `{ status: 'ok', processed?, alreadyProcessed?, deduplicated?, ignored? }` |
| `POST /api/subscription/me/renew` | `requireUser` + Owner | `{ planCode, proStoreOption?, billingCycle, paymentRef, notes? }` | `{ success, subscription, message }` *(Manual bank/UPI review only)* |

---

## 4. The 16 Logical Modules

1. **Subscription Plan Management (`shared/plans.ts`, `subscriptionService.ts`):** Authoritative plan catalog, feature flags, and limits; separated from payment gateway code.
2. **Payment Order Creation (`tenantBilling.ts`):** Validates plan/cycle/`proStoreOption`/`featureKey`, computes `amountMinor` from DB, calls `POST https://api.razorpay.com/v1/orders`, stores `platform_payment_orders`.
3. **Razorpay Checkout Integration (`razorpayCheckout.ts`, `RazorpayCheckout.tsx`):** Dynamic script loader, concurrency lock, explicit `PaymentState` lifecycle, `onSuccess`/`onPending`/`onFailure`/`onCancel` callbacks.
4. **Server-Side Payment Verification (`tenantBilling.ts`, `security.ts`):** HMAC-SHA256 `razorpay_order_id|razorpay_payment_id` verification + `FOR UPDATE` transactional activation.
5. **Webhook Processing (`tenantBilling.ts`):** Raw-body `ctx.raw` verification, `platform_payment_webhook_events` deduplication, `payment.captured`/`order.paid`, `payment.failed`, `refund.*`.
6. **Subscription Activation (`tenantBilling.ts`):** Marks order `'paid'`, updates `tenants` & `customer_subscriptions`, logs `'payment_verified'` in `subscription_history`.
7. **Subscription Renewal (`tenantBilling.ts`):** Early renewal of active paid same-plan extends `expiry_date` from existing future `expiry_date` while preserving `start_date`; expired renewal starts from server `now()`.
8. **Plan Upgrade (`tenantBilling.ts`, `SubscriptionManagementView.tsx`):** Applies target plan, `proStoreOption`, and duration authoritatively on backend.
9. **Trial Conversion (`RegisterWizard.tsx`, `SubscriptionManagementView.tsx`):** Trial registration (`startTrial: true`) skips payment; trial users convert anytime via `SubscriptionManagementView` → `<RazorpayCheckout />`.
10. **Expired Reactivation (`shared/plans.ts`, `SubscriptionRestrictedView.tsx`):** `ALWAYS_ACCESSIBLE_TABS = new Set(['settings', 'subscription'])` keeps payment accessible while blocking module tabs and preserving business data.
11. **Payment Retry & Reconciliation (`razorpayCheckout.ts`, `tenantBilling.ts`):** 350ms `ondismiss` grace window + `GET /order/:orderId` self-healing `/v1/orders/:id/payments` lookup.
12. **Provisioning Recovery (`tenantProvisioningService.ts`, `tenantBilling.ts`):** 400ms fast-response race + 2.5s frontend polling + `POST /retry-provisioning` without recharging.
13. **Payment History (`subscription_history`, `SubscriptionManagementView.tsx`):** Immutable audit trail of trials, verifications, renewals, upgrades, failures, and refunds.
14. **Authorization & Tenant Isolation (`auth.ts`, `tenantBilling.ts`, `subscriptions.ts`):** `assertTenantOwnerOrDeveloper` / `assertCustomerOwner` restrict billing actions to `owner` (or `developer`), rejecting `manager`/`cashier`/`accountant`/`counter` with `403`.
15. **Payment Security:** Backend-only secrets, `timingSafeEqual`, raw-body webhooks, `FOR UPDATE` locking, no client-side amounts or activations.
16. **Electron Desktop Support (`electron/`):** Sandboxed `BrowserWindow`, strict `urlPolicy.cjs`, static `offline.html`, dev-only TLS exceptions, IPC `senderFrame` validation.

---

## 5. Customer Payment Flow Diagrams

### 1. Direct Paid Registration
```mermaid
sequenceDiagram
  actor C as Customer
  participant UI as RegisterWizard / RazorpayCheckout
  participant BE as Backend (auth + tenantBilling)
  participant DB as Master DB
  participant RZP as Razorpay
  C->>UI: Enter details, uncheck trial, select plan
  UI->>BE: POST /api/auth/register (startTrial:false)
  BE->>DB: Insert tenant, owner, subscription (pending_payment)
  BE-->>UI: JWT + user + shop
  UI->>BE: POST /api/billing/subscription/create-order
  BE->>DB: Read subscription_plans price
  BE->>RZP: POST /v1/orders (Basic Auth)
  RZP-->>BE: gatewayOrderId
  BE->>DB: Insert platform_payment_orders (created)
  BE-->>UI: { orderId, gatewayOrderId, keyId, amountMinor }
  UI->>RZP: Open Checkout Modal
  C->>RZP: Complete Payment
  RZP-->>UI: handler(order_id, payment_id, signature)
  UI->>BE: POST /api/billing/subscription/verify-payment
  BE->>DB: TX FOR UPDATE -> verify HMAC -> mark paid -> provision
  BE-->>UI: { subscription (active) }
  UI->>C: Enter Dashboard
```

### 2. Free Trial Registration
```mermaid
sequenceDiagram
  actor C as Customer
  participant UI as RegisterWizard
  participant BE as POST /api/auth/register
  participant DB as Master DB
  C->>UI: Enter details, keep 7-Day Free Trial checked
  UI->>BE: POST /api/auth/register (startTrial:true)
  BE->>DB: Insert subscription (status:trial, 7 days)
  BE-->>UI: JWT + subscription (trial)
  UI->>C: Enter Dashboard (No Razorpay order)
```

### 3. Trial-to-Paid Conversion
```mermaid
sequenceDiagram
  actor C as Customer
  participant UI as SubscriptionManagementView + RazorpayCheckout
  participant BE as tenantBilling
  participant RZP as Razorpay
  C->>UI: Open Subscriptions & Plans, choose plan
  UI->>BE: POST /create-order
  BE-->>UI: orderId + gatewayOrderId + keyId
  UI->>RZP: Checkout -> Payment
  RZP-->>UI: payment_id + signature
  UI->>BE: POST /verify-payment
  BE-->>UI: subscription (active, paid)
  UI->>C: Unlock all plan features
```

### 4. Subscription Renewal (Early vs Expired)
```mermaid
sequenceDiagram
  actor C as Customer
  participant UI as RazorpayCheckout
  participant BE as markTenantPaymentVerifiedAndProvision
  participant DB as Master DB
  C->>UI: Click Renew on current plan
  UI->>BE: POST /create-order -> Checkout -> POST /verify-payment
  BE->>DB: Lock order & subscription FOR UPDATE
  alt Active paid same plan (expiry > now)
    BE->>DB: Keep start_date; expiry = old_expiry + duration
  else Expired or pending
    BE->>DB: start_date = now; expiry = now + duration
  end
  BE-->>UI: Updated subscription
```

### 5. Subscription Upgrade (or Add-on Purchase)
```mermaid
sequenceDiagram
  actor C as Customer
  participant UI as SubscriptionManagementView
  participant BE as tenantBilling
  participant DB as Master DB
  C->>UI: Select higher plan (or Add-on featureKey)
  UI->>BE: POST /create-order (planCode/proStoreOption or featureKey)
  BE->>DB: Read authoritative plan or feature price
  BE-->>UI: orderId + amountMinor
  UI->>BE: Checkout -> POST /verify-payment
  BE->>DB: Update plan (or module_overrides[featureKey]=true)
  BE-->>UI: Updated subscription
```

### 6. Expired Reactivation
```mermaid
sequenceDiagram
  actor C as Customer
  participant UI as SubscriptionRestrictedView -> SubscriptionManagementView
  participant BE as Backend
  C->>UI: Log in (module tabs blocked, data preserved)
  C->>UI: Click "Renew or Upgrade Plan" (tab always allowed)
  UI->>BE: RazorpayCheckout -> create-order -> verify-payment
  BE-->>UI: subscription (active)
  UI->>C: Restore module access
```

### 7. Failed Payment & Retry / Reconciliation
```mermaid
sequenceDiagram
  actor C as Customer
  participant UI as RazorpayCheckout
  participant BE as tenantBilling
  participant RZP as Razorpay
  C->>UI: Checkout fails or dismissed
  UI->>BE: GET /api/billing/subscription/order/:orderId
  BE->>RZP: (If created) GET /v1/orders/:id/payments
  alt Captured on Razorpay
    BE->>BE: markTenantPaymentVerifiedAndProvision()
    BE-->>UI: status: paid + active subscription
  else Failed or Created
    BE-->>UI: status: failed/created
    UI->>C: Show "Try Payment Again" (no duplicate activation)
  end
```

### 8. Webhook Processing (App Open or Closed)
```mermaid
sequenceDiagram
  participant RZP as Razorpay Server
  participant BE as POST /api/webhooks/platform/razorpay
  participant DB as Master DB
  RZP->>BE: Event + x-razorpay-signature (raw body)
  BE->>BE: Verify HMAC against ctx.raw (timingSafeEqual)
  BE->>DB: Check platform_payment_webhook_events (event_id)
  alt payment.captured / order.paid
    BE->>DB: markTenantPaymentVerifiedAndProvision() (idempotent FOR UPDATE)
  else payment.failed
    BE->>DB: Mark created order failed + failure_reason
  else refund.processed
    BE->>DB: Log refund_recorded in subscription_history
  end
  BE-->>RZP: 200 OK
```

### 9. Provisioning Recovery
```mermaid
sequenceDiagram
  participant UI as RazorpayCheckout / SubscriptionManagementView
  participant BE as tenantBilling
  participant Prov as provisionTenantDatabase
  UI->>BE: POST /verify-payment
  BE->>BE: Commit order=paid, race Prov (400ms)
  alt Prov still running
    BE-->>UI: provisioningStatus: provisioning
    loop Every 2.5s
      UI->>BE: GET /order/:orderId
    end
  else Prov failed
    BE-->>UI: provisioningStatus: provisioning_failed
    UI->>BE: POST /retry-provisioning (no second payment)
  end
```

