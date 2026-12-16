// POST /api/connect-onboarding
// Auth: Supabase JWT (provider or province admin). Creates/reuses a Stripe
// Accounts v2 recipient account for the signed-in user and returns a hosted
// onboarding link { url } to link their financial institution.
// { email_link:true } also emails the setup link to the user.
// { action:"unlink" } removes the caller's linked Stripe account;
// { action:"admin_unlink", user_id|email } (platform admin only)
// removes another user's.
import { configured, notConfigured, db, requireUser } from "./_lib.js";
import { ensureConnectAccount, connectOnboardingLink, emailPayoutSetup,
  getConnectStatus, unlinkConnectAccount }
  from "./_connect.js";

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
      return res.status(200).json(await unlinkConnectAccount(targetId));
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
      role === "province_admin" ? "/#/admin" : "/#/provider");
    let emailed = null;
    if (req.body?.email_link)
      emailed = await emailPayoutSetup({ userId: user.id, email: user.email,
        name: profile?.display_name, role,
        province: profile?.province_admin_code });
    return res.status(200).json({ url, complete: false, emailed });
  } catch (e) {
    console.error(e);
    const detail = String(e.message || e).slice(0, 300);
    return res.status(500).json({ error: "onboarding_failed", detail,
      message: detail });
  }
}
