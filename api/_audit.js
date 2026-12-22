// Admin activity audit log: who (platform / provincial admin) did
// what, when. Server-side only, service-role table, never blocks the
// action it records (missing table pre-migration = silent no-op).
import { db } from "./_lib.js";

const clean = (v, n = 300) => String(v ?? "").trim().slice(0, n) || null;

// logAudit({ user, role, province, action, target, details })
// user: Supabase auth user (id/email). role/province optional —
// resolved from profiles when omitted.
export async function logAudit({ user, role, province, action, target, details } = {}) {
  try {
    if (!user?.id || !action) return;
    let actorRole = role || null, actorProvince = province || null;
    if (!actorRole) {
      const [me] = await db(
        `profiles?id=eq.${user.id}&select=role,province_admin_code`).catch(() => []);
      actorRole = me?.role || null;
      actorProvince = actorProvince || me?.province_admin_code || null;
    }
    // Only admins are logged; provider/candidate self-service is
    // not — except referral invites/signups, which admins track.
    if (!["platform_admin", "province_admin"].includes(actorRole) &&
        !actorProvince && !String(action).startsWith("referral_"))
      return;
    await db("admin_audit_log", { method: "POST", body: {
      actor_user_id: user.id,
      actor_email: clean(user.email, 200),
      actor_role: clean(actorRole, 40),
      province: clean(actorProvince, 4),
      action: clean(action, 80),
      target: clean(target, 300),
      details: clean(details, 1000),
    } });
  } catch (e) { console.warn("audit log skipped:", e.message); }
}

// Actions: admin_audit_list (platform = all; desk/viewer = own
// province + own actions), admin_audit_log (client-reported admin
// changes made via direct Supabase writes, e.g. verify/suspend).
export async function handleAudit(req, res, user) {
  const [me] = await db(
    `profiles?id=eq.${user.id}&select=role,province_admin_code,email`);
  const isPlatform = me?.role === "platform_admin";
  const code = me?.province_admin_code || null;
  // A province_admin role with no desk code (stale/reassigned) has
  // no province scope: it must not list null-province platform
  // entries (province === null matched them) or write audit rows.
  if (!isPlatform && !code)
    return res.status(403).json({ error: "admin_only" });

  if (req.body?.action === "admin_audit_log") {
    const action = clean(req.body.audit_action, 80);
    if (!action) return res.status(400).json({ error: "action_required" });
    await logAudit({ user, role: me.role, province: code, action,
      target: req.body.target, details: req.body.details });
    return res.status(200).json({ ok: true });
  }
  // list
  const limit = Math.min(500, Math.max(10, Number(req.body.limit) || 200));
  let rows;
  try {
    rows = await db("admin_audit_log?select=id,created_at,actor_email," +
      "actor_role,province,action,target,details" +
      `&order=created_at.desc&limit=${limit}`);
  } catch (e) {
    if (/admin_audit_log/.test(e.message || ""))
      return res.status(200).json({ entries: [], migration_pending: true });
    throw e;
  }
  if (!isPlatform)
    rows = (rows || []).filter((r) =>
      r.province === code ||
      String(r.actor_email || "").toLowerCase() ===
        String(user.email || "").toLowerCase());
  return res.status(200).json({ entries: rows || [] });
}
