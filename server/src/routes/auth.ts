import crypto from 'node:crypto';
import { PERMS, type Perm, type Role } from '../../../shared/types.ts';
import { audit } from '../audit.ts';
import { requireUser } from '../auth.ts';
import { bad, conflict, HttpError, rateLimit, clearRateLimit, unauthorized, V, type Router } from '../http.ts';
import {
  burnPasswordTime,
  generateTemporaryPassword,
  hashPassword,
  newId,
  passwordProblem,
  passwordStamp,
  signToken,
  validateNewPassword,
  verifyPassword,
} from '../security.ts';
import { parseEmail, parseShopFields, shopView } from '../shopFields.ts';
import { j } from '../db/index.ts';
import { getTenantDb, resolveUserTenantFromDirectory, syncUserToDirectory } from '../db/tenantManager.ts';
import { ensureTenantSubscriptionRow, getTenantSubscription, listPlans } from '../services/subscriptionService.ts';
import { enqueuePasswordResetLinkEmail, getMailerConfig } from '../services/mailer.ts';

export const permsFor = (role: Role): Perm[] => (Object.keys(PERMS) as Perm[]).filter((p) => (PERMS[p] as readonly Role[]).includes(role));
export const userView = (u: any) => {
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
    employeeId: u.id,
    name: u.name,
    email: u.email,
    username: u.username || null,
    role: u.role as Role,
    status: u.status || (u.active ? 'ACTIVE' : 'DISABLED'),
    mustChangePassword: Boolean(u.mustChangePassword ?? u.must_change_password),
    branchId: u.branchId ?? u.branch_id ?? null,
    assignedLocation,
    assignedCounter,
    allowedLocations,
  };
};

const weak = (pw: unknown) => {
  const p = passwordProblem(pw);
  if (p) throw bad(p, 'WEAK_PASSWORD', { field: 'Password' });
};

/** The secret that signs tokens is the same one the request checker uses: it is passed in once, from createApp. */
export function registerAuth(r: Router, tokens: { secret: string; ttlSeconds: number }) {
  const issueToken = (u: any) =>
    signToken({ sub: u.id, tid: u.tenantId, ph: passwordStamp(u.passwordHash), role: u.role, branchId: u.branchId ?? u.branch_id ?? null }, tokens.secret, tokens.ttlSeconds);

  // Public subscription plans list for Registration screen
  r.get('/api/auth/plans', async (ctx) => ({
    success: true,
    plans: await listPlans(ctx.masterDb, false),
  }));

  // Create a new shop and its first (owner) user in Central Master DB.
  r.post('/api/auth/register', async (ctx) => {
    rateLimit(`reg:${ctx.ip}`, 10, 60 * 60_000);
    const b = ctx.body ?? {};
    const shop = parseShopFields(b);
    const ownerName = V.str(b.ownerName, 'Your name', { required: true, max: 80 });
    const email = parseEmail(b.email);
    weak(b.password);
    const existingInUsers = await ctx.masterDb.one('SELECT 1 AS x FROM users WHERE lower(email) = ?', [email]);
    const existingInDir = await ctx.masterDb.one('SELECT 1 AS x FROM master_user_directory WHERE lower(email) = ?', [email]).catch(() => undefined);
    if (existingInUsers || existingInDir) {
      throw conflict('An account with this email already exists. Please sign in instead.', 'EMAIL_TAKEN');
    }
    const tenantId = newId('t');
    const userId = newId('u');
    const passwordHash = hashPassword(b.password);
    const planCode = b.planCode ? String(b.planCode).trim().toUpperCase() : 'STANDARD';
    const rawProStores = b.proStoreOption ?? b.proStores;
    const proStoreOption = planCode === 'PRO' ? (Number(rawProStores) === 5 ? 5 : 3) : null;
    const isTrial = b.startTrial === true;
    const billingCycle = !isTrial && b.billingCycle === 'yearly' ? 'yearly' : 'monthly';
    const paymentRef = !isTrial && b.paymentRef ? String(b.paymentRef).trim() : null;
    const notes = b.notes ? String(b.notes).trim() : null;
    const subStatus = isTrial ? 'trial' : 'pending_payment';
    const payStatus = isTrial ? 'trial' : 'pending';
    try {
      await ctx.masterDb.tx(async (q) => {
        await q.exec(
          `INSERT INTO tenants
            (id, name, shop_name, owner_name, email, owner_email, mobile_number, phone, business_type, gstin, state_code, address, upi_id, invoice_prefix, language, locations, plan, subscription_plan, pro_store_option, subscription_status, payment_status, provisioning_status, pending_admin_password_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?, ?)`,
          [
            tenantId, shop.name, shop.name, ownerName, email, email, shop.phone, shop.phone,
            shop.businessType, shop.gstin, shop.stateCode, shop.address, shop.upiId,
            shop.invoicePrefix, shop.language, j(shop.locations), planCode.toLowerCase(),
            planCode, proStoreOption, subStatus, payStatus, 'pending_payment', passwordHash,
          ],
        );
        await q.exec(
          `INSERT INTO users (id, tenant_id, name, email, password_hash, role, last_login_at)
           VALUES (?, ?, ?, ?, ?, 'owner', now())`,
          [userId, tenantId, ownerName, email, passwordHash]
        );
        const locs: string[] = Array.isArray(shop.locations) && shop.locations.length ? shop.locations : ['MAIN'];
        for (const loc of locs) {
          const code = String(loc).trim().toUpperCase();
          if (!code) continue;
          await q.exec(
            `INSERT INTO branches (id, tenant_id, code, name, address, phone, active, counters)
             VALUES (?, ?, ?, ?, ?, ?, TRUE, '["COUNTER-1"]')
             ON CONFLICT (tenant_id, code) DO NOTHING`,
            [newId('br'), tenantId, code, `${shop.name || 'Main'} (${code})`, shop.address || null, shop.phone || null],
          );
        }
        await ensureTenantSubscriptionRow(q, tenantId, {
          customerUserId: userId,
          activatedBy: userId,
          activatedByName: ownerName,
          defaultPlanCode: planCode,
          proStoreOption,
          status: subStatus,
          paymentStatus: payStatus,
          billingCycle,
          days: isTrial ? 7 : billingCycle === 'yearly' ? 365 : 30,
          paymentRef,
          notes,
        });
        await audit(q, ctx, { action: 'shop.create', entity: 'tenant', entityId: tenantId, tenantId, userId, userName: ownerName, detail: { name: shop.name, businessType: shop.businessType, planCode } });
      });
    } catch (e: any) {
      if (e?.code === '23505' && String(e.constraint ?? '').includes('users_email')) throw conflict('An account with this email already exists. Please sign in instead.', 'EMAIL_TAKEN');
      throw e;
    }
    await syncUserToDirectory(ctx.masterDb, {
      tenantId,
      userId,
      email,
      employeeCode: userId,
      role: 'owner',
      active: true,
    });
    const tenant = await ctx.masterDb.one('SELECT * FROM tenants WHERE id = ?', [tenantId]);
    const subscription = await getTenantSubscription(ctx.masterDb, tenantId, { skipCache: true }).catch(() => null);
    return {
      token: issueToken({ id: userId, tenantId, passwordHash, role: 'owner' }),
      user: { id: userId, name: ownerName, email, role: 'owner' as Role },
      shop: shopView(tenant),
      perms: permsFor('owner'),
      subscription,
    };
  });

  r.post('/api/auth/login', async (ctx) => {
    const rawLogin = V.str(
      ctx.body?.identifier || ctx.body?.email || ctx.body?.login || ctx.body?.employeeId,
      'Username or email ID',
      { required: true, max: 254 }
    ).trim();
    const password = V.str(ctx.body?.password, 'Password', { required: true, max: 128 });
    const loginLower = rawLogin.toLowerCase();
    const loginUpper = rawLogin.toUpperCase();
    rateLimit(`login:${ctx.ip}:${loginLower}`, 10, 15 * 60_000);
    rateLimit(`login-ip:${ctx.ip}`, 100, 15 * 60_000);

    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawLogin);
    const dirMatch = await resolveUserTenantFromDirectory(ctx.masterDb, rawLogin);
    let targetDb = ctx.masterDb;
    if (dirMatch?.tenantId) {
      try {
        targetDb = await getTenantDb(dirMatch.tenantId, ctx.masterDb);
      } catch {
        targetDb = ctx.masterDb;
      }
    }

    const queryUser = async (dbToQuery: typeof targetDb) => {
      if (isEmail) {
        return dbToQuery.one(
          `SELECT id, tenant_id, name, email, username, role, active, status, must_change_password, branch_id, password_hash, assigned_location, assigned_counter, allowed_locations
           FROM users
           WHERE lower(email) = ? AND deleted_at IS NULL`,
          [loginLower]
        );
      }
      const cleanUsername = loginLower.startsWith('@') ? loginLower.slice(1) : loginLower;
      return dbToQuery.one(
        `SELECT id, tenant_id, name, email, username, role, active, status, must_change_password, branch_id, password_hash, assigned_location, assigned_counter, allowed_locations
         FROM users
         WHERE (lower(username) = ? OR upper(id) = ? OR lower(id) = ? OR lower(email) = ?) AND deleted_at IS NULL`,
        [cleanUsername, loginUpper, loginLower, `${cleanUsername}@billing.local`]
      );
    };

    let u: any = await queryUser(targetDb);
    if (!u && targetDb !== ctx.masterDb) {
      u = await queryUser(ctx.masterDb);
      if (u) targetDb = ctx.masterDb;
    }
    if (!u && ctx.db !== targetDb && ctx.db !== ctx.masterDb) {
      u = await queryUser(ctx.db);
      if (u) targetDb = ctx.db;
    }

    if (!u) {
      burnPasswordTime(password);
      throw new HttpError(401, 'BAD_LOGIN', 'Incorrect username/email or password');
    }
    if (!verifyPassword(password, u.passwordHash)) {
      await audit(targetDb, ctx, { action: 'auth.login_failed', entity: 'user', entityId: u.id, tenantId: u.tenantId, userId: u.id, userName: u.name });
      throw new HttpError(401, 'BAD_LOGIN', 'Incorrect username/email or password');
    }
    if (u.status === 'DISABLED' || !u.active) {
      throw new HttpError(403, 'ACCOUNT_OFF', 'This account has been switched off. Please contact your Super Admin.');
    }

    if (u.role === 'manager' || u.role === 'store_manager') {
      try {
        const row = await targetDb.one(
          "SELECT enabled FROM role_module_access WHERE tenant_id = ? AND role = 'owner' AND module_key = 'store_manager' LIMIT 1",
          [u.tenant_id ?? u.tenantId]
        );
        if (row && !row.enabled) {
          throw new HttpError(403, 'MODULE_DISABLED', 'Store Manager module is currently disabled in Developer settings.');
        }
      } catch (err: any) {
        if (err instanceof HttpError) throw err;
      }
    }

    const mustChange = Boolean(u.mustChangePassword ?? u.must_change_password);
    if (mustChange) {
      const changeToken = signToken(
        {
          sub: u.id,
          tid: u.tenantId,
          ph: passwordStamp(u.passwordHash),
          role: u.role,
          branchId: u.branchId ?? u.branch_id ?? null,
          scope: 'pwd_change',
        },
        tokens.secret,
        15 * 60
      );
      return {
        requirePasswordChange: true,
        changeToken,
      };
    }

    const nextStatus = u.status === 'INVITED' ? 'ACTIVE' : (u.status || 'ACTIVE');
    await targetDb.exec(
      'UPDATE users SET last_login_at = now(), status = ? WHERE id = ?',
      [nextStatus, u.id]
    );
    u.status = nextStatus;

    await syncUserToDirectory(ctx.masterDb, {
      tenantId: u.tenantId,
      userId: u.id,
      email: u.email,
      username: u.username ?? null,
      employeeCode: u.id,
      role: u.role,
      active: u.active !== false,
    });

    await audit(targetDb, ctx, { action: 'auth.login', entity: 'user', entityId: u.id, tenantId: u.tenantId, userId: u.id, userName: u.name });
    let shop = await targetDb.one('SELECT * FROM tenants WHERE id = ?', [u.tenantId]);
    if (!shop && targetDb !== ctx.masterDb) {
      shop = await ctx.masterDb.one('SELECT * FROM tenants WHERE id = ?', [u.tenantId]);
    }
    const uv = userView(u);
    const subscription = u.role === 'developer'
      ? null
      : await getTenantSubscription(ctx.masterDb, u.tenantId, { skipCache: true }).catch(() => null);
    return {
      token: issueToken(u),
      user: uv,
      shop: shopView(shop),
      perms: permsFor(u.role),
      role: uv.role,
      branchId: uv.branchId,
      subscription,
    };
  });

  r.get('/api/auth/me', requireUser, async (ctx) => {
    let shop = await ctx.db.one('SELECT * FROM tenants WHERE id = ?', [ctx.user!.tenantId]);
    if (!shop && ctx.db !== ctx.masterDb) {
      shop = await ctx.masterDb.one('SELECT * FROM tenants WHERE id = ?', [ctx.user!.tenantId]);
    }
    const uv = userView(ctx.user);
    const subscription = ctx.user!.role === 'developer'
      ? null
      : await getTenantSubscription(ctx.masterDb, ctx.user!.tenantId).catch(() => null);
    return { user: uv, shop: shopView(shop), perms: permsFor(ctx.user!.role), role: uv.role, branchId: uv.branchId, subscription };
  });

  // Tokens are stateless: the browser simply forgets its token. Recorded so the audit trail shows sign-outs.
  r.post('/api/auth/logout', requireUser, async (ctx) => {
    try {
      const closeActiveShift = ctx.body?.closeActiveShift === true || ctx.query?.closeActiveShift === 'true';
      if (closeActiveShift) {
        await ctx.db.exec(
          `UPDATE shifts 
           SET status = 'closed', closed_at = now(), note = CASE 
             WHEN note IS NULL OR note = '' THEN 'Closed on cashier logout'
             ELSE note || ' (Closed on cashier logout)'
           END
           WHERE tenant_id = ? AND user_id = ? AND status = 'open'`,
          [ctx.user!.tenantId, ctx.user!.id],
        );
      }

      // Clear counter assignment if no active open shift exists (or if shift was closed on logout)
      const hasOpenShift = await ctx.db.one(
        "SELECT id FROM shifts WHERE tenant_id = ? AND user_id = ? AND status = 'open' LIMIT 1",
        [ctx.user!.tenantId, ctx.user!.id],
      );
      if (!hasOpenShift) {
        await ctx.db.exec(
          'UPDATE users SET counter_id = NULL, assigned_counter = NULL, updated_at = now() WHERE id = ? AND tenant_id = ?',
          [ctx.user!.id, ctx.user!.tenantId],
        );
      }
    } catch {}
    await audit(ctx.db, ctx, { action: 'auth.logout', entity: 'user', entityId: ctx.user!.id });
    return { ok: true };
  });

  // Changing your own password signs out every other device (their tokens carry the old password fingerprint).
  r.post('/api/auth/change-password', requireUser, async (ctx) => {
    rateLimit(`pw:${ctx.user!.id}`, 10, 15 * 60_000);
    const cur = V.str(ctx.body?.currentPassword, 'Current password', { required: true, max: 128 });
    const next = V.str(ctx.body?.newPassword, 'New password', { required: true, max: 128 });

    const u = await ctx.db.one<any>(
      `SELECT id, tenant_id, name, email, username, role, status, active, branch_id, password_hash, assigned_location, assigned_counter, allowed_locations
       FROM users WHERE id = ? AND tenant_id = ?`,
      [ctx.user!.id, ctx.user!.tenantId]
    );
    if (!u) throw unauthorized('User not found');

    if (!verifyPassword(cur, u.passwordHash)) {
      throw new HttpError(400, 'BAD_PASSWORD', 'Current password is incorrect', { field: 'Current password' });
    }

    const valErr = validateNewPassword(next, cur);
    if (valErr) {
      throw bad(valErr, 'WEAK_PASSWORD', { field: 'New password' });
    }

    const passwordHash = hashPassword(next);
    const nextStatus = u.status === 'INVITED' ? 'ACTIVE' : (u.status || 'ACTIVE');

    await ctx.db.tx(async (q) => {
      await q.exec(
        `UPDATE users
         SET password_hash = ?,
             must_change_password = false,
             password_changed_at = now(),
             status = ?,
             updated_at = now()
         WHERE id = ?`,
        [passwordHash, nextStatus, u.id]
      );
      await audit(q, ctx, { action: 'auth.password_changed', entity: 'user', entityId: u.id });
    });

    u.passwordHash = passwordHash;
    u.mustChangePassword = false;
    u.status = nextStatus;

    const token = issueToken(u);
    const shop = await ctx.db.one('SELECT * FROM tenants WHERE id = ?', [u.tenantId]);
    const uv = userView(u);
    return {
      token,
      user: uv,
      shop: shopView(shop),
      perms: permsFor(u.role),
      role: uv.role,
      branchId: uv.branchId,
    };
  });

  // Step 5: Forgot-password flow with database tokens and single-use link
  r.post('/api/auth/forgot-password', async (ctx) => {
    const rawIdentifier = V.str(
      ctx.body?.identifier || ctx.body?.email || ctx.body?.username || ctx.body?.login,
      'Username or email ID',
      { required: true, max: 254 }
    ).trim();

    rateLimit(`forgot-pw:${ctx.ip}`, 5, 15 * 60_000);
    rateLimit(`forgot-pw-id:${rawIdentifier.toLowerCase()}`, 5, 15 * 60_000);

    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawIdentifier);
    let u: any = null;
    if (isEmail) {
      u = await ctx.db.one<any>(
        'SELECT id, tenant_id, name, email, username FROM users WHERE lower(email) = ? AND deleted_at IS NULL',
        [rawIdentifier.toLowerCase()]
      );
    } else {
      const cleanUsername = rawIdentifier.startsWith('@') ? rawIdentifier.slice(1) : rawIdentifier;
      u = await ctx.db.one<any>(
        'SELECT id, tenant_id, name, email, username FROM users WHERE (lower(username) = ? OR lower(id) = ?) AND deleted_at IS NULL',
        [cleanUsername.toLowerCase(), rawIdentifier.toLowerCase()]
      );
    }

    if (u && u.email) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const tokenId = newId('rst');

      await ctx.db.exec(
        `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, now() + interval '30 minutes', now())`,
        [tokenId, u.id, tokenHash]
      );

      const config = getMailerConfig();
      const resetUrl = `${config.appLoginUrl || 'http://localhost:3000'}/reset-password?token=${rawToken}`;

      enqueuePasswordResetLinkEmail(ctx.db, {
        tenantId: u.tenant_id,
        userId: u.id,
        toEmail: u.email,
        userName: u.name,
        resetUrl,
      }).catch((err) => {
        console.warn('[Forgot Password] Failed to enqueue email:', err.message);
      });
    }

    return {
      ok: true,
      message: "If an account exists, we've emailed a reset link.",
    };
  });

  r.post('/api/auth/reset-password', async (ctx) => {
    rateLimit(`reset-pw:${ctx.ip}`, 5, 15 * 60_000);
    const token = V.str(ctx.body?.token, 'Reset token', { required: true });
    const next = V.str(ctx.body?.newPassword, 'New password', { required: true, max: 128 });

    const valErr = validateNewPassword(next);
    if (valErr) throw bad(valErr, 'WEAK_PASSWORD', { field: 'New password' });

    const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');
    const record = await ctx.db.one<any>(
      `SELECT t.id, t.user_id, t.expires_at, t.used_at, u.tenant_id, u.name
       FROM password_reset_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?`,
      [tokenHash]
    );

    if (!record || record.used_at || new Date(record.expires_at).getTime() < Date.now()) {
      throw bad('This password reset link is invalid or has expired.', 'EXPIRED_TOKEN');
    }

    const passwordHash = hashPassword(next);
    await ctx.db.tx(async (q) => {
      await q.exec(
        `UPDATE users
         SET password_hash = ?,
             must_change_password = false,
             password_changed_at = now(),
             status = CASE WHEN status = 'INVITED' THEN 'ACTIVE' ELSE status END,
             updated_at = now()
         WHERE id = ?`,
        [passwordHash, record.user_id]
      );
      await q.exec('UPDATE password_reset_tokens SET used_at = now() WHERE id = ?', [record.id]);
      await audit(q, ctx, { action: 'auth.password_reset', entity: 'user', entityId: record.user_id });
    });

    return { ok: true, message: 'Password reset. Sign in with your new password.' };
  });

  // Return public feature flags (e.g. whether store manager module/role is enabled)
  r.get('/api/auth/features', async (ctx) => {
    try {
      const row = await ctx.db.one(
        "SELECT enabled FROM role_module_access WHERE role = 'owner' AND module_key = 'store_manager' ORDER BY updated_at DESC LIMIT 1"
      );
      const storeManagerEnabled = row ? Boolean(row.enabled) : true;
      return { success: true, storeManagerEnabled };
    } catch {
      return { success: true, storeManagerEnabled: true };
    }
  });

  // Return ONLY public demo businesses (t_demo_*) for preview and sandbox exploration.
  // Real registered customer businesses are NEVER leaked here!
  r.get('/api/auth/demo-businesses', async (ctx) => {
    const rows = await ctx.db.query(
      `SELECT t.id, t.name, t.business_type as "businessType", t.gstin, t.phone, t.address, t.invoice_prefix as "invoicePrefix",
              u.email as "ownerEmail", u.name as "ownerName"
       FROM tenants t
       LEFT JOIN users u ON u.tenant_id = t.id AND u.role = 'owner'
       WHERE t.id LIKE 't_demo_%'
       ORDER BY t.created_at ASC`
    );
    return { businesses: rows };
  });

  // Switch to another demo business without re-entering credentials (strictly demo only!)
  r.post('/api/auth/demo-switch', async (ctx) => {
    const tenantId = ctx.body?.tenantId;
    if (!tenantId) throw bad('tenantId is required', 'VALIDATION');
    if (!String(tenantId).startsWith('t_demo_')) {
      throw new HttpError(403, 'FORBIDDEN', 'Access denied: Cannot switch to private customer business');
    }
    const u = await ctx.db.one(
      `SELECT u.id, u.tenant_id, u.name, u.email, u.role, u.active, u.password_hash 
       FROM users u 
       WHERE u.tenant_id = ? AND u.role = 'owner' LIMIT 1`,
      [tenantId]
    );
    if (!u) throw new HttpError(404, 'NOT_FOUND', 'Demo business account not found');
    const shop = await ctx.db.one('SELECT * FROM tenants WHERE id = ?', [u.tenantId]);
    return { token: issueToken(u), user: userView(u), shop: shopView(shop), perms: permsFor(u.role) };
  });

  // Return ONLY the businesses belonging to the current authenticated user
  r.get('/api/auth/my-businesses', requireUser, async (ctx) => {
    const user = ctx.user!;
    const rows = await ctx.masterDb.query(
      `SELECT t.id, t.name, t.business_type as "businessType", t.gstin, t.phone, t.address, t.invoice_prefix as "invoicePrefix",
              u.email as "ownerEmail", u.name as "ownerName"
       FROM tenants t
       JOIN users u ON u.tenant_id = t.id
       WHERE u.id = ? OR (lower(u.email) = lower(?) AND u.role = 'owner')
       ORDER BY t.created_at ASC`,
      [user.id, user.email]
    );

    if (rows.length === 0) {
      const currentShop = await ctx.db.one('SELECT * FROM tenants WHERE id = ?', [user.tenantId]);
      if (currentShop) {
        rows.push({
          id: currentShop.id,
          name: currentShop.name,
          businessType: currentShop.businessType,
          gstin: currentShop.gstin,
          phone: currentShop.phone,
          address: currentShop.address,
          invoicePrefix: currentShop.invoicePrefix,
          ownerEmail: user.email,
          ownerName: user.name,
        });
      }
    }

    return { businesses: rows };
  });

  // Switch between user's own registered businesses/branches
  r.post('/api/auth/my-business-switch', requireUser, async (ctx) => {
    const tenantId = ctx.body?.tenantId;
    if (!tenantId) throw bad('tenantId is required', 'VALIDATION');
    const user = ctx.user!;
    const targetDb = await getTenantDb(String(tenantId), ctx.masterDb).catch(() => ctx.masterDb);
    let u = await targetDb.one(
      `SELECT u.id, u.tenant_id, u.name, u.email, u.role, u.active, u.password_hash 
       FROM users u 
       WHERE u.tenant_id = ? AND (u.id = ? OR (lower(u.email) = lower(?) AND u.role = 'owner'))
       LIMIT 1`,
      [tenantId, user.id, user.email]
    );
    if (!u && targetDb !== ctx.masterDb) {
      u = await ctx.masterDb.one(
        `SELECT u.id, u.tenant_id, u.name, u.email, u.role, u.active, u.password_hash 
         FROM users u 
         WHERE u.tenant_id = ? AND (u.id = ? OR (lower(u.email) = lower(?) AND u.role = 'owner'))
         LIMIT 1`,
        [tenantId, user.id, user.email]
      );
    }
    if (!u) {
      throw new HttpError(403, 'FORBIDDEN', 'Access denied: You do not have permission to access this business.');
    }
    const shop = await targetDb.one('SELECT * FROM tenants WHERE id = ?', [u.tenantId])
      ?? await ctx.masterDb.one('SELECT * FROM tenants WHERE id = ?', [u.tenantId]);
    const subscription = await getTenantSubscription(ctx.masterDb, u.tenantId).catch(() => null);
    return { token: issueToken(u), user: userView(u), shop: shopView(shop), perms: permsFor(u.role), subscription };
  });
}
