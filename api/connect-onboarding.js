// POST /api/connect-onboarding
// Auth: Supabase JWT (provider or province admin). Creates/reuses a Stripe
// Connect Express account for the signed-in user and returns a hosted
// onboarding link { url } to link their financial institution.
// { email_link:true } also emails the setup link to the user.
import { configured, notConfigured, db, requireUser } from "./_lib.js";
import { ensureConnectAccount, connectOnboardingLink, emailPayoutSetup }
  from "./_connect.js";

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  if (!user) return res.status(401).json({ error: "sign_in_required" });
  try {
    const [profile] = await db(
      `profiles?id=eq.${user.id}&select=role,display_name,province_admin_code`);
    const role = profile?.role === "province_admin" ? "province_admin" : "provider";
    const acct = await ensureConnectAccount(user.id, user.email);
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
    return res.status(500).json({ error: "onboarding_failed" });
  }
}
