# REUSABLE RAZORPAY SAAS SUBSCRIPTION INTEGRATION — MASTER IMPLEMENTATION PROMPT

> **How to use:** Copy everything below the horizontal rule into Antigravity inside your target Atriowings billing software repository (e.g., Textiles Billing, Medical Billing, Retail Billing). Do not blindly copy Grocery code; this prompt instructs Antigravity to audit your target repository first and adapt the reference architecture cleanly.

---

# TASK: IMPLEMENT SECURE, END-TO-END RAZORPAY SAAS SUBSCRIPTION & ADD-ON PAYMENTS

You are acting as a Senior Full-Stack Architect, Payment Gateway Integration Specialist, and Security Engineer.

Your objective is to implement **Atriowings SaaS Subscription & Add-On Payments via Razorpay** across this billing software repository, using the verified Atriowings Grocery Billing Software architecture as your reference blueprint.

## CRITICAL BUSINESS DISTINCTION

This integration is strictly for **Atriowings Technologies India Pvt. Ltd. collecting SaaS subscription and add-on payments from software customers** (shop owners/tenants).

It is **NOT** the retail POS payment system used by shop owners to collect money from their retail customers.
- Keep SaaS subscription Razorpay credentials, orders, webhooks, and tables **completely separate** from shop-level POS payment settings/QR/webhooks.
- Do not modify retail POS billing, inventory, or shop-level customer payment flows.

---

## PHASE 0 — MANDATORY REPOSITORY AUDIT (BEFORE WRITING CODE)

Inspect this repository thoroughly before making any changes. Do NOT assume this repository uses the same framework, ORM, database, or desktop shell as Grocery Billing.

Identify and document:
1. **Tech Stack:** Frontend framework, backend framework, database engine, ORM/query layer, build tools, and whether Electron/Capacitor is used.
2. **Authentication & Tenant Model:** User roles (owner vs staff vs platform developer/admin), JWT/session mechanism, single-DB vs multi-DB tenant isolation.
3. **Existing Registration & Trial Flow:** How new businesses register, whether a free trial exists (preserve its exact duration and default plan), and when the owner/tenant/JWT are created.
4. **Existing Subscription & Plan Engine:** Existing plan tables, prices, billing cycles, limits, feature flags, add-ons (if any), and application-locking/restricted-tab rules.
5. **Existing Payment / Gateway Code:** Any existing Razorpay SDKs, order tables, webhook routes, or manual payment request flows. Reuse and harden existing structures instead of creating duplicates.

**Workflow Preservation Rule:** Preserve the target software's existing registration steps, free trial duration, plan prices, login/JWT, application locking, and business data. Only add/harden the Razorpay SaaS payment layer.

---

## PHASE 1 — DATABASE SCHEMA & MIGRATIONS

Adapt to the target repository's database and migration system (additive, backward-compatible migrations only). Ensure the following capabilities exist:

1. **Plans Catalog (`subscription_plans` or equivalent):**
   - Authoritative `code`, `name`, `monthly_price_minor` (paise), `yearly_price_minor`, `duration_days`, `features`, `active`.
2. **Tenant Subscription State (`customer_subscriptions` or equivalent):**
   - `tenant_id` (unique), `plan_id`, `billing_cycle` (`monthly | yearly | custom`), `start_date`, `expiry_date`, `status` (`new | pending_payment | payment_verified | provisioning | provisioning_failed | trial | active | expired | suspended | cancelled`), `payment_status` (`pending | paid | failed | refunded | trial | waived`), optional tier/branch option (e.g. `pro_store_option`), `module_overrides`, `addon_requests` (if add-ons exist).
3. **Subscription Audit History (`subscription_history`):**
   - Immutable log of `action` (`trial_started`, `payment_verified`, `renewal_requested`, `addon_approved`, `expired`, `refund_recorded`), `previous_plan_id`, `new_plan_id`, `amount_minor`, `payment_status`, `payment_ref`, `start_date`, `expiry_date`, `notes`.
4. **SaaS Payment Orders (`platform_payment_orders`):**
   - `id` (PK), `tenant_id` (FK), `plan_code`, `billing_cycle`, `amount_minor`, `currency` (`INR`), `gateway` (`razorpay | manual`), `gateway_order_id`, `gateway_payment_id`, `status` (`created | paid | failed`), `failure_reason`, `metadata` (JSONB/JSON storing `orderType: 'plan' | 'addon'`, `featureKey`, etc.), `verified_at`, `created_at`, `updated_at`.
   - **Required Index:** `UNIQUE` partial index on `gateway_order_id WHERE gateway_order_id IS NOT NULL` (run duplicate check before adding on existing DBs).
5. **Webhook Deduplication (`platform_payment_webhook_events`):**
   - `id` (PK), `event_id` (`UNIQUE`), `gateway`, `event_type`, `tenant_id`, `payload`, `processed_at`.

---

## PHASE 2 — BACKEND RAZORPAY ENGINE & APIs

Configure environment variables (backend-only, NEVER exposed to frontend/Electron):
- `PLATFORM_RAZORPAY_KEY_ID` (`rzp_test_...` in Test Mode, `rzp_live_...` in Live Mode)
- `PLATFORM_RAZORPAY_KEY_SECRET`
- `PLATFORM_RAZORPAY_WEBHOOK_SECRET`

Implement or harden these endpoints with strict tenant-owner authorization (`owner` or authorized platform `developer`; reject non-owner staff like `manager`/`cashier`/`accountant` with `403`, unauthenticated with `401`, cross-tenant with `404`/`403`):

### 1. `POST /api/billing/subscription/create-order`
- Validate `planCode`, `billingCycle` (`monthly | yearly`), optional tier option (e.g., `proStoreOption`), and optional `featureKey` (for add-on purchases).
- **Never trust client-supplied amounts.** Compute `amountMinor` strictly from backend DB plan/feature pricing.
- Call Razorpay `POST https://api.razorpay.com/v1/orders` with Basic Auth (`keyId:keySecret`), `amount: amountMinor`, `currency: 'INR'`, `receipt: orderId`, `notes: { tenantId, planCode, billingCycle, ... }`.
- Insert `platform_payment_orders` (`status: 'created'`) and return `{ success, orderId, gatewayOrderId, gateway, keyId, amountMinor, currency, planCode, billingCycle, ... }`.

### 2. `POST /api/billing/subscription/verify-payment`
- Require `razorpay_order_id`, `razorpay_payment_id`, `razorpay_signature`.
- Verify HMAC-SHA256(`${razorpay_order_id}|${razorpay_payment_id}`, KEY_SECRET) using constant-time comparison (`crypto.timingSafeEqual`).
- Execute **idempotent transactional activation** (`markPaymentVerifiedAndProvision`):
  - Begin DB transaction; acquire `FOR UPDATE` row locks on `tenants`, `platform_payment_orders` (scoped to `tenant_id`), and `customer_subscriptions`.
  - If `order.status === 'paid'`, return immediately (`alreadyProcessed: true`) without extending dates or duplicating history.
  - Read `planCode`, `billingCycle`, `amountMinor`, tier option, and `metadata` **authoritatively from the locked DB order**.
  - **Add-on order (`metadata.orderType === 'addon'`):** Enable `featureKey` in `module_overrides`, mark pending `addon_requests` approved, log `addon_approved` in `subscription_history`, and **preserve existing plan, start date, and expiry date**.
  - **Plan order:**
    - **Early renewal** (active paid same-plan with `expiry_date > now`): preserve `start_date` and set `new_expiry = existing_expiry + durationDays`.
    - **Expired / Trial-to-paid / Plan change / New:** `start_date = server now()`, `expiry_date = now + durationDays`.
  - Update `platform_payment_orders` (`status = 'paid'`), `tenants`, `customer_subscriptions`, and insert one `subscription_history` row.
  - **Provisioning Separation:** Never hold DB locks during external network provisioning. If tenant DB provisioning is asynchronous/slow (e.g. Neon DB creation), race provisioning against a short budget (e.g. `400ms`) so `verify-payment` returns fast (`provisioningStatus: 'provisioning'`) while provisioning finishes in the background. If provisioning fails, preserve `payment_status = 'paid'` and allow `retry-provisioning` without recharging.

### 3. `GET /api/billing/subscription/order/:orderId`
- Authenticated owner-only lookup scoped to `ctx.user.tenantId`.
- **Self-healing reconciliation:** If `order.status === 'created'` and Razorpay keys are configured, query `GET https://api.razorpay.com/v1/orders/${gatewayOrderId}/payments`; if a `captured` payment exists, run the idempotent activation function and return `status: 'paid'`, `paymentVerified: true`, and `subscription`.

### 4. `POST /api/billing/subscription/retry-provisioning`
- Requires `payment_status IN ('paid', 'waived', 'trial')`. Retries tenant DB readiness/provisioning without creating a new payment order.

### 5. `POST /api/webhooks/platform/razorpay`
- **Strictly require raw request body** (reject if missing; never fall back to `JSON.stringify(body)`).
- Verify `x-razorpay-signature` via `crypto.timingSafeEqual` with `PLATFORM_RAZORPAY_WEBHOOK_SECRET`.
- Deduplicate using `platform_payment_webhook_events.event_id`.
- `payment.captured` / `order.paid`: Call the same idempotent `markPaymentVerifiedAndProvision()`.
- `payment.failed`: Update `platform_payment_orders` (`WHERE gateway_order_id = ? AND status = 'created'`) to `status = 'failed'` with sanitized `failure_reason`. Never activate subscriptions.
- `refund.created` / `refund.processed` / `payment.refunded`: Log `refund_recorded` in `subscription_history` without destructively deleting customer data (follow target product's refund policy).

---

## PHASE 3 — REUSABLE FRONTEND CHECKOUT & ALL ENTRY POINTS

Create a single reusable checkout module (e.g., `types/payment`, `services/razorpayCheckout`, `components/payment/RazorpayCheckout`):

1. **SDK Loader:** Dynamically load `https://checkout.razorpay.com/v1/checkout.js` once (singleton promise + `<script>` existence check + clean retry on error).
2. **State Machine:** `idle` → `creating_order` → `loading_checkout` → `checkout_open` → `verifying_payment` / `checking_status` → `payment_success` | `provisioning_pending` | `provisioning_failed` | `payment_failed` | `payment_cancelled` | `error`.
3. **Race & Double-Click Protection:**
   - Concurrency lock preventing duplicate `create-order` calls or multiple Checkout modals.
   - **350ms `modal.ondismiss` grace window + `handlerInvoked` flag** so `handler()` always wins if Razorpay closes the modal right after payment.
   - Reset error/cancelled banners immediately when the user clicks `"Try Payment Again"`.
   - Automatic 2.5s polling of `GET /api/billing/subscription/order/:orderId` during `provisioning_pending` until `active` or `provisioning_failed`.
4. **Connect EVERY Customer-Facing Entry Point:**
   - **Direct Paid Registration:** Create account/tenant (`pending_payment`), store owner JWT, mount `<RazorpayCheckout />`, enter dashboard only on `onSuccess` (backend verified + workspace ready). Keep `"Pay Later"` restricted to `settings`/`subscription` tabs.
   - **Free Trial Registration:** Keep default trial option completely independent of Razorpay (no order created).
   - **Subscription Management (Trial-to-Paid, Renewal, Upgrade, Expired Reactivation):** Wire `<RazorpayCheckout />` into plan cards AND upgrade/renewal modals. Remove any synthetic references (e.g. `REN-${Date.now()}`).
   - **Add-On Feature Purchases (if supported):** Wire `<RazorpayCheckout />` with `featureKey` inside the add-on unlock modal.
   - **Pricing Failure Safety:** Never fall back to stale hardcoded prices; disable paid checkout with a `"Retry Loading Plans"` button if live pricing fails to load (while keeping the free trial available).
   - **Manual UPI/Bank Transfer Fallback (if retained):** Keep strictly separate and collapsible; never mark as paid without Developer/Admin approval.

---

## PHASE 4 — ELECTRON DESKTOP SECURITY (ONLY IF TARGET USES ELECTRON)

If the target product ships an Electron desktop wrapper:
1. Enforce `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, `webSecurity: true`.
2. **Popup Policy (`setWindowOpenHandler`):** Allow `about:blank` and `*.razorpay.com` (port `443`, no credentials) into a sandboxed child `BrowserWindow` with **no preload script** and `window.opener` preserved (needed for 3DS/Netbanking `postMessage`). Route validated `upi://pay?pa=...` to `shell.openExternal()`. Block `javascript:`, `data:`, `file:`, `intent:`, and arbitrary `https:` popups.
3. **Child Window Hardening (`did-create-window`):** Allow `https:`/`about:blank` redirects for dynamic bank 3DS/ACS pages, block `http:`/`file:`/`data:`/`javascript:`, **deny all nested popups**, and clean up listeners on `closed`.
4. **Main Window & IPC Hardening:** Lock `will-navigate`/`will-redirect` to exact trusted production origins (dev localhost/LAN only when `isDev === true`), remove production `certificate-error` TLS bypasses, validate `event.senderFrame` and URL in `save-server-url` IPC, and use a static `offline.html` + `offline.js` (restrictive CSP, `.textContent`/`.value` only, zero `innerHTML`).

---

## PHASE 5 — AUTOMATED TESTING & DELIVERABLE REPORT

Write automated tests (mocking Razorpay APIs/Checkout; never make real payments in automated tests) covering:
- Signature validation (valid, invalid, missing), cross-tenant rejection, non-owner `403` across all staff roles, unauthenticated `401`.
- Concurrent `verify-payment` + webhook idempotency (1 activation, 1 history row).
- Early renewal date extension, expired renewal, trial-to-paid, upgrade, and add-on unlock.
- `payment.failed` recording, `refund.*` logging, missing raw body rejection, duplicate webhook deduplication.
- Provisioning failure recovery (`retry-provisioning` without recharging).
- Frontend SDK singleton, cancel-then-retry state reset, ambiguous reconciliation, and pricing-failure gating.
- Electron URL/popup/TLS/IPC/XSS tests (if Electron is present).

Run typecheck, production build, all automated tests, and (if PostgreSQL binaries are available) real PostgreSQL integration tests. Produce a final implementation report documenting every file modified/created, test results, and any remaining manual Test Mode QA or production DB migration blockers.

