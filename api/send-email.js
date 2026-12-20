// POST /api/send-email  Auth: Supabase JWT.
//  { type:"welcome_provider", name?, city?, province? }
//      Self: ONE merged welcome + payout-steps email (checklist).
//  { type:"payout_setup", target_email, role, province? }  platform admin:
//      email the Stripe bank-link setup to a provider / provincial admin.
//  { type:"provider_invite", target_email, name?, company_name?, city?, province? }
//      platform admin: invite a manually-added provider to claim + set up.
//  { type:"onboarding_reminder", target_email }  platform/provincial
//      admin (own province): hello@ reminder listing what that
//      incomplete provider still needs, derived server-side.
// Graceful no-op ({sent:false, skipped}) until RESEND_API_KEY is set.
import { configured, notConfigured, db, requireUser } from "./_lib.js";
import { sendEmail, welcomeProviderEmail, providerInviteEmail,
  onboardingReminderEmail } from "./_email.js";
import { onboardingScope, listProviderOnboarding } from "./_onboarding.js";
import { logAudit } from "./_audit.js";
import { emailPayoutSetup } from "./_connect.js";
import { recordInvite, legacyInviteUrl, rotateInviteToken } from "./_invites.js";

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  if (!user?.email) return res.status(401).json({ error: "sign_in_required" });
  let { type, name, company_name, companyName, city, province, target_email, role } = req.body || {};
  try {
    if (type === "welcome_provider") {
      const [ownProvider] = await db(
        `provider_profiles?user_id=eq.${user.id}&select=id`).catch(() => []);
      if (!ownProvider)
        return res.status(403).json({ error: "provider_only" });
      const welcome = await sendEmail({ to: user.email,
        ...welcomeProviderEmail({ name, city, province }) });
      return res.status(200).json({ ...welcome });
    }

    if (type === "onboarding_reminder") {
      const scope = await onboardingScope(user);
      if (!scope) return res.status(403).json({ error: "admin_only" });
      const email = String(target_email || "").trim().toLowerCase();
      if (!email) return res.status(400).json({ error: "target_email_required" });
      const { incomplete } = await listProviderOnboarding(scope);
      const row = incomplete.find((r) =>
        String(r.email || "").toLowerCase() === email);
      if (!row) return res.status(404).json({
        error: "not_incomplete_or_out_of_scope",
        message: "That provider is already complete, or is outside your province." });
      const result = await sendEmail({ to: row.email,
        ...onboardingReminderEmail({ name: row.name,
          missing: row.missing, path: row.next_path }) });
      await logAudit({ user, province: row.province,
        action: "onboarding_reminder_email", target: row.email,
        details: `Still needed: ${(row.missing || []).join(", ")}; sent=${Boolean(result.sent)}` });
      return res.status(200).json({ ...result, missing: row.missing });
    }
    if (type === "payout_setup" || type === "provider_invite") {
      const [me] = await db(`profiles?id=eq.${user.id}&select=role`);
      if (me?.role !== "platform_admin")
        return res.status(403).json({ error: "platform_admin_only" });
      const email = String(target_email || "").trim().toLowerCase();
      if (!email) return res.status(400).json({ error: "target_email_required" });
      if (type === "provider_invite") {
        let inviteName = String(name || "").trim();
        let inviteCompanyName = String(company_name || companyName || "").trim();
        if (!inviteName || !inviteCompanyName) {
          const [profile] = await db(
            `provider_profiles?invited_email=eq.${encodeURIComponent(email)}&select=display_name,legal_name,city,province`)
            .catch(() => []);
          inviteName ||= profile?.display_name || "";
          inviteCompanyName ||= profile?.legal_name || "";
          city ||= profile?.city; province ||= profile?.province;
        }
        if (!inviteName && !inviteCompanyName)
          return res.status(400).json({ error: "recipient_name_required",
            message: "Enter the recipient's first name and/or company name so the invitation can greet them personally." });
        // Same server-side invite record + token link as /api/invite
        // (legacy link fallback before the migration runs).
        const [invitedProfile] = await db(
          `provider_profiles?invited_email=eq.${encodeURIComponent(email)}&user_id=is.null&select=id`)
          .catch(() => []);
        const record = await recordInvite({ email, role: "provider",
          province: province || null, name: inviteName,
          companyName: inviteCompanyName,
          providerId: invitedProfile?.id || null, invitedBy: user.id });
        // Already invited: resend the existing invite with a fresh
        // link instead of creating a duplicate record.
        const resentExisting = Boolean(record.duplicate && record.existing);
        const url = resentExisting
          ? (await rotateInviteToken(record.existing)).invite_url
          : record.invite_url || legacyInviteUrl({
          role: "provider", province, email, name: inviteName });
        const mail = await sendEmail({ to: email,
          ...providerInviteEmail({ name: inviteName,
            companyName: inviteCompanyName, city, province, url }) });
        await logAudit({ user, province, action: "invite_provider",
          target: email, details: inviteName || inviteCompanyName });
        return res.status(200).json({ ...mail, invite_url: url,
          resent_existing: resentExisting,
          migration_pending: record.migration_pending });
      }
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
