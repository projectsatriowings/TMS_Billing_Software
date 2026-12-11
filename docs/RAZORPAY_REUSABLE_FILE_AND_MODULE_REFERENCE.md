# Reusable Razorpay SaaS File & Module Reference

> **Source Project:** Atriowings Grocery Billing Software (`billing-platform` / `A2Z`)  
> **Purpose:** Classify every Razorpay-related file in the Grocery repository so engineers know what is reusable conceptually, what code can be adapted directly, what is Grocery-specific, what is Electron-specific, and what must be written per destination product.

---

## Classification Legend

1. **Reusable Concept / Pattern:** Architectural pattern, database contract, state machine, or security invariant that applies to any Atriowings SaaS billing software regardless of stack.
2. **Reusable Code With Adaptation:** Reference TypeScript/React/CJS code that can be ported with product-specific adjustments (auth middleware, plan catalog, DB query wrapper, styling).
3. **Grocery-Specific:** Business modules, UI views, or shop-level features unique to Grocery Billing Software (do not copy blindly).
4. **Electron-Specific (Only if Desktop App):** Required only if the destination product is packaged with Electron wrapping a remote web app.
5. **Destination-Specific:** Configuration, plan catalogs, add-on tariffs, and auth bindings that each destination product must define for itself.

---

## 1. Backend Files

| Grocery File Path | Key Symbols / Responsibilities | Classification | Adaptation Notes |
| --- | --- | --- | --- |
| `server/src/routes/tenantBilling.ts` | `markTenantPaymentVerifiedAndProvision`, `POST /api/billing/subscription/create-order`, `POST /api/billing/subscription/verify-payment`, `GET /api/billing/subscription/order/:orderId`, `POST /api/webhooks/platform/razorpay`, `POST /api/webhooks/platform/payment`, `GET /api/billing/subscription/provisioning-status`, `POST /api/billing/subscription/retry-provisioning` | **Reusable Code With Adaptation** | Core SaaS Razorpay order, HMAC verification, webhook idempotency, reconciliation, and add-on activation engine. Adapt DB helper (`pool`/`tx`), auth middleware, and provisioning hook if destination is single-DB. |
| `server/src/security.ts` | `verifyWebhookSignature(rawBody, signature, secret)` | **Reusable Code With Adaptation** | Uses `crypto.createHmac('sha256', secret)` + `crypto.timingSafeEqual`. Directly portable to any Node.js backend. |
| `server/src/env.ts` | `platformRazorpayKeyId`, `platformRazorpayKeySecret`, `platformRazorpayWebhookSecret`, `platformWebhookSecret`, `neonApiKey`, `neonProjectId`, `dbEncryptionKey`, `jwtSecret`, `jwtTtlSeconds` | **Reusable Concept / Pattern** + **Destination-Specific** | Keep exact env var names for consistency across Atriowings products. |
| `server/src/db/index.ts` | `createDB`, `tx()`, `migrate()`, `schema_migrations`, `pg_advisory_xact_lock(727274)` | **Reusable Code With Adaptation** | Transaction wrapper (`BEGIN`/`COMMIT`/`ROLLBACK` + `c.release()`) and advisory-locked migration runner. Adapt if destination uses Prisma/ORM or another SQL engine. |
| `server/src/db/schema.ts` (Subscription & Billing sections) | `subscription_plans`, `customer_subscriptions`, `subscription_history`, `platform_payment_orders`, `platform_payment_webhook_events`, `platform_feature_prices` (`v94`), `addon_requests` (`v95`), `pro_store_option`/`failure_reason`/`idx_platform_orders_gw_order_uq` (`v96`) | **Reusable Concept / Pattern** + **Reusable Code With Adaptation** | Payment tables (`platform_payment_orders`, `platform_payment_webhook_events`, `subscription_plans`, `customer_subscriptions`, `subscription_history`, `platform_feature_prices`, `addon_requests`) are core SaaS billing tables. Grocery POS tables in the same file are Grocery-specific. |
| `server/src/services/subscriptionService.ts` | `computeSubscriptionInfo`, `getTenantSubscription`, `manageCustomerSubscription`, `requestCustomerPlanChange`, `requestCustomerAddonFeature`, `decideCustomerAddonRequest`, `updateCustomerModuleOverrides` | **Reusable Code With Adaptation** | Implements trial, active/expired enforcement, early-renewal extension, plan-change/manual reference requests, and instant or admin-approved add-on unlocking. |
| `server/src/services/tenantProvisioningService.ts` | `provisionTenantDatabase`, `executeProvision` (`legacy_shared` vs Neon `active` / `provisioning_failed`) | **Reusable Concept / Pattern** (Multi-tenant DBs) / **Grocery-Specific** (Neon branching setup) | Required only if the destination provisions dedicated Neon DBs per tenant; otherwise replace with a lightweight tenant/workspace readiness check. |
| `server/src/routes/subscriptions.ts` | `assertDeveloper`, `assertCustomerOwner`, `GET /api/subscription/plans`, `GET /api/subscription/me`, `POST /api/subscription/me/renew`, `POST /api/subscription/me/addon`, `GET /api/subscription/feature-prices`, `/api/admin/*` | **Reusable Code With Adaptation** | Owner-only RBAC (`assertCustomerOwner`) and developer admin routes (`assertDeveloper`). |
| `server/src/routes/auth.ts` | `POST /api/auth/register` | **Reusable Concept / Pattern** + **Destination-Specific** | Shows how registration creates tenant + owner + JWT before Step 2 payment opens. |
| `server/src/services/razorpayService.ts`, `server/src/routes/paymentSettings.ts`, `server/src/routes/qrPayments.ts`, `server/src/routes/webhooks.ts` | Shop-level POS UPI QR payments for retail store customers | **Grocery-Specific** | **Do NOT mix** with platform SaaS Razorpay subscription billing. |

---

## 2. Shared Files

| Grocery File Path | Key Symbols / Responsibilities | Classification | Adaptation Notes |
| --- | --- | --- | --- |
| `shared/plans.ts` | `PLAN_FEATURES`, `DEFAULT_FEATURE_ADDON_PRICE_INR`, `ALWAYS_ACCESSIBLE_TABS = new Set(['settings', 'subscription'])`, `checkSubscriptionFeature`, `isTabAllowedBySubscription` | **Reusable Concept / Pattern** + **Destination-Specific** | Keep the feature-gating + `ALWAYS_ACCESSIBLE_TABS` concept so expired users can still open Subscription/Settings. Replace plan/feature keys & prices with destination product modules (e.g. Textiles/Medical modules). |

---

## 3. Frontend Files

| Grocery File Path | Key Symbols / Responsibilities | Classification | Adaptation Notes |
| --- | --- | --- | --- |
| `client/src/types/payment.ts` | Payment status union (`idle`, `creating_order`, `loading_sdk`, `checkout_open`, `verifying`, `reconciling`, `paid`, `provisioning_pending`, `failed`, `cancelled`), `CreateOrderParams` (with `featureKey`), `VerifyPaymentResponse`, `OrderStatusResponse`, `RazorpayCheckoutResult` | **Reusable Code With Adaptation** | Directly portable TypeScript contracts. |
| `client/src/services/razorpayCheckout.ts` | `loadRazorpaySdk()`, `openRazorpayModal()`, `RazorpayCheckoutController` (order creation, SDK load, modal open, HMAC verification, reconciliation, provisioning retry) | **Reusable Code With Adaptation** | Framework-agnostic TypeScript controller; works with React, Vue, or any browser frontend. |
| `client/src/components/payment/RazorpayCheckout.tsx` | `<RazorpayCheckout />` reusable React component | **Reusable Code With Adaptation** | Handles all states (`creating_order`, `verifying`, `reconciling`, `cancelled`, `failed`, `provisioning_pending`, `paid`), supports both plan & add-on (`featureKey`) payments, and resets cleanly on retry after cancel. |
| `client/src/api.ts` (Billing functions) | `api<T>`, `createSubscriptionPaymentOrder`, `verifySubscriptionPayment`, `fetchSubscriptionOrderStatus`, `retryTenantProvisioning` | **Reusable Code With Adaptation** | Thin authenticated fetch wrappers for the 4 billing endpoints. |
| `client/src/components/RegisterWizard.tsx` | Two-step onboarding: Step 1 business/owner + 7-day trial or paid plan; Step 2 `<RazorpayCheckout />` + manual reference fallback + Pay Later | **Reusable Concept / Pattern** + **Destination-Specific** | Port the Step 1 -> JWT -> Step 2 `<RazorpayCheckout />` flow and fallback pricing alignment; adapt business fields to destination software. |
| `client/src/components/settings/SubscriptionManagementView.tsx` | Current subscription summary, Plan Feature Entitlements grid, Unlock Add-on Feature modal (`<RazorpayCheckout featureKey=... />`), Available Plans cards, Plan Renewal/Upgrade modal (`<RazorpayCheckout />`), Provisioning retry banner | **Reusable Code With Adaptation** | Port the 3-entry-point layout (inline checkout, Plan Renewal/Upgrade modal, Add-on modal) and provisioning banner. |

---

## 4. Electron & Packaging Files

| Grocery File Path | Key Symbols / Responsibilities | Classification | Adaptation Notes |
| --- | --- | --- | --- |
| `electron/main.cjs` | `LIVE_PRODUCTION_URL`, `BrowserWindow` (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`), `setWindowOpenHandler`, isolated payment child windows (no preload, nested popups blocked), `did-fail-load` -> `offline.html`, strict `certificate-error`, IPC sender validation for `saveServerUrl` | **Electron-Specific (Only if Desktop App)** | Reuse if destination ships a Windows Electron wrapper around a hosted/remote web app. |
| `electron/urlPolicy.cjs` | `isTrustedAppUrl()`, `classifyPopupUrl()`, `isAllowedPaymentWindowUrl()`, `isSafeExternalUrl()`, UPI `upi://pay` validation | **Electron-Specific (Only if Desktop App)** | Update trusted production origin(s) for the destination product. |
| `electron/preload.cjs` | Safe `contextBridge` `window.electronAPI` exposure | **Electron-Specific (Only if Desktop App)** | Never expose secrets or Node APIs. |
| `electron/offline.html` & `electron/offline.js` | Static CSP-hardened offline fallback page (`textContent`/`URLSearchParams` only, zero `innerHTML`) | **Electron-Specific (Only if Desktop App)** | Prevents `data:text/html` XSS; directly reusable with product branding updates. |

---

## 5. Deployment & Ops Files

| Grocery File Path | Key Symbols / Responsibilities | Classification | Adaptation Notes |
| --- | --- | --- | --- |
| `scripts/deploy.sh` & `ecosystem.config.cjs` | VPS build (`ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install`, `npm run build`), PM2 restart, `/api/health` check | **Reusable Concept / Pattern** + **Destination-Specific** | Standardize VPS deployment and health verification across products. |
| `package.json` | Node `>=22.5`, `pg`, `build`, `migrate`, `electron:build` | **Destination-Specific** | Reference for script conventions; note `razorpay` npm SDK is **not** required on backend (uses native `fetch`). |

