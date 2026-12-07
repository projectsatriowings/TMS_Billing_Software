import fs from 'node:fs';
import path from 'node:path';
import { j, migrate, type DB } from '../db/index.ts';
import {
  encryptTenantDbUrl,
  getTenantDb,
  invalidateTenantPool,
  syncUserToDirectory,
} from '../db/tenantManager.ts';
import { newId } from '../security.ts';
import {
  dropNeonDatabaseForTenant,
  isNeonProvisioningConfigured,
  provisionNeonDatabaseForTenant,
} from './neonService.ts';

const inFlightProvisions = new Map<string, Promise<ProvisionResult>>();

export interface ProvisionResult {
  tenantId: string;
  provisioningStatus: 'active' | 'shared' | 'failed';
  databaseName: string | null;
  databaseHost: string | null;
  appliedMigrations: number[];
  reusedExisting: boolean;
  error?: string;
}

async function logProvisionStep(
  masterDb: DB,
  tenantId: string,
  status: string,
  step: string,
  extra?: { databaseName?: string | null; databaseHost?: string | null; errorMessage?: string | null }
) {
  try {
    await masterDb.exec(
      `INSERT INTO tenant_provisioning_logs (id, tenant_id, status, database_name, database_host, step, error_message)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        newId('tpl'),
        tenantId,
        status,
        extra?.databaseName ?? null,
        extra?.databaseHost ?? null,
        step,
        extra?.errorMessage ?? null,
      ]
    );
  } catch {}
}

async function copyTenantTableRows(
  masterDb: DB,
  tenantDb: DB,
  tableName: string,
  tenantId: string
): Promise<void> {
  try {
    const res = await masterDb.one<{ rowsJson: unknown }>(
      `SELECT json_agg(t) AS rows_json FROM (SELECT * FROM "${tableName}" WHERE tenant_id = ?) t`,
      [tenantId]
    );
    if (!res?.rowsJson) return;
    await tenantDb.exec(
      `INSERT INTO "${tableName}"
       SELECT * FROM jsonb_populate_recordset(NULL::"${tableName}", ?::jsonb)
       ON CONFLICT DO NOTHING`,
      [JSON.stringify(res.rowsJson)]
    );
  } catch (err: any) {
    console.warn(`[Provisioning] Copy skipped/partial for ${tableName} (${tenantId}):`, err?.message);
  }
}

async function seedIsolatedTenantDatabase(masterDb: DB, tenantDb: DB, tenantRow: any): Promise<void> {
  const tenantId = tenantRow.id;
  const masterBranches = await masterDb.query<any>(
    `SELECT code FROM branches WHERE tenant_id = ? AND deleted_at IS NULL ORDER BY code = 'MAIN' DESC, code ASC`,
    [tenantId]
  );
  const effectiveLocations: string[] =
    masterBranches.length > 0
      ? masterBranches.map((b) => String(b.code).trim().toUpperCase()).filter(Boolean)
      : Array.isArray(tenantRow.locations) && tenantRow.locations.length
        ? tenantRow.locations
        : ['MAIN'];

  if (masterBranches.length > 0) {
    await masterDb.exec(`UPDATE tenants SET locations = ?::jsonb, updated_at = now() WHERE id = ?`, [
      j(effectiveLocations),
      tenantId,
    ]).catch(() => {});
  }

  // 1. Seed tenant record inside isolated tenant DB
  await tenantDb.exec(
    `INSERT INTO tenants
      (id, name, shop_name, owner_name, email, owner_email, mobile_number, phone, business_type, gstin, state_code, address, upi_id, invoice_prefix, language, locations, plan, subscription_plan, pro_store_option, subscription_status, payment_status, provisioning_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, 'active')
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name,
       shop_name = EXCLUDED.shop_name,
       owner_name = EXCLUDED.owner_name,
       email = EXCLUDED.email,
       owner_email = EXCLUDED.owner_email,
       mobile_number = EXCLUDED.mobile_number,
       phone = EXCLUDED.phone,
       business_type = EXCLUDED.business_type,
       gstin = EXCLUDED.gstin,
       state_code = EXCLUDED.state_code,
       address = EXCLUDED.address,
       invoice_prefix = EXCLUDED.invoice_prefix,
       language = EXCLUDED.language,
       locations = EXCLUDED.locations,
       subscription_plan = EXCLUDED.subscription_plan,
       pro_store_option = EXCLUDED.pro_store_option,
       subscription_status = EXCLUDED.subscription_status,
       payment_status = EXCLUDED.payment_status`,
    [
      tenantId,
      tenantRow.name,
      tenantRow.shopName ?? tenantRow.shop_name ?? tenantRow.name,
      tenantRow.ownerName ?? tenantRow.owner_name ?? null,
      tenantRow.email ?? tenantRow.ownerEmail ?? tenantRow.owner_email ?? null,
      tenantRow.ownerEmail ?? tenantRow.owner_email ?? tenantRow.email ?? null,
      tenantRow.mobileNumber ?? tenantRow.mobile_number ?? tenantRow.phone ?? null,
      tenantRow.phone ?? tenantRow.mobileNumber ?? tenantRow.mobile_number ?? null,
      tenantRow.businessType ?? tenantRow.business_type ?? 'retail',
      tenantRow.gstin ?? null,
      tenantRow.stateCode ?? tenantRow.state_code ?? '33',
      tenantRow.address ?? null,
      tenantRow.upiId ?? tenantRow.upi_id ?? null,
      tenantRow.invoicePrefix ?? tenantRow.invoice_prefix ?? 'INV',
      tenantRow.language ?? 'en',
      j(effectiveLocations),
      tenantRow.plan ?? 'standard',
      tenantRow.subscriptionPlan ?? tenantRow.subscription_plan ?? 'STANDARD',
      tenantRow.proStoreOption ?? tenantRow.pro_store_option ?? null,
      tenantRow.subscriptionStatus ?? tenantRow.subscription_status ?? 'active',
      tenantRow.paymentStatus ?? tenantRow.payment_status ?? 'paid',
    ]
  );

  // 2. Migrate existing branches & users (preserving IDs so Trial counters/items stay linked)
  if (masterBranches.length > 0) {
    await copyTenantTableRows(masterDb, tenantDb, 'branches', tenantId);
  } else {
    for (const loc of effectiveLocations) {
      const code = String(loc).trim().toUpperCase();
      if (!code) continue;
      await tenantDb.exec(
        `INSERT INTO branches (id, tenant_id, code, name, address, phone, active, counters)
         VALUES (?, ?, ?, ?, ?, ?, TRUE, '["COUNTER-1"]')
         ON CONFLICT (tenant_id, code) DO NOTHING`,
        [
          newId('br'),
          tenantId,
          code,
          `${tenantRow.name || 'Main'} (${code})`,
          tenantRow.address ?? null,
          tenantRow.phone ?? null,
        ]
      );
    }
  }

  // 3. Seed owner user(s) and copy all trial operational data from Master DB -> Isolated Tenant DB
  const masterUsers = await masterDb.query<any>(
    `SELECT * FROM users WHERE tenant_id = ? AND deleted_at IS NULL`,
    [tenantId]
  );
  for (const u of masterUsers) {
    const pwHash = u.passwordHash ?? u.password_hash ?? tenantRow.pendingAdminPasswordHash ?? tenantRow.pending_admin_password_hash;
    if (!pwHash) continue;
    await tenantDb.exec(
      `INSERT INTO users (id, tenant_id, name, email, username, password_hash, role, branch_id, assigned_location, assigned_counter, allowed_locations, active, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      [
        u.id,
        tenantId,
        u.name,
        u.email,
        u.username ?? null,
        pwHash,
        u.role || 'owner',
        u.branchId ?? u.branch_id ?? null,
        u.assignedLocation ?? u.assigned_location ?? 'MAIN',
        u.assignedCounter ?? u.assigned_counter ?? 'COUNTER-1',
        typeof (u.allowedLocations ?? u.allowed_locations) === 'string'
          ? (u.allowedLocations ?? u.allowed_locations)
          : j(u.allowedLocations ?? u.allowed_locations ?? ['MAIN']),
        u.active !== false,
        u.status || 'ACTIVE',
      ]
    );
    await syncUserToDirectory(masterDb, {
      tenantId,
      userId: u.id,
      email: u.email,
      username: u.username ?? null,
      employeeCode: u.id,
      role: u.role || 'owner',
      active: u.active !== false,
    });
  }

  const tablesToCopy = [
    'counters',
    'attributes',
    'categories',
    'parties',
    'items',
    'variants',
    'product_barcodes',
    'stock_moves',
    'stock_adjustments',
    'damaged_stock',
    'purchases',
    'purchase_lines',
    'invoices',
    'invoice_lines',
    'payments',
    'payment_allocations',
    'store_credits',
    'credit_allocations',
    'promotions',
    'promotion_usage',
    'expenses',
    'imports',
    'shifts',
    'day_closings',
    'day_closing_adjustments',
    'day_closing_schedules',
    'day_closing_notifications',
    'card_terminals',
    'terminal_transactions',
    'cash_movements',
    'number_series',
    'role_module_access',
    'shop_payment_settings',
    'sms_settings',
    'wholesale_customers',
    'wholesale_invoices',
    'wholesale_invoice_lines',
    'wholesale_payments',
    'wholesale_returns',
    'wholesale_return_lines',
    'audit_log',
  ];
  for (const tbl of tablesToCopy) {
    await copyTenantTableRows(masterDb, tenantDb, tbl, tenantId);
  }
}

export async function provisionTenantDatabase(
  masterDb: DB,
  tenantId: string,
  opts: { forceRetry?: boolean; actorId?: string; actorName?: string } = {}
): Promise<ProvisionResult> {
  const existingPromise = inFlightProvisions.get(tenantId);
  if (existingPromise) return existingPromise;

  const task = (async (): Promise<ProvisionResult> => {
    const tenant = await masterDb.one<any>(`SELECT * FROM tenants WHERE id = ?`, [tenantId]);
    if (!tenant) {
      throw new Error(`Tenant ${tenantId} not found.`);
    }

    const curEnc = tenant.encryptedDatabaseUrl ?? tenant.encrypted_database_url;
    const curStatus = tenant.provisioningStatus ?? tenant.provisioning_status;
    if (curEnc && curStatus === 'active' && !opts.forceRetry) {
      return {
        tenantId,
        provisioningStatus: 'active',
        databaseName: tenant.databaseName ?? tenant.database_name ?? null,
        databaseHost: tenant.databaseHost ?? tenant.database_host ?? null,
        appliedMigrations: [],
        reusedExisting: true,
      };
    }

    if (!isNeonProvisioningConfigured()) {
      await logProvisionStep(masterDb, tenantId, 'shared', 'neon_not_configured', {
        errorMessage: 'NEON_API_KEY / NEON_PROJECT_ID not configured; running on shared database.',
      });
      await masterDb.exec(
        `UPDATE tenants SET provisioning_status = 'shared', provisioning_error = NULL, updated_at = now() WHERE id = ?`,
        [tenantId]
      );
      return {
        tenantId,
        provisioningStatus: 'shared',
        databaseName: null,
        databaseHost: null,
        appliedMigrations: [],
        reusedExisting: false,
      };
    }

    await logProvisionStep(masterDb, tenantId, 'provisioning', 'started');
    await masterDb.exec(
      `UPDATE tenants SET provisioning_status = 'provisioning', provisioning_error = NULL, updated_at = now() WHERE id = ?`,
      [tenantId]
    );

    try {
      const neonRes = await provisionNeonDatabaseForTenant({
        tenantId,
        preferredDbName: tenant.databaseName ?? tenant.database_name ?? tenantId,
      });
      await logProvisionStep(masterDb, tenantId, 'provisioning', 'neon_create', {
        databaseName: neonRes.databaseName,
        databaseHost: neonRes.databaseHost,
      });

      const encryptedUrl = encryptTenantDbUrl(neonRes.connectionUri);
      await masterDb.exec(
        `UPDATE tenants
         SET database_name = ?, database_host = ?, encrypted_database_url = ?,
             provisioning_status = 'provisioning', provisioning_error = NULL, updated_at = now()
         WHERE id = ?`,
        [neonRes.databaseName, neonRes.databaseHost, encryptedUrl, tenantId]
      );
      invalidateTenantPool(tenantId);

      await logProvisionStep(masterDb, tenantId, 'provisioning', 'encrypt_store', {
        databaseName: neonRes.databaseName,
        databaseHost: neonRes.databaseHost,
      });

      const tenantDb = await getTenantDb(tenantId, masterDb);
      const applied = await migrate(tenantDb, { tenantId });
      await logProvisionStep(masterDb, tenantId, 'provisioning', 'migrate', {
        databaseName: neonRes.databaseName,
        databaseHost: neonRes.databaseHost,
      });

      await seedIsolatedTenantDatabase(masterDb, tenantDb, tenant);
      await logProvisionStep(masterDb, tenantId, 'active', 'seed_tenant', {
        databaseName: neonRes.databaseName,
        databaseHost: neonRes.databaseHost,
      });

      await masterDb.exec(
        `UPDATE tenants
         SET provisioning_status = 'active', provisioning_error = NULL, provisioned_at = now(), updated_at = now()
         WHERE id = ?`,
        [tenantId]
      );
      await masterDb.exec(
        `UPDATE customer_subscriptions
         SET status = CASE WHEN status = 'provisioning' THEN 'active' ELSE status END, updated_at = now()
         WHERE tenant_id = ?`,
        [tenantId]
      ).catch(() => {});

      return {
        tenantId,
        provisioningStatus: 'active',
        databaseName: neonRes.databaseName,
        databaseHost: neonRes.databaseHost,
        appliedMigrations: applied,
        reusedExisting: false,
      };
    } catch (err: any) {
      const message = String(err?.message ?? err ?? 'Unknown provisioning failure');
      await logProvisionStep(masterDb, tenantId, 'failed', 'error', { errorMessage: message });
      await masterDb.exec(
        `UPDATE tenants SET provisioning_status = 'failed', provisioning_error = ?, updated_at = now() WHERE id = ?`,
        [message, tenantId]
      );
      return {
        tenantId,
        provisioningStatus: 'failed',
        databaseName: tenant.databaseName ?? tenant.database_name ?? null,
        databaseHost: tenant.databaseHost ?? tenant.database_host ?? null,
        appliedMigrations: [],
        reusedExisting: false,
        error: message,
      };
    }
  })();

  inFlightProvisions.set(tenantId, task);
  try {
    return await task;
  } finally {
    inFlightProvisions.delete(tenantId);
  }
}

export async function migrateSingleTenantDatabase(masterDb: DB, tenantId: string) {
  const tenantDb = await getTenantDb(tenantId, masterDb);
  const applied = await migrate(tenantDb, { tenantId });
  return { tenantId, applied };
}

export async function backupCustomerDatabase(masterDb: DB, tenantId: string, actorId?: string) {
  const tenant = await masterDb.one<any>(`SELECT id, database_name, name FROM tenants WHERE id = ?`, [tenantId]);
  if (!tenant) throw new Error('Tenant not found.');

  const tenantDb = await getTenantDb(tenantId, masterDb);
  const backupId = newId('bak');
  const dbName = tenant.databaseName ?? tenant.database_name ?? 'shared';

  const tablesToExport = [
    'tenants',
    'users',
    'branches',
    'categories',
    'items',
    'parties',
    'purchases',
    'purchase_lines',
    'invoices',
    'invoice_lines',
    'payments',
    'expenses',
    'shifts',
    'stock_moves',
  ];

  const snapshot: Record<string, any[]> = {};
  let totalRows = 0;
  let tableCount = 0;

  try {
    for (const tbl of tablesToExport) {
      try {
        const col = tbl === 'tenants' ? 'id' : 'tenant_id';
        const rows = await tenantDb.query(`SELECT * FROM ${tbl} WHERE ${col} = ?`, [tenantId]);
        snapshot[tbl] = rows;
        totalRows += rows.length;
        tableCount++;
      } catch {}
    }

    const backupsDir = path.resolve(process.cwd(), 'backups');
    if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });
    const filePath = path.join(backupsDir, `${tenantId}_${backupId}.json`);
    fs.writeFileSync(filePath, JSON.stringify({ backupId, tenantId, databaseName: dbName, createdAt: new Date().toISOString(), snapshot }, null, 2));

    await masterDb.exec(
      `INSERT INTO tenant_backup_records (id, tenant_id, database_name, status, table_count, total_rows, file_path, created_by)
       VALUES (?, ?, ?, 'completed', ?, ?, ?, ?)`,
      [backupId, tenantId, dbName, tableCount, totalRows, filePath, actorId ?? null]
    );

    return await masterDb.one(`SELECT * FROM tenant_backup_records WHERE id = ?`, [backupId]);
  } catch (err: any) {
    await masterDb.exec(
      `INSERT INTO tenant_backup_records (id, tenant_id, database_name, status, error_message, created_by)
       VALUES (?, ?, ?, 'failed', ?, ?)`,
      [backupId, tenantId, dbName, String(err?.message ?? err), actorId ?? null]
    ).catch(() => {});
    throw err;
  }
}

export async function listTenantBackups(masterDb: DB, tenantId: string) {
  return masterDb.query(
    `SELECT * FROM tenant_backup_records WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 50`,
    [tenantId]
  );
}

export async function listTenantProvisioningLogs(masterDb: DB, tenantId: string) {
  return masterDb.query(
    `SELECT * FROM tenant_provisioning_logs WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 50`,
    [tenantId]
  );
}

export async function deleteTenantDatabase(
  masterDb: DB,
  tenantId: string,
  opts: { deleteTenantRecord?: boolean; actorId?: string; actorName?: string } = {}
) {
  const tenant = await masterDb.one<any>(`SELECT * FROM tenants WHERE id = ?`, [tenantId]);
  if (!tenant) throw new Error('Tenant not found.');

  const dbName = tenant.databaseName ?? tenant.database_name;
  invalidateTenantPool(tenantId);

  if (dbName) {
    await dropNeonDatabaseForTenant({ databaseName: dbName }).catch((err) => {
      console.warn(`[TenantDB] Neon database drop warning for ${dbName}:`, err?.message);
    });
  }

  await logProvisionStep(masterDb, tenantId, 'deleted', 'drop_database', { databaseName: dbName ?? null });

  if (opts.deleteTenantRecord) {
    await masterDb.exec(`DELETE FROM tenants WHERE id = ?`, [tenantId]);
    return { tenantId, databaseDropped: Boolean(dbName), tenantDeleted: true };
  }

  await masterDb.exec(
    `UPDATE tenants
     SET database_name = NULL, database_host = NULL, encrypted_database_url = NULL,
         provisioning_status = 'deleted', provisioned_at = NULL, updated_at = now()
     WHERE id = ?`,
    [tenantId]
  );
  return { tenantId, databaseDropped: Boolean(dbName), tenantDeleted: false };
}
