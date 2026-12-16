import type http from 'node:http';
import type { DB } from './db/index.ts';
import { makeAuthenticator } from './auth.ts';
import { createHandler, Router, type Handler } from './http.ts';
import { registerAuth } from './routes/auth.ts';
import { registerMeta } from './routes/meta.ts';
import { registerShop } from './routes/shop.ts';
import { registerUsers } from './routes/users.ts';
import { registerItems } from './routes/items.ts';
import { registerItemsBulk } from './routes/itemsBulk.ts';
import { registerCategories } from './routes/categories.ts';
import { registerParties } from './routes/parties.ts';
import { registerInvoices } from './routes/invoices.ts';
import { registerCreditNotes } from './routes/creditNotes.ts';
import { registerPurchases } from './routes/purchases.ts';
import { registerReports } from './routes/reports.ts';
import { registerPayments } from './routes/payments.ts';
import { registerInventory } from './routes/inventory.ts';
import { registerShifts } from './routes/shifts.ts';
import { registerBranches } from './routes/branches.ts';
import { registerScannerBridge } from './routes/scannerBridge.ts';
import { registerSalesAnalysis } from './routes/salesAnalysis.ts';
import { registerDashboard } from './routes/dashboard.ts';
import { registerExpenses } from './routes/expenses.ts';
import { registerGst } from './routes/gst.ts';
import { registerHsn } from './routes/hsn.ts';
import { registerCfdBridge } from './routes/cfdBridge.ts';
import { registerPaymentSettings } from './routes/paymentSettings.ts';
import { registerQrPayments } from './routes/qrPayments.ts';
import { registerWebhooks } from './routes/webhooks.ts';
import { registerCardTerminals } from './routes/cardTerminals.ts';
import { registerStockTransfers } from './routes/stockTransfers.ts';
import { registerPromotions } from './routes/promotions.ts';
import { registerUserManagement } from './routes/userManagement.ts';
import { registerBranchUsers } from './routes/branchUsers.ts';
import { registerDriveProxy } from './routes/driveProxy.ts';
import { registerSms } from './routes/sms.ts';
import { registerExchanges } from './routes/exchanges.ts';
import { registerDayClosing } from './routes/dayClosing.ts';
import { registerReturnReports } from './routes/returnReports.ts';
import { registerSupplierInvoices } from './routes/supplierInvoices.ts';
import { registerInvoiceConverter } from './modules/invoice-converter/invoice.routes.ts';
import { registerWholesaleCustomers } from './routes/wholesaleCustomers.ts';
import { registerWholesaleInvoices } from './routes/wholesaleInvoices.ts';
import { registerModuleManagement } from './routes/moduleManagement.ts';
import { registerDeveloper } from './routes/developer.ts';
import { registerSubscriptions } from './routes/subscriptions.ts';
import { registerTenantBilling } from './routes/tenantBilling.ts';
import { getTenantDb, syncTenantDirectory } from './db/tenantManager.ts';
import { registerVariants } from './routes/variants.ts';
import { registerTailoring } from './routes/tailoring.ts';
import { registerDamagedStock } from './routes/damagedStock.ts';
import { registerTemporarySales } from './routes/temporarySales.ts';

/**
 * Routes that create, edit, disable or delete users. After each successful change the tenant's
 * login directory is re-synced, otherwise users of tenants with a dedicated database cannot sign in.
 */
function withUserDirectorySync(r: Router): Router {
  const wrap = (handlers: Handler[]): Handler[] => handlers.map((fn, i) => (i < handlers.length - 1 ? fn : async (ctx) => {
    const out = await fn(ctx);
    const tenantId = ctx.user?.tenantId;
    if (tenantId) await syncTenantDirectory(ctx.masterDb, ctx.db, tenantId);
    return out;
  }));
  return Object.assign(Object.create(r) as Router, {
    post: (p: string, ...h: Handler[]) => r.post(p, ...wrap(h)),
    put: (p: string, ...h: Handler[]) => r.put(p, ...wrap(h)),
    patch: (p: string, ...h: Handler[]) => r.patch(p, ...wrap(h)),
    delete: (p: string, ...h: Handler[]) => r.delete(p, ...wrap(h)),
  });
}

/** Every module adds one `registerXxx(r)` line here. Nothing else in the server needs to change. */
export function buildRouter(tokens: { secret: string; ttlSeconds: number }): Router {
  const r = new Router();
  registerMeta(r);
  registerAuth(r, tokens);
  registerShop(r);
  registerUsers(withUserDirectorySync(r));
  registerItems(r);
  registerItemsBulk(r);
  registerCategories(r);
  registerParties(r);
  registerCreditNotes(r);
  registerInvoiceConverter(r);
  registerInvoices(r);
  registerPurchases(r);
  registerReports(r);
  registerPayments(r);
  registerInventory(r);
  registerShifts(r);
  registerBranches(withUserDirectorySync(r));
  registerScannerBridge(r);
  registerExpenses(r);
  registerGst(r);
  registerHsn(r);
  registerCfdBridge(r);
  registerSalesAnalysis(r);
  registerDashboard(r);
  registerPaymentSettings(r);
  registerQrPayments(r);
  registerWebhooks(r);
  registerCardTerminals(r);
  registerStockTransfers(r);
  registerPromotions(r);
  registerUserManagement(withUserDirectorySync(r));
  registerBranchUsers(withUserDirectorySync(r));
  registerDriveProxy(r);
  registerSms(r);
  registerExchanges(r);
  registerDayClosing(r);
  registerReturnReports(r);
  registerSupplierInvoices(r);
  registerWholesaleCustomers(r);
  registerWholesaleInvoices(r);
  registerVariants(r);
  registerTailoring(r);
  registerDamagedStock(r);
  registerTemporarySales(r);
  registerDeveloper(r, tokens);
  registerModuleManagement(r, tokens);
  registerSubscriptions(r);
  registerTenantBilling(r);
  return r;
}

const SEVEN_DAYS = 60 * 60 * 24 * 7;

export function createApp(
  db: DB,
  opts: { secret: string; ttlSeconds?: number; staticDir?: string; log?: boolean; masterDb?: DB }
): http.RequestListener {
  const router = buildRouter({ secret: opts.secret, ttlSeconds: opts.ttlSeconds ?? SEVEN_DAYS });
  const masterDb = opts.masterDb ?? db;
  return createHandler({
    db,
    masterDb,
    resolveTenantDb: (tenantId, mDb) => getTenantDb(tenantId, mDb),
    router,
    authenticate: makeAuthenticator(opts.secret),
    staticDir: opts.staticDir,
    log: opts.log,
  });
}
