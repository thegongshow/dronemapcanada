// POST /api/invite  Auth: Supabase JWT, platform admin only.
// { email, name?, role: "candidate"|"provider"|"province_admin", province? }
// Invites anyone to join Drone Map Canada by email with a sign-up link
// (email prefilled, intended role carried in the link):
//  - candidate: just the invite email; default role on sign-up.
//  - provider: invite email; lands in reviewer onboarding after sign-up
//    (an admin-created invited profile, if one exists, is claimed instead).
//  - province_admin: reserves the province for that email
//    (provinces.admin_email) so /api/claim-invite promotes them on first
//    sign-in; if they already have an account, assigned immediately.
// Returns { sent, skipped?, invite_url, existing_account, assigned? } —
// invite_url is always returned so the admin can copy/share it manually
// while transactional email (Resend) is not yet configured.
import { configured, notConfigured, db, requireUser, siteUrl } from "./_lib.js";
import { sendEmail, inviteEmail } from "./_email.js";
import { emailPayoutSetup } from "./_connect.js";

const PROVINCES = ["BC","AB","SK","MB","ON","QC","NB","NS","PE","NL","YT","NT","NU"];
const ROLES = ["candidate", "provider", "province_admin"];

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  if (!user?.email) return res.status(401).json({ error: "sign_in_required" });

  const email = String(req.body?.email || "").trim().toLowerCase();
  const name = String(req.body?.name || "").trim().slice(0, 120);
  const role = ROLES.includes(req.body?.role) ? req.body.role : "candidate";
  const province = PROVINCES.includes(req.body?.province) ? req.body.province : null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    return res.status(400).json({ error: "valid_email_required" });
  if (role === "province_admin" && !province)
    return res.status(400).json({ error: "province_required" });

  try {
    const [me] = await db(`profiles?id=eq.${user.id}&select=role`);
    if (me?.role !== "platform_admin")
      return res.status(403).json({ error: "platform_admin_only" });

    const [existing] = await db(
      `profiles?email=eq.${encodeURIComponent(email)}&select=id,role,display_name`);
    let assigned = false;

    if (role === "province_admin") {
      if (existing) {
        // Already signed up: assign right away (never demote platform admin).
        const patch = existing.role === "platform_admin"
          ? { province_admin_code: province }
          : { role: "province_admin", province_admin_code: province };
        await db(`profiles?id=eq.${existing.id}`, { method: "PATCH", body: patch });
        await db(`provinces?code=eq.${province}`, { method: "PATCH", body: {
          admin_user_id: existing.id,
          admin_name: existing.display_name || name || null,
          admin_email: email } });
        assigned = true;
        await emailPayoutSetup({ userId: existing.id, email,
          name: existing.display_name || name, role: "province_admin", province });
      } else {
        // Reserve the province; claim-invite promotes them on first sign-in.
        await db(`provinces?code=eq.${province}`, { method: "PATCH", body: {
          admin_user_id: null, admin_name: name || null, admin_email: email } });
      }
    }

    const invite_url = `${siteUrl()}/#/register?invite=${role}` +
      (role === "province_admin" && province ? `&province=${province}` : "") +
      `&email=${encodeURIComponent(email)}` +
      (name ? `&name=${encodeURIComponent(name)}` : "");
    const mail = await sendEmail({ to: email,
      ...inviteEmail({ name, role, province, url: invite_url,
        existing: Boolean(existing) }) });
    return res.status(200).json({ ...mail, invite_url, role, province,
      existing_account: Boolean(existing), assigned });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "invite_failed", detail: String(e.message || e) });
  }
}
