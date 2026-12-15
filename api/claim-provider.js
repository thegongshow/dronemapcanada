// POST /api/claim-provider
// Auth: Supabase JWT. If the signed-in user's email matches an invited
// provider profile (created by the platform admin, user_id still null),
// link it to their account: set provider_profiles.user_id, backfill
// services.provider_user_id, and promote profiles.role to 'provider'
// (unless they already hold an admin role). Idempotent: returns
// { claimed:false } when there is nothing to claim.
import { configured, notConfigured, db, requireUser } from "./_lib.js";
import { sendEmail, welcomeProviderEmail } from "./_email.js";
import { emailPayoutSetup } from "./_connect.js";

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  const user = await requireUser(req);
  if (!user?.email) return res.status(401).json({ error: "sign_in_required" });

  try {
    const email = user.email.toLowerCase();
    const [invited] = await db(
      `provider_profiles?invited_email=eq.${encodeURIComponent(email)}` +
        `&user_id=is.null&select=*`
    );
    if (!invited) return res.status(200).json({ claimed: false });

    await db(`provider_profiles?id=eq.${invited.id}`, {
      method: "PATCH",
      body: { user_id: user.id, invited_email: null },
    });
    await db(`services?provider_id=eq.${invited.id}`, {
      method: "PATCH",
      body: { provider_user_id: user.id },
    });
    const [profile] = await db(`profiles?id=eq.${user.id}&select=role`);
    if (profile && profile.role === "candidate") {
      await db(`profiles?id=eq.${user.id}`, {
        method: "PATCH",
        body: { role: "provider" },
      });
    }
    await sendEmail({ to: user.email, ...welcomeProviderEmail({
      name: invited.display_name, city: invited.city, province: invited.province }) });
    // Bank-link setup email so the new provider can actually get paid.
    await emailPayoutSetup({ userId: user.id, email: user.email,
      name: invited.display_name, role: "provider", province: invited.province });
    return res.status(200).json({ claimed: true, provider_id: invited.id });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "claim_failed" });
  }
}
