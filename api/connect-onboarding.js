// POST /api/connect-onboarding
// Auth: Supabase JWT (provider or province admin). Creates/reuses a Stripe
// Accounts v2 recipient account for the signed-in user and returns a hosted
// onboarding link { url } to link their financial institution.
// { email_link:true } also emails the setup link to the user.
// { action:"unlink" } removes the caller's linked Stripe account;
// { action:"admin_unlink", user_id|email } (platform admin only)
// removes another user's.
// { action:"admin_share_payout_account", province, source_email }
// (platform admin only) points that province desk login (e.g.
// on@dronemapcanada.ca) at the named provider's Stripe Connect
// account, so desk 25% and provider 70% pay the same bank. Creates
// the provider's Connect account first if they have not started
// setup, so one onboarding by either login completes both.
import { configured, notConfigured, db, requireUser } from "./_lib.js";
import { ensureConnectAccount, connectOnboardingLink, emailPayoutSetup,
  getConnectStatus, unlinkConnectAccount, sharePayoutAccount }
  from "./_connect.js";
import { logAudit } from "./_audit.js";

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  if (!user) return res.status(401).json({ error: "sign_in_required" });
  try {
    let profile;
    try {
      [profile] = await db(
        `profiles?id=eq.${user.id}&select=role,display_name,province_admin_code`);
    } catch (e) {
      /* Live DB may predate province_admin_code (see migration
         2026-12-15-province-admin-code.sql); payout setup must not break. */
      if (!/province_admin_code|schema cache/i.test(e.message || "")) throw e;
      [profile] = await db(
        `profiles?id=eq.${user.id}&select=role,display_name`);
    }
    /* A platform admin who is also a provincial admin (Robin / BC) counts
       as province_admin here; the Connect account is per-user either way. */
    if (req.body?.status_only)
      return res.status(200).json(await getConnectStatus(user.id));
    if (req.body?.action === "unlink")
      return res.status(200).json(await unlinkConnectAccount(user.id));
    if (req.body?.action === "admin_unlink") {
      if (profile?.role !== "platform_admin")
        return res.status(403).json({ error: "platform_admin_only" });
      let targetId = req.body.user_id || null;
      if (!targetId && req.body.email) {
        const [target] = await db(
          `profiles?email=eq.${encodeURIComponent(String(req.body.email).trim().toLowerCase())}&select=id`);
        targetId = target?.id || null;
      }
      if (!targetId)
        return res.status(404).json({ error: "user_not_found" });
      const out=await unlinkConnectAccount(targetId);
      await logAudit({user,action:"admin_unlink_stripe",target:req.body.email||targetId});
      return res.status(200).json(out);
    }
    if (req.body?.action === "admin_share_payout_account") {
      if (profile?.role !== "platform_admin")
        return res.status(403).json({ error: "platform_admin_only" });
      const province = String(req.body.province || "").trim().toUpperCase();
      const sourceEmail = String(req.body.source_email || "")
        .trim().toLowerCase();
      if (!/^[A-Z]{2}$/.test(province) ||
          !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(sourceEmail))
        return res.status(400).json({ error: "invalid_share",
          message: "Province and the provider's account email are required." });
      const [row] = await db(
        `provinces?code=eq.${province}&select=code,admin_user_id,admin_name,admin_email`);
      const deskEmail = String(row?.admin_email || "").trim().toLowerCase();
      if (!row || !deskEmail)
        return res.status(404).json({ error: "desk_not_assigned",
          message: `No provincial admin is assigned for ${province} yet — assign the desk email first.` });
      const [desk] = await db(
        `profiles?email=eq.${encodeURIComponent(deskEmail)}&select=id,email,role,display_name,province_admin_code`);
      if (!desk)
        return res.status(404).json({ error: "desk_not_signed_up",
          message: `${deskEmail} has not signed up yet — ask them to create that desk account first, then assign Stripe reuse.` });
      const [source] = await db(
        `profiles?email=eq.${encodeURIComponent(sourceEmail)}&select=id,email,role,display_name`);
      if (!source)
        return res.status(404).json({ error: "source_not_found",
          message: `No account exists for ${sourceEmail} yet.` });
      const [sourceProvider] = await db(
        `provider_profiles?user_id=eq.${source.id}&select=id,display_name,province`)
        .catch(() => []);
      if (!sourceProvider)
        return res.status(400).json({ error: "source_not_provider",
          message: `${sourceEmail} is not a reviewer account, so it has no provider Stripe account to reuse.` });
      // One authoritative desk holder: heal the provinces row to the
      // desk login and demote any other province_admin holder (e.g.
      // an invite accepted under a personal/company email), so there
      // is never a second desk identity. Provider-role desk VIEWERS
      // (personal login, code set, role preserved) are kept.
      await db(`provinces?code=eq.${province}`, { method: "PATCH",
        body: { admin_user_id: desk.id, admin_email: deskEmail } });
      if (desk.role !== "platform_admin" &&
          (desk.role !== "province_admin" ||
           desk.province_admin_code !== province))
        await db(`profiles?id=eq.${desk.id}`, { method: "PATCH",
          body: { role: "province_admin", province_admin_code: province } });
      let demoted = 0;
      const others = await db(
        `profiles?province_admin_code=eq.${province}&select=id,email,role`)
        .catch(() => []);
      for (const other of others || []) {
        if (other.id === desk.id || other.role !== "province_admin") continue;
        const [otherProvider] = await db(
          `provider_profiles?user_id=eq.${other.id}&select=id`).catch(() => []);
        await db(`profiles?id=eq.${other.id}`, { method: "PATCH",
          body: { role: otherProvider ? "provider" : "candidate",
                  province_admin_code: null } });
        demoted++;
      }
      // Create the provider's Connect account if setup has not begun,
      // then point the desk login at that same account.
      await ensureConnectAccount(source.id, source.email,
        sourceProvider.display_name || source.display_name);
      const shared = await sharePayoutAccount(source.id, desk.id,
        { force: Boolean(req.body.force) });
      await logAudit({user,province,action:"desk_reuse_provider_stripe",target:deskEmail,details:"source "+sourceEmail});
      return res.status(200).json({ ok: true, province,
        desk_email: deskEmail, source_email: sourceEmail,
        provider_name: sourceProvider.display_name || null,
        demoted_duplicates: demoted, ...shared });
    }
    // Only reviewers / provincial / platform admins get a payout
    // account — a plain candidate must not mint Connect accounts.
    const [ownProvider] = await db(
      `provider_profiles?user_id=eq.${user.id}&select=id`).catch(() => []);
    if (!ownProvider && !["provider", "province_admin", "platform_admin"]
        .includes(profile?.role))
      return res.status(403).json({ error: "provider_or_admin_only",
        message: "Payout setup is for reviewers and provincial admins." });
    const role = profile?.role === "province_admin" ||
      (profile?.role === "platform_admin" && profile?.province_admin_code)
      ? "province_admin" : "provider";
    const acct = await ensureConnectAccount(user.id, user.email,
      profile?.display_name);
    if (acct.stripe_onboarding_complete)
      return res.status(200).json({ url: null, complete: true });
    const url = await connectOnboardingLink(acct.stripe_account_id,
      role === "province_admin" ? "/admin" : "/provider");
    let emailed = null;
    if (req.body?.email_link)
      emailed = await emailPayoutSetup({ userId: user.id, email: user.email,
        name: profile?.display_name, role,
        province: profile?.province_admin_code });
    return res.status(200).json({ url, complete: false, emailed });
  } catch (e) {
    console.error(e);
    const detail = String(e.message || e).slice(0, 300);
    return res.status(e.status || 500).json({ error: "onboarding_failed", detail,
      message: detail });
  }
}
