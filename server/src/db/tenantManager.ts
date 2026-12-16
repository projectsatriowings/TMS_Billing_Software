import crypto from 'node:crypto';
import { env } from '../env.ts';
import { encryptSecret, decryptSecret, newId } from '../security.ts';
import { connectDb, connectPg, migrate, type DB } from './index.ts';

export const DEVELOPER_PLATFORM_TENANT_ID = 't_developer_platform';

interface CachedTenantPool {
  db: DB;
  urlHash: string;
  databaseName: string | null;
  databaseHost: string | null;
  lastUsedAt: number;
}

interface TenantDbMeta {
  id: string;
  databaseName: string | null;
  databaseHost: string | null;
  encryptedDatabaseUrl: string | null;
  provisioningStatus: string | null;
}

let masterDbInstance: DB | null = null;
let legacySharedDbInstance: DB | null = null;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

const tenantPools = new Map<string, CachedTenantPool>();
const inFlightPoolConnects = new Map<string, Promise<DB>>();
const migratedTenantKeys = new Set<string>();
const metaCache = new Map<string, { meta: TenantDbMeta | null; ts: number }>();
const META_CACHE_TTL_MS = 15_000;

export function encryptTenantDbUrl(plainUrl: string): string {
  return encryptSecret(plainUrl, env.dbEncryptionKey);
}

export function decryptTenantDbUrl(cipherText: string | null | undefined): string | null {
  return decryptSecret(cipherText, env.dbEncryptionKey);
}

export function invalidateTenantPool(tenantId: string): void {
  metaCache.delete(tenantId);
  const existing = tenantPools.get(tenantId);
  if (existing) {
    tenantPools.delete(tenantId);
    migratedTenantKeys.delete(`${tenantId}:${existing.urlHash}`);
    existing.db.close().catch(() => {});
  }
}

export function getMasterDb(): DB {
  if (!masterDbInstance) {
    throw new Error('Master database is not initialized yet. Call initDatabaseManager() first.');
  }
  return masterDbInstance;
}

export function getLegacySharedDb(): DB {
  if (legacySharedDbInstance) return legacySharedDbInstance;
  return getMasterDb();
}

function startIdleSweep() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [tenantId, entry] of tenantPools.entries()) {
      if (now - entry.lastUsedAt > env.tenantPoolIdleEvictMs) {
        tenantPools.delete(tenantId);
        entry.db.close().catch(() => {});
      }
    }
  }, 60_000);
  sweepTimer.unref?.();
}

function evictLeastRecentlyUsedPoolIfNeeded() {
  if (tenantPools.size < env.tenantPoolMaxActive) return;
  let oldestKey: string | null = null;
  let oldestTime = Infinity;
  for (const [k, entry] of tenantPools.entries()) {
    if (entry.lastUsedAt < oldestTime) {
      oldestTime = entry.lastUsedAt;
      oldestKey = k;
    }
  }
  if (oldestKey) {
    const evicted = tenantPools.get(oldestKey);
    tenantPools.delete(oldestKey);
    evicted?.db.close().catch(() => {});
  }
}

export async function initDatabaseManager(existingMasterDb?: DB): Promise<{ masterDb: DB; applied: number[] }> {
  if (existingMasterDb) {
    masterDbInstance = existingMasterDb;
    legacySharedDbInstance = existingMasterDb;
    startIdleSweep();
    return { masterDb: existingMasterDb, applied: [] };
  }
  const masterUrl = env.masterDatabaseUrl || env.databaseUrl;
  if (!masterUrl) {
    throw new Error('MASTER_DATABASE_URL or DATABASE_URL must be configured.');
  }
  const masterDb = await connectDb(masterUrl);
  const applied = await migrate(masterDb);
  masterDbInstance = masterDb;
  if (env.databaseUrl && env.databaseUrl !== masterUrl) {
    legacySharedDbInstance = await connectPg(env.databaseUrl, {
      max: env.tenantPoolMax,
      idleTimeoutMillis: env.tenantPoolIdleTimeoutMs,
    });
  } else {
    legacySharedDbInstance = masterDb;
  }
  startIdleSweep();
  return { masterDb, applied };
}

async function getTenantDbMetadata(tenantId: string, masterDbOverride?: DB): Promise<TenantDbMeta | null> {
  const cached = metaCache.get(tenantId);
  const now = Date.now();
  if (cached && now - cached.ts < META_CACHE_TTL_MS) {
    return cached.meta;
  }
  const mdb = masterDbOverride ?? masterDbInstance;
  if (!mdb) return null;
  try {
    const row = await mdb.one<any>(
      `SELECT id, database_name, database_host, encrypted_database_url, provisioning_status
       FROM tenants WHERE id = ? LIMIT 1`,
      [tenantId]
    );
    const meta: TenantDbMeta | null = row
      ? {
          id: row.id,
          databaseName: row.databaseName ?? row.database_name ?? null,
          databaseHost: row.databaseHost ?? row.database_host ?? null,
          encryptedDatabaseUrl: row.encryptedDatabaseUrl ?? row.encrypted_database_url ?? null,
          provisioningStatus: row.provisioningStatus ?? row.provisioning_status ?? null,
        }
      : null;
    metaCache.set(tenantId, { meta, ts: now });
    return meta;
  } catch {
    return null;
  }
}

export async function getTenantDb(tenantId: string, masterDbOverride?: DB): Promise<DB> {
  if (!tenantId || tenantId === DEVELOPER_PLATFORM_TENANT_ID) {
    return masterDbOverride ?? getMasterDb();
  }
  const meta = await getTenantDbMetadata(tenantId, masterDbOverride);
  if (!meta || !meta.encryptedDatabaseUrl) {
    return masterDbOverride && masterDbOverride !== masterDbInstance
      ? masterDbOverride
      : getLegacySharedDb();
  }
  const plainUrl = decryptTenantDbUrl(meta.encryptedDatabaseUrl);
  if (!plainUrl) {
    throw new Error(`Unable to decrypt database connection credentials for tenant ${tenantId}. Check DB_ENCRYPTION_KEY.`);
  }
  const urlHash = crypto.createHash('sha256').update(plainUrl).digest('hex');
  const existing = tenantPools.get(tenantId);
  if (existing && existing.urlHash === urlHash) {
    existing.lastUsedAt = Date.now();
    return existing.db;
  }
  if (existing && existing.urlHash !== urlHash) {
    tenantPools.delete(tenantId);
    existing.db.close().catch(() => {});
  }
  const inFlightKey = `${tenantId}:${urlHash}`;
  const pendingConnect = inFlightPoolConnects.get(inFlightKey);
  if (pendingConnect) return pendingConnect;
  const connectPromise = (async () => {
    evictLeastRecentlyUsedPoolIfNeeded();
    const db = await connectPg(plainUrl, {
      max: env.tenantPoolMax,
      idleTimeoutMillis: env.tenantPoolIdleTimeoutMs,
      connectionTimeoutMillis: 20_000,
      warmPing: false,
    });
    if (!migratedTenantKeys.has(inFlightKey)) {
      await migrate(db, { tenantId });
      migratedTenantKeys.add(inFlightKey);
    }
    tenantPools.set(tenantId, {
      db,
      urlHash,
      databaseName: meta.databaseName,
      databaseHost: meta.databaseHost,
      lastUsedAt: Date.now(),
    });
    return db;
  })();
  inFlightPoolConnects.set(inFlightKey, connectPromise);
  try {
    return await connectPromise;
  } finally {
    inFlightPoolConnects.delete(inFlightKey);
  }
}

export function getActiveTenantPoolStats() {
  const pools: Array<{
    tenantId: string;
    databaseName: string | null;
    databaseHost: string | null;
    lastUsedAt: string;
    idleMs: number;
  }> = [];
  const now = Date.now();
  for (const [tenantId, entry] of tenantPools.entries()) {
    pools.push({
      tenantId,
      databaseName: entry.databaseName,
      databaseHost: entry.databaseHost,
      lastUsedAt: new Date(entry.lastUsedAt).toISOString(),
      idleMs: Math.max(0, now - entry.lastUsedAt),
    });
  }
  return {
    activeCount: pools.length,
    maxActive: env.tenantPoolMaxActive,
    pools,
  };
}

export async function closeAllTenantPools(): Promise<void> {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
  const closing: Promise<void>[] = [];
  for (const [, entry] of tenantPools.entries()) {
    closing.push(entry.db.close().catch(() => {}));
  }
  tenantPools.clear();
  migratedTenantKeys.clear();
  metaCache.clear();
  if (legacySharedDbInstance && legacySharedDbInstance !== masterDbInstance) {
    closing.push(legacySharedDbInstance.close().catch(() => {}));
  }
  legacySharedDbInstance = null;
  if (masterDbInstance) {
    closing.push(masterDbInstance.close().catch(() => {}));
    masterDbInstance = null;
  }
  await Promise.allSettled(closing);
}

/** Master User Directory helpers for cross-DB login routing */
export async function syncUserToDirectory(
  masterDb: DB,
  entry: {
    tenantId: string;
    userId: string;
    email?: string | null;
    username?: string | null;
    employeeCode?: string | null;
    role: string;
    active?: boolean;
  }
): Promise<void> {
  try {
    await masterDb.exec(
      `INSERT INTO master_user_directory (id, tenant_id, user_id, email, username, employee_code, role, active, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, now())
       ON CONFLICT (tenant_id, user_id)
       DO UPDATE SET
         email = EXCLUDED.email,
         username = EXCLUDED.username,
         employee_code = EXCLUDED.employee_code,
         role = EXCLUDED.role,
         active = EXCLUDED.active,
         updated_at = now()`,
      [
        newId('mud'),
        entry.tenantId,
        entry.userId,
        entry.email ? entry.email.trim().toLowerCase() : null,
        entry.username ? entry.username.trim().toLowerCase() : null,
        entry.employeeCode ? entry.employeeCode.trim().toUpperCase() : entry.userId.toUpperCase(),
        entry.role,
        entry.active !== false,
      ]
    );
  } catch (err: any) {
    console.warn('[MasterUserDirectory] Sync warning:', err?.message);
  }
}

/**
 * Makes master_user_directory match the tenant's `users` table exactly: every live user gets an
 * entry (with current email / username / role / active), and entries for users that were deleted
 * are removed. Login uses this directory to find which database a user lives in, so a user missing
 * here cannot sign in when the tenant has a dedicated database. Safe to call any number of times.
 */
export async function syncTenantDirectory(masterDb: DB, tenantDb: DB, tenantId: string): Promise<void> {
  if (!tenantId) return;
  try {
    const users = await tenantDb.query<any>(
      `SELECT id, email, username, role, active, status FROM users WHERE tenant_id = ? AND deleted_at IS NULL`,
      [tenantId]
    );
    for (const u of users) {
      await syncUserToDirectory(masterDb, {
        tenantId,
        userId: u.id,
        email: u.email ?? null,
        username: u.username ?? null,
        employeeCode: u.id,
        role: u.role,
        active: u.active !== false && u.status !== 'DISABLED',
      });
    }
    const liveIds = users.map((u: any) => String(u.id));
    await masterDb.exec(
      `DELETE FROM master_user_directory WHERE tenant_id = ? AND NOT (user_id = ANY(?::text[]))`,
      [tenantId, liveIds]
    );
  } catch (err: any) {
    console.warn('[MasterUserDirectory] Tenant sync warning:', tenantId, err?.message);
  }
}

/** Startup backfill: repairs the directory for every tenant (fixes users created before syncing existed). */
export async function syncAllTenantDirectories(masterDb: DB): Promise<void> {
  const tenants = await masterDb.query<any>(`SELECT id FROM tenants`);
  for (const t of tenants) {
    if (t.id === DEVELOPER_PLATFORM_TENANT_ID) continue;
    try {
      const db = await getTenantDb(t.id, masterDb);
      await syncTenantDirectory(masterDb, db, t.id);
    } catch (err: any) {
      console.warn('[MasterUserDirectory] Skipped tenant during backfill:', t.id, err?.message);
    }
  }
}

export async function removeUserFromDirectory(masterDb: DB, tenantId: string, userId: string): Promise<void> {
  try {
    await masterDb.exec(
      `DELETE FROM master_user_directory WHERE tenant_id = ? AND user_id = ?`,
      [tenantId, userId]
    );
  } catch {}
}

export async function resolveUserTenantFromDirectory(
  masterDb: DB,
  rawIdentifier: string
): Promise<{ tenantId: string; userId: string; role: string } | null> {
  const clean = rawIdentifier.trim();
  const lower = clean.toLowerCase();
  const upper = clean.toUpperCase();
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean);
  try {
    let row: any;
    if (isEmail) {
      row = await masterDb.one(
        `SELECT tenant_id, user_id, role FROM master_user_directory WHERE lower(email) = ? ORDER BY active DESC, updated_at DESC LIMIT 1`,
        [lower]
      );
    } else {
      const uname = lower.startsWith('@') ? lower.slice(1) : lower;
      row = await masterDb.one(
        `SELECT tenant_id, user_id, role FROM master_user_directory
         WHERE (lower(username) = ? OR upper(employee_code) = ? OR upper(user_id) = ? OR lower(email) = ?)
         ORDER BY active DESC, updated_at DESC
         LIMIT 1`,
        [uname, upper, upper, `${uname}@billing.local`]
      );
    }
    if (row) {
      return {
        tenantId: row.tenantId ?? row.tenant_id,
        userId: row.userId ?? row.user_id,
        role: row.role,
      };
    }
  } catch {}
  return null;
}
