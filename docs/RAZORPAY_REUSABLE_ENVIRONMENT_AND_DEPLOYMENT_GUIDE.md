# Reusable Razorpay SaaS Environment, Webhook & Deployment Guide

> **Reference Source:** Atriowings Grocery Billing Software (`billing-platform` / `A2Z`)  
> **Purpose:** Guide for configuring Test Mode, Live Mode, webhooks, secret management, PostgreSQL migrations, and deployment when reusing the Razorpay SaaS subscription & add-on payment architecture in other Atriowings billing software products.  
> **Note:** This guide documents variable names, endpoints, and procedures without exposing actual secret values.

---

## 1. Environment Variables Reference

Based on `.env.example` and `server/src/env.ts` in the Grocery reference implementation:

| Variable | Required For | Scope | Description |
| --- | --- | --- | --- |
| `PLATFORM_RAZORPAY_KEY_ID` | Razorpay Order Creation & Checkout | Backend + Returned to Frontend in `create-order` | Razorpay Key ID (`rzp_test_...` for Test Mode, `rzp_live_...` for Live Mode). Safe to pass to Checkout JS. |
| `PLATFORM_RAZORPAY_KEY_SECRET` | Razorpay Orders API, Payments API, Signature Verification | **Backend Only** | Razorpay Key Secret used for Basic Auth to `api.razorpay.com/v1/*` and HMAC-SHA256 verification of `razorpay_order_id\|razorpay_payment_id`. **Never expose in frontend, Electron, logs, or responses.** |
| `PLATFORM_RAZORPAY_WEBHOOK_SECRET` | Razorpay Webhook Verification | **Backend Only** | Secret configured in Razorpay Dashboard -> Webhooks, used to verify `x-razorpay-signature` against raw JSON body. |
| `PLATFORM_WEBHOOK_SECRET` | Legacy / Generic Platform Webhook | **Backend Only** | Secondary/legacy shared secret (`x-platform-signature`) for `POST /api/webhooks/platform/payment`. |
| `DATABASE_URL` | Master DB / Shared DB | **Backend Only** | PostgreSQL connection string. |
| `MASTER_DATABASE_URL` | Multi-Tenant Master DB | **Backend Only** | PostgreSQL connection string for Master DB (falls back to `DATABASE_URL` if unset). |
| `DB_ENCRYPTION_KEY` | Tenant DB URL Encryption | **Backend Only** | AES-256-GCM key used to encrypt/decrypt `tenants.db_url_encrypted` when using dedicated per-tenant DBs. |
| `NEON_API_KEY` | Dedicated Tenant Provisioning (if using Neon) | **Backend Only** | Neon API key for automatic database/branch provisioning. |
| `NEON_PROJECT_ID` | Dedicated Tenant Provisioning | **Backend Only** | Neon project ID. |
| `NEON_BRANCH_ID` | Dedicated Tenant Provisioning | **Backend Only** | Optional Neon parent branch ID. |
| `NEON_PROVISION_MODE` | Dedicated Tenant Provisioning | **Backend Only** | `database` or `branch` (or `legacy_shared` fallback when Neon env vars are unset). |
| `NEON_REGION_ID` | Dedicated Tenant Provisioning | **Backend Only** | Neon region (e.g., `aws-ap-south-1`). |
| `JWT_SECRET` | Owner/User Authentication | **Backend Only** | Secret for signing owner & user JWTs. |
| `PORT` | HTTP Server | **Backend Only** | Backend HTTP port (e.g. `3000`). |
| `PUBLIC_URL` | Public Base URL | **Backend Only** | Public HTTPS URL of the backend (used for links/tunneling awareness). |

---

## 2. Test Mode Setup (Local Development & Staging)

1. **Generate Test API Keys in Razorpay Dashboard:**
   - Switch Razorpay Dashboard to **Test Mode**.
   - Go to **Account & Settings -> API Keys -> Generate Test Key**.
   - Set in backend `.env`:
     ```env
     PLATFORM_RAZORPAY_KEY_ID=rzp_test_xxxxxxxxxxxxxxxx
     PLATFORM_RAZORPAY_KEY_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx
     ```
2. **Configure Test Webhook:**
   - If testing locally on `localhost:3000`, Razorpay cannot reach `localhost` directly.
   - Expose your local backend via an HTTPS tunnel (e.g., Cloudflare Tunnel `trycloudflare.com` or ngrok), or test against a staging VPS URL.
   - In Razorpay Dashboard (**Test Mode -> Account & Settings -> Webhooks -> + Add New Webhook**):
     - **Webhook URL:** `https://<your-tunnel-or-staging-domain>/api/webhooks/platform/razorpay`
     - **Secret:** Generate a strong random string (e.g. 32+ characters) and set the exact same value in `.env` as `PLATFORM_RAZORPAY_WEBHOOK_SECRET`.
     - **Active Events:** Select:
       - `payment.captured`
       - `order.paid`
       - `payment.failed`
       - `refund.processed`
3. **Important Notes for Local Testing:**
   - In Test Mode, client-side verification (`POST /api/billing/subscription/verify-payment`) works even without webhooks, **but** webhook delivery tests require the public HTTPS URL.
   - Never commit `.env` with real or test keys to version control.

---

## 3. Live Mode Setup (Production)

1. **Generate Live API Keys in Razorpay Dashboard:**
   - Ensure KYC and business activation are complete in Razorpay.
   - Switch Razorpay Dashboard to **Live Mode**.
   - Go to **Account & Settings -> API Keys -> Generate Live Key**.
   - Configure on production VPS `.env`:
     ```env
     PLATFORM_RAZORPAY_KEY_ID=rzp_live_xxxxxxxxxxxxxxxx
     PLATFORM_RAZORPAY_KEY_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx
     ```
2. **Configure Live Webhook:**
   - In Razorpay Dashboard (**Live Mode -> Account & Settings -> Webhooks -> + Add New Webhook**):
     - **Webhook URL:** `https://<production-domain>/api/webhooks/platform/razorpay`
     - **Secret:** High-entropy secret matching `PLATFORM_RAZORPAY_WEBHOOK_SECRET` on the production server. (Use a different secret from Test Mode.)
     - **Active Events:**
       - `payment.captured`
       - `order.paid`
       - `payment.failed`
       - `refund.processed`
3. **IP / Firewall Considerations:**
   - Ensure your production reverse proxy (Nginx/Caddy/Cloudflare) forwards `POST /api/webhooks/platform/razorpay` with the **raw request body intact** and preserves the `x-razorpay-signature` header.
   - Do not parse or re-serialize JSON before signature verification; HMAC-SHA256 verification must run on the exact raw bytes received.

---

## 4. Secret Management Rules

- **Zero Secrets in Client / Desktop App:**
  - `PLATFORM_RAZORPAY_KEY_SECRET` and `PLATFORM_RAZORPAY_WEBHOOK_SECRET` must **never** appear in `client/`, `shared/`, `electron/main.cjs`, `electron/preload.cjs`, Vite/esbuild `define` blocks, or packaged installers.
  - Only `keyId` (`PLATFORM_RAZORPAY_KEY_ID`, which is public by Razorpay design) is returned by `POST /api/billing/subscription/create-order` for initializing `window.Razorpay(options)`.
- **Log Redaction:**
  - Never log `PLATFORM_RAZORPAY_KEY_SECRET`, `PLATFORM_RAZORPAY_WEBHOOK_SECRET`, Basic Auth headers, or full `DATABASE_URL` strings.
  - Log only safe identifiers (`orderId`, `gatewayOrderId`, `gatewayPaymentId`, `tenantId`, `eventType`).

---

## 5. Database Migration Guidance

When deploying the payment schema to an existing production PostgreSQL database (including migration equivalents of Grocery's `v94`, `v95`, `v96`):

1. **Pre-Migration Duplicate Check (CRITICAL before adding unique index on `gateway_order_id`):**
   ```sql
   SELECT gateway_order_id, COUNT(*)
   FROM platform_payment_orders
   WHERE gateway_order_id IS NOT NULL
   GROUP BY gateway_order_id
   HAVING COUNT(*) > 1;
   ```
   - This query **must return 0 rows** before creating `CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_orders_gw_order_uq ON platform_payment_orders(gateway_order_id) WHERE gateway_order_id IS NOT NULL`.
   - If duplicates exist in legacy data, resolve/deduplicate them before running the migration.
2. **Migration Runner:**
   - In Grocery, migrations run via `npm run migrate` (or automatically on startup) under `pg_advisory_xact_lock(727274)` and record applied versions in `schema_migrations`.
   - All payment tables and columns (`platform_payment_orders`, `platform_payment_webhook_events`, `platform_feature_prices`, `addon_requests`, `pro_store_option`, `failure_reason`) are **additive** (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`). Existing tenant subscriptions and data are preserved.
3. **Seeded Plan & Feature Pricing:**
   - Ensure `subscription_plans` and `platform_feature_prices` are seeded with your destination product's authoritative INR prices before opening checkout to customers.

---

## 6. Deployment Verification Steps

Reference deployment script in Grocery: `scripts/deploy.sh` and `ecosystem.config.cjs` (`npm run deploy:vps`):
1. Pull latest code (`git pull origin main`).
2. Install production dependencies (`npm install --no-audit --no-fund`; set `ELECTRON_SKIP_BINARY_DOWNLOAD=1` on headless Linux VPS).
3. Run database migrations (`npm run migrate`) after verifying backup & duplicate precheck.
4. Build frontend & backend (`npm run build`).
5. Restart process manager (`pm2 startOrRestart ecosystem.config.cjs --update-env` and `pm2 save`).
6. Verify health endpoint (`GET http://127.0.0.1:${PORT}/api/health`).
7. Verify public plans endpoint (`GET https://<domain>/api/plans/public`).

---

## 7. Test Mode End-to-End Verification Checklist

Before switching to Live Mode, verify all 8 flows in Test Mode:

1. **7-Day Free Trial Registration:** Register with trial checked -> no Razorpay order created -> enters dashboard with `TRIAL` status.
2. **Direct Paid Registration:** Register with trial unchecked -> `create-order` returns server amount -> complete Razorpay Test UPI/Card -> `verify-payment` returns `paid` + `active` -> dashboard unlocks.
3. **Cancelled Checkout & Immediate Retry:** Open checkout -> close modal (`ondismiss`) -> UI shows cancelled -> click Try Payment Again -> completes payment -> status updates cleanly to `paid` (does NOT stay stuck on cancelled).
4. **Slow Network / Interrupted Verification Reconciliation:** Interrupt callback -> click Check Payment Status -> `GET /order/:orderId` polls Razorpay Payments API if pending -> reconciles `paid` -> activates subscription.
5. **Plan Renewal & Upgrade:** In Subscription Management, renew current plan (extends existing future `expiryDate`) and upgrade (e.g., `STANDARD` -> `PRO` 3-store or 5-store) -> verify `create-order` charges backend plan price.
6. **Add-on Feature Purchase:** While on `STANDARD` or `PRO`, click a locked add-on feature -> pay via Razorpay -> verify `feature_key` is immediately enabled in `module_overrides` and unlocked in UI without manual admin approval.
7. **Webhook Idempotency:** Trigger both `verify-payment` and Razorpay webhook (`payment.captured` / `order.paid`) for the same order -> confirm only **one** `subscription_history` payment activation record and expiry is extended only **once**.
8. **Provisioning Failure & Retry Recovery:** Simulate provisioning failure -> payment remains `paid`, workspace shows provisioning-pending state -> click Retry Workspace Setup -> completes without charging again.

---

## 8. Production Readiness Checklist

- [ ] `PLATFORM_RAZORPAY_KEY_ID` is `rzp_live_...` and `PLATFORM_RAZORPAY_KEY_SECRET` is the matching Live secret.
- [ ] `PLATFORM_RAZORPAY_WEBHOOK_SECRET` matches the Live Razorpay Dashboard webhook configuration.
- [ ] Webhook URL uses HTTPS (`https://<domain>/api/webhooks/platform/razorpay`) and raw body reaches `verifyWebhookSignature`.
- [ ] Zero duplicate `gateway_order_id` rows in `platform_payment_orders` and unique partial index is active.
- [ ] `verify-payment` and webhook handlers run inside DB transactions with `FOR UPDATE` row locks.
- [ ] Client-supplied amounts are ignored; backend derives all plan and add-on prices from DB/authoritative config.
- [ ] Non-owner tenant users receive `403` on all subscription/billing/addon endpoints.
- [ ] If using Electron desktop wrapper: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, strict `urlPolicy.cjs`, static `offline.html`, and no TLS certificate bypass in production.
- [ ] POS shop-level QR payments (if applicable) remain isolated from platform SaaS billing.

