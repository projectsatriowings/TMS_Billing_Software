# Reusable Razorpay SaaS Payment Extraction Report

> **Source Repository:** Atriowings Grocery Billing Software (`c:\atriowings-projects\Billing_Software_grocery`)  
> **Task Mode:** Strictly Read-Only Extraction & Documentation  
> **Output Directory:** `docs/`

---

## 1. Executive Summary

The complete, production-hardened Razorpay SaaS subscription and add-on payment architecture in the Grocery Billing Software has been inspected directly from the current source code and extracted into reusable documentation for other Atriowings billing software products (Textiles, Medical, and other retail/business billing applications).

No application source files, configuration files, `.env` files, or databases were modified during this extraction task.

---

## 2. Exact Source Files Inspected

### Backend & Shared
- `server/src/routes/tenantBilling.ts` — Order creation (`create-order`), payment verification (`verify-payment`), order reconciliation (`GET /order/:orderId`), Razorpay & legacy webhooks (`POST /api/webhooks/platform/razorpay`, `POST /api/webhooks/platform/payment`), provisioning status & retry (`provisioning-status`, `retry-provisioning`), and transactional `markTenantPaymentVerifiedAndProvision()`.
- `server/src/routes/subscriptions.ts` — Customer owner & developer RBAC (`assertCustomerOwner`, `assertDeveloper`), `GET /api/subscription/plans`, `GET /api/subscription/me`, `POST /api/subscription/me/renew`, `POST /api/subscription/me/addon`, `GET /api/subscription/feature-prices`, and `/api/admin/*`.
- `server/src/routes/auth.ts` — `POST /api/auth/register` (tenant + owner creation + JWT issuance before Step 2 checkout).
- `server/src/services/subscriptionService.ts` — `computeSubscriptionInfo`, `getTenantSubscription`, `manageCustomerSubscription`, `requestCustomerPlanChange`, `requestCustomerAddonFeature`, `decideCustomerAddonRequest`, `updateCustomerModuleOverrides`.
- `server/src/services/tenantProvisioningService.ts` — `provisionTenantDatabase`, `executeProvision` (`legacy_shared` vs Neon dedicated DB provisioning & recovery).
- `server/src/security.ts` — `verifyWebhookSignature()` using `crypto.createHmac('sha256', secret)` + `crypto.timingSafeEqual`.
- `server/src/env.ts` & `.env.example` — Platform Razorpay, Webhook, Neon, and DB encryption environment variable definitions.
- `server/src/db/index.ts` & `server/src/db/schema.ts` — `tx()` transaction helper, `migrate()` advisory lock runner, and tables `subscription_plans`, `customer_subscriptions`, `subscription_history`, `platform_payment_orders`, `platform_payment_webhook_events`, `platform_feature_prices` (`v94`), `addon_requests` (`v95`), plus `pro_store_option`, `failure_reason`, and `idx_platform_orders_gw_order_uq` (`v96`).
- `shared/plans.ts` — `PLAN_FEATURES`, `DEFAULT_FEATURE_ADDON_PRICE_INR`, `ALWAYS_ACCESSIBLE_TABS`, `checkSubscriptionFeature`, `isTabAllowedBySubscription`.

### Frontend
- `client/src/types/payment.ts` — Checkout state machine types and request/response interfaces (including `featureKey` add-on support).
- `client/src/services/razorpayCheckout.ts` — `loadRazorpaySdk()`, `openRazorpayModal()`, `RazorpayCheckoutController`.
- `client/src/components/payment/RazorpayCheckout.tsx` — Reusable `<RazorpayCheckout />` UI component handling create-order, SDK loading, modal open, verification, reconciliation, cancellation retry, and provisioning retry.
- `client/src/api.ts` — Authenticated API client (`api<T>`) and billing wrappers (`createSubscriptionPaymentOrder`, `verifySubscriptionPayment`, `fetchSubscriptionOrderStatus`, `retryTenantProvisioning`).
- `client/src/components/RegisterWizard.tsx` — Step 1 registration/plan/trial selection -> JWT -> Step 2 `<RazorpayCheckout />` + manual reference fallback + Pay Later.
- `client/src/components/settings/SubscriptionManagementView.tsx` — Inline `<RazorpayCheckout />`, Plan Renewal/Upgrade modal, Unlock Add-on Feature modal, and Provisioning recovery banner.

### Electron & Deployment
- `electron/main.cjs`, `electron/urlPolicy.cjs`, `electron/preload.cjs`, `electron/offline.html`, `electron/offline.js` — Remote-URL Electron wrapper, strict `setWindowOpenHandler`, isolated payment child windows (no preload, no nested popups), static CSP-hardened offline fallback, strict production TLS validation, and IPC sender validation.
- `package.json`, `scripts/deploy.sh`, `ecosystem.config.cjs` — Build, migration, and PM2 VPS deployment scripts.

---

## 3. Summary of Extracted Architecture & Capabilities

1. **Zero-Dependency Razorpay Backend Integration:** Uses native Node `fetch` (`>=22.5`) against `https://api.razorpay.com/v1/orders` and `https://api.razorpay.com/v1/orders/:id/payments` with Basic Auth (`PLATFORM_RAZORPAY_KEY_ID:PLATFORM_RAZORPAY_KEY_SECRET`), avoiding third-party Razorpay SDK lock-in.
2. **Authoritative Server-Side Pricing:** Client-supplied amounts are never trusted. The backend resolves plan prices (`STANDARD`, `PRO` 3/5 stores, `PREMIUM`, `MONTHLY`/`YEARLY`) and add-on prices (`platform_feature_prices` / `DEFAULT_FEATURE_ADDON_PRICE_INR`) server-side.
3. **Transactional Idempotency & Concurrency Safety:** `markTenantPaymentVerifiedAndProvision()` runs inside a PostgreSQL transaction (`BEGIN`/`COMMIT`/`ROLLBACK`) with `SELECT ... FOR UPDATE` row locking on `platform_payment_orders` and a unique partial index on `gateway_order_id`, preventing double-activation or double-expiry-extension across concurrent `verify-payment` and webhook deliveries.
4. **Add-on Feature Instant Unlock:** Passing `featureKey` to `create-order` allows existing customers to purchase locked modules via Razorpay without upgrading their entire base plan; verification immediately updates `module_overrides` in `customer_subscriptions`.
5. **Cancellation & Slow-Verification Recovery:** Frontend `RazorpayCheckoutController` supports immediate retry after `ondismiss` cancellation (resetting state cleanly) and `GET /order/:orderId` reconciliation (which polls Razorpay's payments endpoint if an order is still pending).
6. **Provisioning Isolation & Recovery:** External Neon DB provisioning runs outside the payment transaction lock; if provisioning fails, the verified `paid` state is preserved and the user can retry via `POST /api/billing/subscription/retry-provisioning` without paying again.
7. **Electron Payment Window Hardening:** Payment popups (`*.razorpay.com` / `about:blank`) open in isolated child windows (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, no preload, nested popups denied, `upi://pay` validated for `shell.openExternal`), while offline fallback uses a static `offline.html` + `offline.js` with `textContent` only.

---

## 4. Deliverables Created

All five reusable documentation files have been created in `docs/`:

1. `docs/RAZORPAY_REUSABLE_PAYMENT_ARCHITECTURE.md` — Complete reference architecture, 16 logical modules, database schema & status enums, API contracts, security invariants, and 9 Mermaid diagrams.
2. `docs/RAZORPAY_REUSABLE_IMPLEMENTATION_SUPER_PROMPT.md` — Self-contained, stack-adaptable Antigravity implementation super prompt for target repositories.
3. `docs/RAZORPAY_REUSABLE_ENVIRONMENT_AND_DEPLOYMENT_GUIDE.md` — Test Mode & Live Mode setup, environment variables, webhook configuration, secret management, PostgreSQL migration prechecks, and production readiness checklist.
4. `docs/RAZORPAY_REUSABLE_FILE_AND_MODULE_REFERENCE.md` — Classification of every Grocery source file into reusable concepts, reusable code with adaptation, Grocery-specific, Electron-specific, and destination-specific.
5. `docs/RAZORPAY_REUSABLE_IMPLEMENTATION_EXTRACTION_REPORT.md` — This extraction summary and verification record.

---

## 5. Missing Source Information & Scope Boundaries

- **Live / Production Database State:** No queries were executed against a live production database during this read-only documentation task.
- **Live Payments & Deployments:** No test/live payments or VPS deployments were executed during this task.
- **Source Code Preservation:** No `.ts`, `.tsx`, `.cjs`, `.js`, `.html`, `.json`, or `.env` files in the Grocery repository were modified.

