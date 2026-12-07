import { can, type Perm } from '../../shared/types.ts';
import { forbidden, unauthorized, type AuthUser, type Ctx, type Handler } from './http.ts';
import { passwordStamp, verifyToken } from './security.ts';
import { getTenantModuleAccess } from './routes/moduleManagement.ts';
import { isModuleEnabledForRole } from '../../shared/modules.ts';
import { getTenantDb } from './db/tenantManager.ts';
import { getTenantSubscription } from './services/subscriptionService.ts';

export const PERM_TO_MODULE: Partial<Record<Perm, string | string[]>> = {
  sell: 'pos',
  returns: 'pos',
  'items.view': ['items', 'pos', 'wholesale', 'inventory'],
  'items.write': 'items',
  'stock.view': ['inventory', 'pos', 'wholesale'],
  'stock.adjust': 'inventory.levels',
  'stock.transfer': 'inventory.transfers',
  purchases: ['accounts', 'accounts.purchases'],
  'purchases.void': ['accounts', 'accounts.purchases'],
  'purchases.pay': ['accounts.payments', 'accounts.purchases', 'accounts'],
  expenses: 'accounts.expenses',
  'expenses.write': 'accounts.expenses',
  'expenses.void': 'accounts.expenses',
  'gst.view': 'gst',
  'gst.manage': 'gst',
  'promotions.view': ['promotions', 'pos', 'wholesale'],
  'promotions.write': 'promotions',
  'promotions.reports': 'promotions',
  'promotions.apply': ['promotions', 'pos', 'wholesale'],
  users: 'user-management',
  settings: 'settings',
  'config.edit': 'settings',
  reports: 'sales-analysis',
};

/**
 * Reads the "Authorization: Bearer <token>" header. Returns null (never throws) when there is no valid session,
 * so public routes keep working even if the browser still holds an old token.
 * Resolves the tenant's DB via getTenantDb(tid, masterDb) so isolated tenants are authenticated against their own DB.
 */
export function makeAuthenticator(secret: string) {
  return async (ctx: Ctx): Promise<AuthUser | null> => {
    let tokenStr: string | null = null;
    const h = ctx.req.headers.authorization;
    if (h && h.startsWith('Bearer ')) {
      tokenStr = h.slice(7).trim();
    } else if (ctx.query && typeof ctx.query.token === 'string' && ctx.query.token.trim()) {
      tokenStr = ctx.query.token.trim();
      if (tokenStr.startsWith('Bearer ')) {
        tokenStr = tokenStr.slice(7).trim();
      }
    }
    if (!tokenStr) return null;
    const p = verifyToken(tokenStr, secret);
    if (!p) return null;

    let targetDb = ctx.db;
    try {
      targetDb = await getTenantDb(p.tid, ctx.masterDb);
    } catch {
      targetDb = ctx.masterDb;
    }

    let u = await targetDb.one<any>(
      'SELECT * FROM users WHERE id = ? AND tenant_id = ?',
      [p.sub, p.tid],
    );
    if (!u && targetDb !== ctx.masterDb) {
      u = await ctx.masterDb.one<any>(
        'SELECT * FROM users WHERE id = ? AND tenant_id = ?',
        [p.sub, p.tid],
      );
    }
    if (!u || !u.active || u.deletedAt || u.deleted_at || u.status === 'DISABLED' || passwordStamp(u.passwordHash) !== p.ph) return null;
    const parseAllowed = (v: any): string[] | null => {
      if (Array.isArray(v)) return v;
      if (typeof v === 'string') {
        try { const parsed = JSON.parse(v); return Array.isArray(parsed) ? parsed : [v]; } catch { return [v]; }
      }
      return null;
    };
    const assignedLocation = u.assignedLocation || u.assigned_location || 'MAIN';
    const assignedCounter = u.assignedCounter || u.assigned_counter || 'COUNTER-1';
    const allowedLocations = parseAllowed(u.allowedLocations || u.allowed_locations) || [assignedLocation];
    return {
      id: u.id,
      tenantId: u.tenantId,
      name: u.name,
      role: u.role,
      email: u.email,
      assignedLocation,
      assignedCounter,
      allowedLocations,
      branchId: u.branchId || u.branch_id || null,
      username: u.username || null,
      counterId: u.counterId || u.counter_id || null,
    };
  };
}

/** Route guard: any signed-in user. */
export const requireUser: Handler = (ctx) => {
  if (!ctx.user) throw unauthorized();
};

/** Route guard: signed in AND allowed to do `perm` (the same table the client uses to hide buttons). */
export const requirePerm = (perm: Perm): Handler => async (ctx) => {
  if (!ctx.user) throw unauthorized();
  if (!can(ctx.user.role, perm)) {
    throw forbidden('You do not have permission to do this. Ask the shop owner.', 'FORBIDDEN', { needs: perm });
  }

  // Check dynamic role module access enforcement
  const target = PERM_TO_MODULE[perm];
  if (target && ctx.user.role !== 'owner' && ctx.user.role !== 'developer' && String(ctx.user.role).toUpperCase() !== 'SUPER_ADMIN') {
    const userRole = ctx.user.role;
    const access = await getTenantModuleAccess(ctx.db, ctx.user.tenantId);
    const targetModules = Array.isArray(target) ? target : [target];
    const isAllowed = targetModules.some((mod) => isModuleEnabledForRole(access, userRole, mod));
    if (!isAllowed) {
      throw forbidden('This module has been disabled by your administrator.', 'MODULE_DISABLED', {
        needs: perm,
        module: targetModules[0],
      });
    }
  }
};

/** Check whether a tenant's active subscription grants at least one of the listed feature keys. */
export async function assertAnyFeatureAccess(ctx: Ctx, featureKeys: string[]): Promise<void> {
  if (!ctx.user) throw unauthorized();
  if (ctx.user.role === 'developer') return;

  // If tenant has no customer_subscriptions row (legacy / unit-test fixture), allow gracefully
  const hasRow = await ctx.masterDb.one<{ id: string }>(
    'SELECT id FROM customer_subscriptions WHERE tenant_id = ? LIMIT 1',
    [ctx.user.tenantId]
  ).catch(() => undefined);
  if (!hasRow) return;

  const sub = await getTenantSubscription(ctx.masterDb, ctx.user.tenantId);
  if (!sub.isAccessGranted) {
    throw forbidden(
      sub.isExpired
        ? 'Your subscription has expired. Please renew your plan to continue using this feature.'
        : 'Your subscription is awaiting payment verification or activation.',
      sub.isExpired ? 'SUBSCRIPTION_EXPIRED' : 'SUBSCRIPTION_INACTIVE',
      { status: sub.status, paymentStatus: sub.paymentStatus }
    );
  }

  const allowed = featureKeys.some((k) => Boolean(sub.effectiveFeatures[k]));
  if (!allowed) {
    throw forbidden(
      `This feature (${featureKeys[0]}) is not included in your current ${sub.planName}. Please upgrade your plan.`,
      'FEATURE_NOT_IN_PLAN',
      { feature: featureKeys[0], planCode: sub.planCode }
    );
  }
}

/** Route guard: requires at least one subscription feature key to be unlocked. */
export const requireFeature = (featureKeyOrKeys: string | string[]): Handler => async (ctx) => {
  const keys = Array.isArray(featureKeyOrKeys) ? featureKeyOrKeys : [featureKeyOrKeys];
  await assertAnyFeatureAccess(ctx, keys);
};
