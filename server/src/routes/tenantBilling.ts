import { requireUser } from '../auth.ts';
import { DEVELOPER_PLATFORM_TENANT_ID, getActiveTenantPoolStats } from '../db/tenantManager.ts';
import { env } from '../env.ts';
import { forbidden, type Router } from '../http.ts';
import { isNeonProvisioningConfigured } from '../services/neonService.ts';
import { getTenantSubscription } from '../services/subscriptionService.ts';
import {
  backupCustomerDatabase,
  deleteTenantDatabase,
  listTenantBackups,
  listTenantProvisioningLogs,
  migrateSingleTenantDatabase,
  provisionTenantDatabase,
} from '../services/tenantProvisioningService.ts';
import { assertDeveloper } from './subscriptions.ts';

function assertTenantOwnerOrDeveloper(user: { role: string; tenantId: string } | null, tenantId: string) {
  if (!user) throw forbidden('Authentication required.');
  if (user.role === 'developer') return;
  if (user.role === 'owner' && user.tenantId === tenantId) return;
  throw forbidden('You do not have permission to manage backups for this tenant.', 'FORBIDDEN');
}

export function registerTenantBilling(r: Router) {
  r.get('/api/admin/tenants', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const rows = await ctx.masterDb.query<any>(
      `SELECT id, COALESCE(shop_name, name) AS shop_name, owner_name, COALESCE(email, owner_email) AS email,
              COALESCE(mobile_number, phone) AS mobile_number, database_name, database_host,
              subscription_plan, pro_store_option, subscription_status, payment_status, provisioning_status,
              provisioning_error, provisioned_at, created_at, updated_at
       FROM tenants
       WHERE id <> ?
       ORDER BY created_at DESC`,
      [DEVELOPER_PLATFORM_TENANT_ID]
    );
    return {
      success: true,
      tenants: rows,
      activePools: getActiveTenantPoolStats(),
      neonConfigured: isNeonProvisioningConfigured(),
      provisionMode: env.neonProvisionMode,
    };
  });

  r.post('/api/admin/tenants/:tenantId/provision', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const res = await provisionTenantDatabase(ctx.masterDb, ctx.params.tenantId, {
      forceRetry: Boolean(ctx.body?.forceRetry),
      actorId: ctx.user!.id,
      actorName: ctx.user!.name,
    });
    const subscription = await getTenantSubscription(ctx.masterDb, ctx.params.tenantId, { skipCache: true }).catch(() => null);
    return {
      success: res.provisioningStatus === 'active' || res.provisioningStatus === 'shared',
      provisioning: res,
      subscription,
    };
  });

  r.post('/api/admin/tenants/:tenantId/migrate', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const result = await migrateSingleTenantDatabase(ctx.masterDb, ctx.params.tenantId);
    return { success: true, ...result };
  });

  r.post('/api/admin/tenants/:tenantId/backup', requireUser, async (ctx) => {
    assertTenantOwnerOrDeveloper(ctx.user, ctx.params.tenantId);
    const backup = await backupCustomerDatabase(ctx.masterDb, ctx.params.tenantId, ctx.user!.id);
    return { success: true, backup };
  });

  r.get('/api/admin/tenants/:tenantId/backups', requireUser, async (ctx) => {
    assertTenantOwnerOrDeveloper(ctx.user, ctx.params.tenantId);
    const backups = await listTenantBackups(ctx.masterDb, ctx.params.tenantId);
    return { success: true, backups };
  });

  r.get('/api/admin/tenants/:tenantId/provisioning-logs', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const logs = await listTenantProvisioningLogs(ctx.masterDb, ctx.params.tenantId);
    return { success: true, logs };
  });

  r.delete('/api/admin/tenants/:tenantId/database', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const result = await deleteTenantDatabase(ctx.masterDb, ctx.params.tenantId, {
      deleteTenantRecord: ctx.body?.deleteTenantRecord === true || ctx.query?.deleteTenantRecord === 'true',
      actorId: ctx.user!.id,
      actorName: ctx.user!.name,
    });
    return { success: true, ...result };
  });
}
