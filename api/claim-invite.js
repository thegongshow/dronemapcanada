// POST /api/claim-invite  Auth: Supabase JWT.
// If a province was reserved for this user's email by a platform-admin
// invite (provinces.admin_email, admin_user_id still null), promote the
// user to province_admin for that province and link the province row.
// Idempotent; never demotes a platform admin. Called on every sign-in
// sync, so an invited provincial admin lands on their desk automatically.
import { configured, notConfigured, db, requireUser,
  isPlatformAdminEmail, enforcePlatformAdminAllowlist } from "./_lib.js";
import { emailPayoutSetup } from "./_connect.js";

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  if (!user?.email) return res.status(401).json({ error: "sign_in_required" });
  // Role grants are email-keyed: only a confirmed email may claim one.
  if (!user.email_confirmed_at && !user.confirmed_at)
    return res.status(200).json({ claimed: false, reason: "email_unconfirmed" });

  try {
    const email = user.email.toLowerCase();
    // Non-allowlisted platform admins are demoted on every sign-in
    // sync (provider + desk view preserved); stale reservations can
    // never regrant full access.
    if (!isPlatformAdminEmail(email))
      await enforcePlatformAdminAllowlist(user.id, email).catch(() => {});
    // Platform-admin reservation (admin-granted, matched by the
    // signed-in account's email — never by a link parameter).
    try {
      const [grant] = await db(
        `role_invites?email=eq.${encodeURIComponent(email)}` +
        `&role=eq.platform_admin&claimed_at=is.null&select=id`);
      if (grant && isPlatformAdminEmail(email)) {
        await db(`profiles?id=eq.${user.id}`, { method: "PATCH",
          body: { role: "platform_admin" } });
        await db(`role_invites?id=eq.${grant.id}`, { method: "PATCH",
          body: { claimed_at: new Date().toISOString(), claimed_by: user.id } })
          .catch(() => {});
        return res.status(200).json({ claimed: true, role: "platform_admin" });
      }
    } catch (e) { /* role_invites migration not run yet */ }
    // Sign-up lock: self sign-up is candidate/provider only.
    // Province admin exists only where a provinces row names this
    // account (platform-admin assignment); a stray province_admin
    // role with no such row is demoted on every sign-in sync.
    const [selfProfile] = await db(
      `profiles?id=eq.${user.id}&select=role,province_admin_code`)
      .catch(() => []);
    if (selfProfile?.role === "province_admin") {
      const named = await db(
        `provinces?or=(admin_user_id.eq.${user.id},admin_email.eq.${encodeURIComponent(email)})&select=code`)
        .catch(() => []);
      if (!named?.length) {
        const [ownProv] = await db(
          `provider_profiles?user_id=eq.${user.id}&select=id`).catch(() => []);
        await db(`profiles?id=eq.${user.id}`, { method: "PATCH", body: {
          role: ownProv ? "provider" : "candidate",
          province_admin_code: null } }).catch(() => {});
      }
    }
    const reservedRows = await db(
      `provinces?admin_email=eq.${encodeURIComponent(email)}&select=code,admin_user_id`);
    const [reserved] = reservedRows || [];
    if (!reserved) return res.status(200).json({ claimed: false });
    // Interim multi-province coverage: rows already naming this user
    // (Robin West / Scott East) are assignments, not reservations —
    // never overwrite their primary province code or re-email setup.
    if ((reservedRows || []).every((r) => r.admin_user_id === user.id))
      return res.status(200).json({ claimed: true, already: true,
        provinces: reservedRows.map((r) => r.code) });
    if (reserved.admin_user_id && reserved.admin_user_id !== user.id)
      return res.status(200).json({ claimed: false });
    const code = reserved.code;
    const [profile] = await db(
      `profiles?id=eq.${user.id}&select=role,display_name,province_admin_code`);
    const already = reserved.admin_user_id === user.id &&
      (profile?.role === "province_admin" || profile?.role === "platform_admin") &&
      profile?.province_admin_code === code;
    if (already) return res.status(200).json({ claimed: true, already: true, province: code });

    const [ownProvider] = await db(
      `provider_profiles?user_id=eq.${user.id}&select=id`).catch(() => []);
    const patch = (profile?.role === "platform_admin" || ownProvider)
      ? { province_admin_code: code }
      : { role: "province_admin", province_admin_code: code };
    await db(`profiles?id=eq.${user.id}`, { method: "PATCH", body: patch });
    await db(`provinces?code=eq.${code}`, { method: "PATCH", body: {
      admin_user_id: user.id,
      admin_name: profile?.display_name || user.user_metadata?.display_name || null,
      admin_email: email } });
    // Bank-link setup email so the new provincial admin can get paid.
    await emailPayoutSetup({ userId: user.id, email,
      name: profile?.display_name, role: "province_admin", province: code });
    return res.status(200).json({ claimed: true, province: code });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "claim_invite_failed" });
  }
}
