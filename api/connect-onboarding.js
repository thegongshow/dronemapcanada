// POST /api/connect-onboarding
// Auth: Supabase JWT (provider or province admin). Creates/reuses a Stripe
// Connect Express account for the signed-in user and returns a hosted
// onboarding link { url }. Completion is tracked via account.updated webhook.
import { configured, notConfigured, db, requireUser, stripe, siteUrl } from "./_lib.js";

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  const user = await requireUser(req);
  if (!user) return res.status(401).json({ error: "sign_in_required" });

  try {
    const [existing] = await db(
      `provider_payout_accounts?user_id=eq.${user.id}&select=*`
    );
    let accountId = existing?.stripe_account_id;

    if (!accountId) {
      const account = await stripe("accounts", {
        type: "express",
        country: "CA",
        email: user.email,
        capabilities: { transfers: { requested: true } },
        metadata: { supabase_user_id: user.id },
      });
      accountId = account.id;
      await db("provider_payout_accounts", {
        method: "POST",
        prefer: "resolution=merge-duplicates",
        body: { user_id: user.id, stripe_account_id: accountId },
      });
    }

    if (existing?.stripe_onboarding_complete)
      return res.status(200).json({ url: null, complete: true });

    const link = await stripe("account_links", {
      account: accountId,
      type: "account_onboarding",
      refresh_url: `${siteUrl()}/#/provider?stripe=refresh`,
      return_url: `${siteUrl()}/#/provider?stripe=return`,
    });
    return res.status(200).json({ url: link.url, complete: false });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "onboarding_failed" });
  }
}
