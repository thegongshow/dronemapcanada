// POST /api/accept-invite — single-use invite token acceptance.
//
// The token link proves mailbox control (it was emailed to the
// invited address), so an invited person creates a pre-verified
// account here instead of receiving a second confirmation email.
// Public self-signup still uses Supabase email confirmation, and
// the confirmed-email claim in /api/claim-invite remains the safety
// net when the token link is lost.
//
// Actions:
//  { action:"peek", token }            -> invite details for prefill
//  { token, password, name? }          -> create pre-verified user,
//                                         apply role, client signs in
//  { action:"claim", token } + JWT     -> Google / already signed in:
//                                         email must match the invite
// Tokens are stored only as SHA-256 hashes, expire in 30 days, and
// are single-use (hash cleared on claim). Email-bound throughout.
import { configured, notConfigured, db, env, requireUser } from "./_lib.js";
import { inviteByToken, inviteExpired, applyInviteToAccount,
  markInviteClaimed } from "./_invites.js";
import { emailPayoutSetup } from "./_connect.js";

const invalid = (res, status, error, message, message_fr) =>
  res.status(status).json({ error, message,
    ...(message_fr ? { message_fr } : {}) });

async function loadInvite(res, token) {
  const row = await inviteByToken(token);
  if (!row || row.claimed_at)
    return { error: invalid(res, 410, "invite_used",
      "This invite link has already been used or is no longer valid. Sign in with the invited email address, or ask for a new invite.",
      "Ce lien d'invitation a déjà été utilisé ou n'est plus valide. Connectez-vous avec l'adresse courriel invitée, ou demandez une nouvelle invitation.") };
  if (inviteExpired(row))
    return { error: invalid(res, 410, "invite_expired",
      "This invite link has expired. Ask Drone Map Canada to resend your invite.",
      "Ce lien d'invitation a expiré. Demandez à Drone Map Canada de renvoyer votre invitation.") };
  return { row };
}

const nextFor = (role, province) =>
  role === "platform_admin" ? "platform"
  : role === "province_admin" ? "admin"
  : role === "provider" ? "onboarding"
  : role === "pilot" ? "hire-a-pilot/profile" : "bookings";

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const { action, token, password, name, lang } = req.body || {};
  try {
    const { row, error } = await loadInvite(res, token);
    if (error) return error;

    if (action === "peek") {
      return res.status(200).json({ ok: true, email: row.email,
        role: row.role, province: row.province || null,
        name: row.display_name || "", company_name: row.company_name || "",
        expires_at: row.expires_at || null });
    }

    // Already signed in (e.g. Continue with Google): the account
    // email must be the invited email; then apply like claim-invite.
    if (action === "claim") {
      const user = await requireUser(req);
      if (!user?.email)
        return invalid(res, 401, "sign_in_required",
          "Sign in first, then open your invite link again.",
          "Connectez-vous d'abord, puis rouvrez votre lien d'invitation.");
      if (String(user.email).toLowerCase() !== row.email.toLowerCase())
        return invalid(res, 403, "invite_email_mismatch",
          "This invite was issued for a different email address. Sign in with the invited email so it can be applied.",
          "Cette invitation a été émise pour une autre adresse courriel. Connectez-vous avec le courriel invité pour qu'elle s'applique.");
      if (!user.email_confirmed_at && !user.confirmed_at)
        return invalid(res, 403, "email_unconfirmed",
          "Confirm your email address first, then open your invite link again.",
          "Confirmez d'abord votre adresse courriel, puis rouvrez votre lien d'invitation.");
      const [profile] = await db(
        `profiles?id=eq.${user.id}&select=role,display_name,province_admin_code`);
      const applied = await applyInviteToAccount(row, user, profile);
      return res.status(200).json({ ok: true, ...applied,
        next: nextFor(row.role, applied.province) });
    }

    // Create the pre-verified account. Existing account: never
    // reset their password from a link — send them to sign in,
    // where the confirmed-email claim applies the role.
    const [existing] = await db(
      `profiles?email=eq.${encodeURIComponent(row.email)}&select=id,role`)
      .catch(() => []);
    if (existing)
      return res.status(409).json({ error: "existing_account",
        existing_account: true, email: row.email,
        message: "You already have an account with this email — sign in and your invite will be applied automatically.",
        message_fr: "Vous avez déjà un compte avec ce courriel — connectez-vous et votre invitation s'appliquera automatiquement." });
    if (!password || String(password).length < 6)
      return invalid(res, 400, "password_too_short",
        "Choose a password of at least 6 characters.",
        "Choisissez un mot de passe d'au moins 6 caractères.");
    const displayName = String(name || row.display_name || "")
      .trim().slice(0, 120);
    const r = await fetch(`${env("SUPABASE_URL")}/auth/v1/admin/users`, {
      method: "POST",
      headers: {
        apikey: env("SUPABASE_SERVICE_ROLE_KEY"),
        Authorization: `Bearer ${env("SUPABASE_SERVICE_ROLE_KEY")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email: row.email, password: String(password),
        email_confirm: true,
        user_metadata: { display_name: displayName,
          language: lang === "fr" ? "fr" : "en" } }),
    });
    const created = await r.json().catch(() => ({}));
    if (!r.ok || !created.id) {
      if (/already|exists|registered/i.test(
          created.msg || created.message || ""))
        return res.status(409).json({ error: "existing_account",
          existing_account: true, email: row.email,
          message: "You already have an account with this email — sign in and your invite will be applied automatically.",
        message_fr: "Vous avez déjà un compte avec ce courriel — connectez-vous et votre invitation s'appliquera automatiquement." });
      console.error("accept-invite create failed", r.status,
        JSON.stringify(created).slice(0, 300));
      return invalid(res, 500, "accept_failed",
        "We couldn't create your account from this invite. Please try again, or reply to the invite email for help.",
        "Nous n'avons pas pu créer votre compte à partir de cette invitation. Réessayez, ou répondez au courriel d'invitation pour obtenir de l'aide.");
    }
    const user = { id: created.id, email: row.email };
    // Profile row is created by the DB trigger as candidate; wait
    // briefly for it, then apply the invited role on the same record.
    let profile = null;
    for (let i = 0; i < 8 && !profile; i++) {
      [profile] = await db(
        `profiles?id=eq.${user.id}&select=role,display_name,province_admin_code`)
        .catch(() => []);
      if (!profile) await new Promise((s) => setTimeout(s, 400));
    }
    if (profile && displayName && !profile.display_name)
      await db(`profiles?id=eq.${user.id}`, { method: "PATCH",
        body: { display_name: displayName } }).catch(() => {});
    let applied;
    if (row.role === "province_admin" && row.province) {
      // Desk reservation: provinces row names this email; claim it
      // now (same rules as claim-invite) so they land on their desk.
      const [reserved] = await db(
        `provinces?code=eq.${row.province}&select=admin_email,admin_user_id`)
        .catch(() => []);
      if (reserved &&
          String(reserved.admin_email || "").toLowerCase() ===
            row.email.toLowerCase()) {
        const [own] = await db(
          `provider_profiles?user_id=eq.${user.id}&select=id`).catch(() => []);
        await db(`profiles?id=eq.${user.id}`, { method: "PATCH", body: own
          ? { province_admin_code: row.province }
          : { role: "province_admin", province_admin_code: row.province } });
        await db(`provinces?code=eq.${row.province}`, { method: "PATCH",
          body: { admin_user_id: user.id,
            admin_name: displayName || null, admin_email: row.email } });
        await markInviteClaimed(row, user.id);
        applied = { applied: true, role: own ? "provider" : "province_admin",
          invite_role: row.role, province: row.province };
        await emailPayoutSetup({ userId: user.id, email: row.email,
          name: displayName, role: "province_admin",
          province: row.province }).catch(() => {});
      } else {
        applied = await applyInviteToAccount(row, user, profile);
      }
    } else {
      applied = await applyInviteToAccount(row, user, profile);
    }
    return res.status(200).json({ ok: true, email: row.email,
      role: applied.role, invite_role: row.role,
      province: row.province || null,
      next: nextFor(row.role, row.province) });
  } catch (e) {
    console.error(e);
    return invalid(res, 500, "accept_failed",
      "We couldn't accept this invite right now. Please try again shortly.",
      "Nous n'avons pas pu accepter cette invitation pour le moment. Réessayez sous peu.");
  }
}
