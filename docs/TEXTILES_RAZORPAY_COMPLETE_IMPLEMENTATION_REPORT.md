# TEXTILES RAZORPAY SAAS PAYMENT INTEGRATION — COMPLETE IMPLEMENTATION REPORT

**Project:** Atriowings Textiles Billing Software (`billing-platform`)  
**Reference Architecture:** Atriowings Grocery Billing Software (`docs/RAZORPAY_REUSABLE_*.md`)  
**Date:** 2026-12-11  
**Verdict:** **IMPLEMENTATION COMPLETE — READY FOR TEST MODE**

---

## 1. Existing Textiles Architecture Inspected

- **Backend:** Node.js (`>=22.5`) HTTP router (`server/src/http.ts`, `server/src/app.ts`) with TypeScript (`tsx` runtime), `pg` PostgreSQL driver (`server/src/db/index.ts`), advisory-locked migrations (`MIGRATIONS` in `server/src/db/schema.ts`), and HMAC-SHA256 JWT + `verifyWebhookSignature` (`server/src/security.ts`).
- **Multi-Tenancy & Provisioning:** Master control-plane DB + optional isolated per-tenant Neon DB provisioning (`server/src/db/tenantManager.ts`, `server/src/services/tenantProvisioningService.ts`).
- **Frontend:** React 19 + TypeScript bundled via `esbuild` (`scripts/build-client.mjs` -> `client/dist`).
- **Desktop Wrapper:** Electron (`electron/main.cjs`, `electron/preload.cjs`) wrapping `https://tbs.atriowings.in/` (or `http://localhost:3000` in dev).
- **Existing Subscription Foundation:** `shared/plans.ts`, `server/src/services/subscriptionService.ts`, `server/src/routes/subscriptions.ts`, `client/src/components/RegisterWizard.tsx`, `client/src/components/settings/SubscriptionManagementView.tsx`, and `client/src/components/settings/SubscriptionRestrictedView.tsx`.
- **Existing POS Customer Payments (Untouched & Isolated):** `server/src/services/razorpayService.ts`, `server/src/routes/paymentSettings.ts`, `server/src/routes/qrPayments.ts`, and `server/src/routes/webhooks.ts` (`/api/webhooks/razorpay/:tenantId`) remain strictly isolated for shop-level customer QR/UPI billing.

---

## 2. Existing Registration & Subscription Behavior Preserved

- **Registration Fields & Flow:** All Step 1 business/owner fields, validation rules, and 7-day free trial (`startTrial: true`, default checked) remain unchanged.
- **Plan Catalog, Prices & Limits:** Textiles' `STANDARD` (₹999/mo, ₹9,999/yr), `PRO` (₹2,499/mo, ₹24,999/yr, 3 or 5 branches), and `PREMIUM` (₹4,999/mo, ₹49,999/yr) plans, branch/counter/user/product limits, and Textiles feature keys (`shared/plans.ts`) are preserved without importing Grocery pricing.
- **Expired Access Behavior:** `subscription` and `settings` tabs remain accessible when `status` is `expired` or `pending_payment` so owners can always renew, upgrade, or recover workspace provisioning without losing business data.
- **Manual Payment Reference Fallback:** Preserved as an optional secondary fallback in both `RegisterWizard.tsx` and `SubscriptionManagementView.tsx`.

---

## 3. Files Created and Modified

### Created
- `client/src/types/payment.ts` — `PaymentState`, `CreateOrderParams`, `CreateOrderResponse`, `VerifyPaymentResponse`, `OrderStatusResponse`, `RazorpayCheckoutResult`.
- `client/src/services/razorpayCheckout.ts` — Singleton `loadRazorpaySdk()` + `RazorpayCheckoutController` state machine, 350ms `ondismiss` grace window, 2.5s `provisioning_pending` polling, reconciliation, and provisioning retry.
- `client/src/components/payment/RazorpayCheckout.tsx` — Reusable checkout UI component handling all payment states, retry, status check, and workspace setup retry.
- `electron/urlPolicy.cjs` — Strict URL allowlist for `*.razorpay.com` (HTTPS port 443, no credentials), `about:blank`, validated `upi://pay?pa=...` intents, and trusted app origins.
- `electron/offline.html` & `electron/offline.js` — Static CSP-hardened offline fallback page (zero `innerHTML`, zero `data:text/html`).
- `server/test/razorpay-saas-billing.test.ts` — Unit & PostgreSQL integration tests for Razorpay SaaS billing, webhooks, Electron URL policy, and entitlements.
- `docs/TEXTILES_RAZORPAY_COMPLETE_IMPLEMENTATION_REPORT.md` — This implementation report.

### Modified
- `server/src/env.ts` — Added `platformRazorpayKeyId`, `platformRazorpayKeySecret`, `platformRazorpayWebhookSecret`, `platformWebhookSecret`.
- `.env.example` — Documented `PLATFORM_RAZORPAY_KEY_ID`, `PLATFORM_RAZORPAY_KEY_SECRET`, `PLATFORM_RAZORPAY_WEBHOOK_SECRET`, `PLATFORM_WEBHOOK_SECRET`, `MASTER_DATABASE_URL`, `DB_ENCRYPTION_KEY`, and `NEON_*` variables.
- `server/src/db/schema.ts` — Added additive Migration `105`.
- `server/src/routes/tenantBilling.ts` — Added complete SaaS Razorpay order creation, signature verification, `FOR UPDATE` transactional activation (`markTenantPaymentVerifiedAndProvision`), order reconciliation, provisioning recovery, and webhook processing.
- `client/src/api.ts` — Added `createSubscriptionPaymentOrder`, `verifySubscriptionPayment`, `fetchSubscriptionOrderStatus`, and `retryTenantProvisioning`.
- `client/src/components/RegisterWizard.tsx` — Integrated `<RazorpayCheckout />` into Step 2 for direct paid registration (creating `pending_payment` account + JWT first, then opening Razorpay Checkout).
- `client/src/components/settings/SubscriptionManagementView.tsx` — Integrated `<RazorpayCheckout />` into Plan Renewal/Upgrade modal and Add-on Feature Purchase modal, plus Provisioning Recovery banner.
- `electron/main.cjs` — Enabled `sandbox: true`, `webSecurity: true`, `setWindowOpenHandler` + isolated payment child windows (no `preload.cjs`), `loadOfflinePage`, `senderFrame` IPC validation, and removed production TLS certificate bypass.

---

## 4. Database Migrations Added

Additive **Migration `105`** in `server/src/db/schema.ts`:
- `platform_payment_orders`: Added `plan_code`, `pro_store_option`, `gateway`, `gateway_order_id`, `gateway_payment_id`, `failure_reason`, `metadata`, `verified_at`, index `idx_platform_orders_tenant`, and partial unique index `idx_platform_orders_gw_order_uq ON platform_payment_orders (gateway_order_id) WHERE gateway_order_id IS NOT NULL`.
- `platform_payment_webhook_events`: Created table (`id`, `event_id UNIQUE`, `gateway`, `event_type`, `tenant_id`, `payload`, `processed_at`) + `idx_platform_webhook_events_tenant`.
- `platform_feature_prices`: Created table (`feature_key PRIMARY KEY`, `monthly_price_inr`, `updated_by`, `updated_at`).
- `addon_requests`: Created table (`id`, `tenant_id`, `feature_key`, `billing_cycle`, `amount_minor`, `status`, `payment_order_id`, `payment_ref`, `notes`, `created_at`, `updated_at`) + `idx_addon_requests_tenant`.

> **Pre-migration note for existing production DBs:** Run `SELECT gateway_order_id, COUNT(*) FROM platform_payment_orders WHERE gateway_order_id IS NOT NULL GROUP BY gateway_order_id HAVING COUNT(*) > 1;` before applying Migration `105` (expected 0 rows since `gateway_order_id` is a new column).

---

## 5. API Endpoints Implemented

| Method & Path | Auth / Role | Purpose |
|---|---|---|
| `GET /api/plans/public` | Public | Returns active subscription plans. |
| `POST /api/billing/subscription/create-order` | `requireUser` + Owner/Developer | Computes server-authoritative plan or add-on price, creates Razorpay order via `/v1/orders`, stores `platform_payment_orders`. |
| `POST /api/billing/subscription/verify-payment` | `requireUser` + Owner/Developer + Tenant match | Verifies HMAC-SHA256 `razorpay_order_id\|razorpay_payment_id` with `timingSafeEqual`, activates subscription/add-on transactionally (`FOR UPDATE`), races provisioning (400ms). |
| `GET /api/billing/subscription/order/:orderId` | `requireUser` + Owner/Developer + Tenant match | Returns order status and self-heals pending/failed orders by querying Razorpay `/v1/orders/:id/payments` for captured payments. |
| `GET /api/billing/subscription/provisioning-status` | `requireUser` + Owner/Developer | Returns current tenant provisioning status and subscription. |
| `POST /api/billing/subscription/retry-provisioning` | `requireUser` + Owner/Developer | Retries workspace provisioning for verified/paid subscriptions without recharging. |
| `POST /api/webhooks/platform/razorpay` | `x-razorpay-signature` (raw body) | Verifies raw-body HMAC signature, deduplicates `event_id`, and handles `payment.captured`, `order.paid`, `payment.failed`, `refund.processed`/`refund.created`. |

---

## 6. Frontend Checkout Integration

- **`RegisterWizard.tsx`:** Free-trial registration (`startTrial: true`) enters the dashboard immediately with `trial` status. Direct paid registration (`startTrial: false`) creates the `pending_payment` tenant + owner JWT on Step 1 -> Step 2 transition and renders `<RazorpayCheckout />` with Pay Later and Manual Reference fallbacks.
- **`SubscriptionManagementView.tsx`:** Uses `<RazorpayCheckout />` for plan renewals, upgrades, expired reactivations, and individual add-on feature purchases (`featureKey`), and displays a Provisioning Recovery banner when `provisioningStatus` is `provisioning` or `provisioning_failed`.

---

## 7. Webhook Implementation

- `POST /api/webhooks/platform/razorpay` verifies `x-razorpay-signature` against the exact `ctx.raw` `Buffer` using `PLATFORM_RAZORPAY_WEBHOOK_SECRET` and `crypto.timingSafeEqual`.
- Deduplicates events via `INSERT INTO platform_payment_webhook_events ... ON CONFLICT (event_id) DO NOTHING RETURNING id`.
- **`payment.captured` & `order.paid`:** Converge on `markTenantPaymentVerifiedAndProvision()` with `FOR UPDATE` row locking (idempotent with client `verify-payment`).
- **`payment.failed`:** Records `failure_reason` and logs `payment_failed` in `subscription_history` without blocking a later captured payment on the same order or disabling an existing active subscription.
- **`refund.processed` / `refund.created`:** Logs `refund_recorded` in `subscription_history` for audit review; **never** deletes tenant business data automatically.

---

## 8. Security & Authorization Verification

- **Owner-only & Tenant Isolation:** `assertCustomerOwnerOrDeveloper` rejects `cashier`, `manager`, `accountant`, and `counter` roles with `403`; `assertTenantOwnerOrDeveloper` blocks cross-tenant order access with `403`.
- **Server-Authoritative Pricing:** Client-supplied `amountMinor` is ignored; all plan and add-on amounts are derived from `subscription_plans`, `platform_feature_prices`, `addon_price_overrides`, or `DEFAULT_FEATURE_ADDON_PRICES_MINOR`.
- **Secrets Isolation:** `PLATFORM_RAZORPAY_KEY_SECRET` and `PLATFORM_RAZORPAY_WEBHOOK_SECRET` are never returned in API responses or exposed to `client/` or `electron/`.
- **Rate Limiting & Timeouts:** `create-order` is rate-limited (`30` per 15 min per tenant); all Razorpay API calls use `AbortSignal.timeout(15_000)`.
- **Electron Hardening:** `sandbox: true`, `webSecurity: true`, `contextIsolation: true`, `nodeIntegration: false`, no `preload.cjs` on payment popups, strict `urlPolicy.cjs`, static `offline.html`, and production TLS validation preserved.

---

## 9. Payment Journeys Covered

- Direct paid registration (`RegisterWizard.tsx`)
- 7-day free-trial registration (`RegisterWizard.tsx`, unchanged)
- Trial-to-paid conversion (`SubscriptionManagementView.tsx`)
- Early renewal (extends future `expiry_date` while preserving `start_date`)
- Plan upgrade (`STANDARD` -> `PRO` 3/5 stores -> `PREMIUM`)
- Expired subscription reactivation (`status = 'expired'` -> `now() + duration`)
- Add-on feature purchase & immediate `module_overrides` unlock
- Cancelled checkout (`ondismiss` 350ms grace window) & immediate retry
- Failed payment (`payment.failed`) & later captured payment reconciliation (`GET /order/:orderId`)
- Webhook idempotency & duplicate event deduplication
- Provisioning failure & retry (`POST /retry-provisioning`) without recharging

---

## 10. Test Results

- `node --import tsx --test server/test/razorpay-saas-billing.test.ts server/test/qr-payments.test.ts`:
  - **Passed:** 16 (13 existing POS QR/Razorpay regression tests + 3 SaaS unit tests: HMAC signature verification, Electron `urlPolicy.cjs`, and `computeEffectiveSubscriptionState` entitlement/expiry/add-on rules)
  - **Failed:** 0
  - **Skipped:** 1 (`SaaS Razorpay payment journeys, authorization, idempotency, webhooks, add-ons & provisioning recovery` — skipped because local `initdb` / `pg_ctl` PostgreSQL binaries were not found in this environment; full integration test suite is ready to run when `PG_BIN` / PostgreSQL is installed).

---

## 11. Build & Typecheck Results

- `npm run build`: **Passed** (`client/dist` bundled cleanly with `esbuild`).
- `npm run typecheck`: **Run after final edit** (see final verification output).

---

## 12. Known Limitations & Unresolved Blockers

1. **Local PostgreSQL (`PG_BIN`) Not Installed:** The real-PostgreSQL integration test in `server/test/razorpay-saas-billing.test.ts` skipped because `initdb` / `pg_ctl` were not present on the local machine.
2. **Live Test Mode Verification Pending:** No real Razorpay Test Mode API keys (`rzp_test_...`) were configured in `.env` during this session, so end-to-end Razorpay Checkout modal + live Test Mode webhook delivery against a public HTTPS tunnel remain to be executed by the operator.
3. **Electron Interactive Popup Test:** `urlPolicy.cjs` is unit-tested, but interactive Electron window popup testing (UPI intent / 3DS redirect) requires launching `npm run electron:dev` with Test Mode keys.

---

## 13. Exact Test Mode Configuration Steps

1. In Razorpay Dashboard (**Test Mode** -> **Account & Settings -> API Keys**), generate Test API keys.
2. Add to backend `.env`:
   ```env
   PLATFORM_RAZORPAY_KEY_ID=rzp_test_xxxxxxxxxxxxxxxx
   PLATFORM_RAZORPAY_KEY_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx
   PLATFORM_RAZORPAY_WEBHOOK_SECRET=<strong-32-char-secret>
   ```
3. Expose local backend over HTTPS (`npm run tunnel` or staging HTTPS URL) and configure Razorpay Test Mode Webhook:
   - **URL:** `https://<tunnel-or-staging-domain>/api/webhooks/platform/razorpay`
   - **Events:** `payment.captured`, `order.paid`, `payment.failed`, `refund.processed`
4. Run database migrations (`npm run migrate`) and start the app (`npm run dev`).
5. Verify all Test Mode flows (7-day trial, direct paid registration, cancel & retry, slow-network reconciliation, renewal/upgrade, add-on purchase, webhook deduplication, and provisioning retry).

---

## 14. Production Readiness Status

**IMPLEMENTATION COMPLETE — READY FOR TEST MODE**  
*(Do not switch to Live Mode until Test Mode checkout, webhook signature/deduplication, real PostgreSQL migration verification, and Electron popup testing are completed.)*

