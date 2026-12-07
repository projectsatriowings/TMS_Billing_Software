import { env } from '../env.ts';

const NEON_API_BASE = 'https://console.neon.tech/api/v2';

export function isNeonProvisioningConfigured(): boolean {
  if (!env.neonApiKey) return false;
  if (env.neonProvisionMode === 'database') {
    return Boolean(env.neonProjectId);
  }
  return true;
}

async function neonFetch<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  if (!env.neonApiKey) {
    throw new Error('NEON_API_KEY is not configured.');
  }
  const res = await fetch(`${NEON_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.neonApiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(init.headers as Record<string, string>),
    },
  });
  const text = await res.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { message: text };
  }
  if (!res.ok) {
    const errMsg = json?.message || json?.error || `Neon API error (${res.status})`;
    const err: any = new Error(errMsg);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json as T;
}

export interface ProvisionedNeonResult {
  connectionUri: string;
  databaseName: string;
  databaseHost: string;
  projectId: string;
  branchId: string;
  roleName: string;
}

export function sanitizeDbName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/^_+/, '')
    .slice(0, 48);
  return cleaned ? `tenant_${cleaned}` : `tenant_${Date.now()}`;
}

export async function provisionNeonDatabaseForTenant(params: {
  tenantId: string;
  preferredDbName?: string;
}): Promise<ProvisionedNeonResult> {
  const dbName = sanitizeDbName(params.preferredDbName || params.tenantId);

  if (env.neonProvisionMode === 'project') {
    let orgId = env.neonOrgId;
    if (!orgId) {
      const orgsRes = await neonFetch<{ organizations?: Array<{ id: string }> }>('/users/me/organizations').catch(() => null);
      orgId = orgsRes?.organizations?.[0]?.id || '';
    }
    const projectRes = await neonFetch<any>('/projects', {
      method: 'POST',
      body: JSON.stringify({
        project: {
          ...(orgId ? { org_id: orgId } : {}),
          name: `a2z-${params.tenantId}`.slice(0, 64),
          region_id: env.neonRegionId || 'aws-ap-southeast-1',
          pg_version: env.neonPgVersion || 16,
        },
      }),
    });
    const project = projectRes?.project;
    const branch = projectRes?.branch;
    const databases = projectRes?.databases ?? [];
    const roles = projectRes?.roles ?? [];
    const connUri = projectRes?.connection_uris?.[0]?.connection_uri;
    if (!connUri) {
      throw new Error('Neon project creation succeeded without a connection URI.');
    }
    const parsed = new URL(connUri);
    return {
      connectionUri: connUri,
      databaseName: databases[0]?.name || parsed.pathname.replace(/^\//, '') || 'neondb',
      databaseHost: parsed.hostname,
      projectId: project?.id || '',
      branchId: branch?.id || '',
      roleName: roles[0]?.name || parsed.username || 'neondb_owner',
    };
  }

  // Database mode inside existing NEON_PROJECT_ID
  const projectId = env.neonProjectId;
  if (!projectId) {
    throw new Error('NEON_PROJECT_ID is required when NEON_PROVISION_MODE=database.');
  }

  let branchId = env.neonBranchId;
  if (!branchId) {
    const branchesRes = await neonFetch<{ branches: Array<{ id: string; default?: boolean; primary?: boolean }> }>(
      `/projects/${encodeURIComponent(projectId)}/branches`
    ).catch((err: any) => {
      if (err?.status === 404) {
        throw new Error(
          `Neon project "${projectId}" was not found for this NEON_API_KEY. Verify NEON_PROJECT_ID in .env.`
        );
      }
      throw err;
    });
    const defaultBranch =
      branchesRes.branches.find((b) => b.default || b.primary) || branchesRes.branches[0];
    if (!defaultBranch) {
      throw new Error(`No branches found in Neon project ${projectId}.`);
    }
    branchId = defaultBranch.id;
  }

  // Pick a role on the branch
  const rolesRes = await neonFetch<{ roles: Array<{ name: string; protected?: boolean }> }>(
    `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/roles`
  );
  const role =
    rolesRes.roles.find((r) => r.name === 'neondb_owner') ||
    rolesRes.roles.find((r) => !r.protected) ||
    rolesRes.roles[0];
  if (!role) {
    throw new Error(`No usable PostgreSQL role found on branch ${branchId}.`);
  }

  // Create database if it does not already exist
  try {
    await neonFetch(`/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/databases`, {
      method: 'POST',
      body: JSON.stringify({
        database: {
          name: dbName,
          owner_name: role.name,
        },
      }),
    });
  } catch (err: any) {
    // 409 / 422 when database already exists is safe for idempotency
    if (err?.status !== 409 && err?.status !== 422) {
      throw err;
    }
  }

  const uriRes = await neonFetch<{ uri: string }>(
    `/projects/${encodeURIComponent(projectId)}/connection_uri?branch_id=${encodeURIComponent(branchId)}&database_name=${encodeURIComponent(dbName)}&role_name=${encodeURIComponent(role.name)}&pooled=true`
  );
  if (!uriRes?.uri) {
    throw new Error(`Neon did not return a connection URI for database ${dbName}.`);
  }
  const parsed = new URL(uriRes.uri);
  return {
    connectionUri: uriRes.uri,
    databaseName: dbName,
    databaseHost: parsed.hostname,
    projectId,
    branchId,
    roleName: role.name,
  };
}

export async function dropNeonDatabaseForTenant(params: {
  databaseName: string;
}): Promise<void> {
  if (!isNeonProvisioningConfigured()) return;
  if (env.neonProvisionMode !== 'database' || !env.neonProjectId) return;

  let branchId = env.neonBranchId;
  if (!branchId) {
    const branchesRes = await neonFetch<{ branches: Array<{ id: string; default?: boolean; primary?: boolean }> }>(
      `/projects/${encodeURIComponent(env.neonProjectId)}/branches`
    );
    const defaultBranch =
      branchesRes.branches.find((b) => b.default || b.primary) || branchesRes.branches[0];
    branchId = defaultBranch?.id || '';
  }
  if (!branchId) return;

  try {
    await neonFetch(
      `/projects/${encodeURIComponent(env.neonProjectId)}/branches/${encodeURIComponent(branchId)}/databases/${encodeURIComponent(params.databaseName)}`,
      { method: 'DELETE' }
    );
  } catch (err: any) {
    if (err?.status !== 404) throw err;
  }
}
