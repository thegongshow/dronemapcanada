// POST /api/send-email  Auth: Supabase JWT.
//  { type:"welcome_provider", name?, city?, province? }
//      Self: welcome email + payout-setup (bank link) email.
//  { type:"payout_setup", target_email, role, province? }  platform admin:
//      email the Stripe bank-link setup to a provider / provincial admin.
//  { type:"provider_invite", target_email, name?, city?, province? }
//      platform admin: invite a manually-added provider to claim + set up.
// Graceful no-op ({sent:false, skipped}) until RESEND_API_KEY is set.
import { configured, notConfigured, db, requireUser } from "./_lib.js";
import { sendEmail, welcomeProviderEmail, providerInviteEmail } from "./_email.js";
import { emailPayoutSetup } from "./_connect.js";

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  if (!user?.email) return res.status(401).json({ error: "sign_in_required" });
  const { type, name, city, province, target_email, role } = req.body || {};
  try {
    if (type === "welcome_provider") {
      const [ownProvider] = await db(
        `provider_profiles?user_id=eq.${user.id}&select=id`).catch(() => []);
      if (!ownProvider)
        return res.status(403).json({ error: "provider_only" });
      const welcome = await sendEmail({ to: user.email,
        ...welcomeProviderEmail({ name, city, province }) });
      let payoutSetup = null;
      if (configured())
        payoutSetup = await emailPayoutSetup({ userId: user.id,
          email: user.email, name, role: "provider", province });
      return res.status(200).json({ ...welcome, payoutSetup });
    }
    if (type === "payout_setup" || type === "provider_invite") {
      const [me] = await db(`profiles?id=eq.${user.id}&select=role`);
      if (me?.role !== "platform_admin")
        return res.status(403).json({ error: "platform_admin_only" });
      const email = String(target_email || "").trim().toLowerCase();
      if (!email) return res.status(400).json({ error: "target_email_required" });
      if (type === "provider_invite")
        return res.status(200).json(await sendEmail({ to: email,
          ...providerInviteEmail({ name, city, province }) }));
      const [target] = await db(
        `profiles?email=eq.${encodeURIComponent(email)}&select=id,display_name`);
      if (!target) return res.status(404).json({ error: "no_account_yet" });
      return res.status(200).json(await emailPayoutSetup({
        userId: target.id, email, name: target.display_name,
        role: role === "province_admin" ? "province_admin" : "provider",
        province }));
    }
    return res.status(400).json({ error: "unknown_type" });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "send_failed" });
  }
}
