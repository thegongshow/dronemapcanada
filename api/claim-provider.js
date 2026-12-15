// POST /api/claim-provider
// Auth: Supabase JWT. Links a provider profile to the signed-in user:
//  1. Already linked -> backfill services/bookings provider_user_id
//     (idempotent, no emails) so Studio/payouts always resolve.
//  2. Invited profile matching the user's email (admin-created,
//     user_id still null) -> claim it, promote candidate -> provider
//     (never downgrades an admin role), welcome + bank-link emails.
//  3. Platform admin with a seeded, unclaimed profile of their own
//     (Robin Bloch / Kelowna, or an exact display-name match) -> link
//     it so the admin's Provider Studio works; role stays
//     platform_admin. Only unclaimed profiles are ever taken, and a
//     name match must be unambiguous.
import { configured, notConfigured, db, requireUser } from "./_lib.js";
import { sendEmail, welcomeProviderEmail } from "./_email.js";
import { emailPayoutSetup } from "./_connect.js";
import { myBookings, adminClearBookings } from "./_bookings.js";
import { deleteAccount } from "./_account.js";

// Seeded owner profile: claimable by the platform admin account(s).
const OWNER_EMAILS = ["therealrobinbloch@gmail.com", "admin@dronemapcanada.ca"];
const OWNER_PROVIDER_NAME = "Robin Bloch";

async function backfill(providerId, userId) {
  // Best-effort: a missing column must never block the claim itself.
  for (const table of ["services", "bookings"]) {
    try {
      await db(`${table}?provider_id=eq.${providerId}&provider_user_id=is.null`, {
        method: "PATCH",
        body: { provider_user_id: userId },
      });
    } catch (e) { console.warn(`${table} backfill skipped:`, e.message); }
  }
}

async function linkProfile(provider, user) {
  await db(`provider_profiles?id=eq.${provider.id}`, {
    method: "PATCH",
    body: { user_id: user.id, invited_email: null },
  });
  await backfill(provider.id, user.id);
}

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  const user = await requireUser(req);
  if (!user?.email) return res.status(401).json({ error: "sign_in_required" });
  if (req.body?.action === "my_bookings") return myBookings(req, res);
  if (req.body?.action === "admin_clear_bookings") return adminClearBookings(req, res);
  if (req.body?.action === "delete_account") {
    try { return await deleteAccount(req, res, user); }
    catch (e) {
      console.error(e);
      return res.status(500).json({ error: "delete_failed",
        message: "We couldn't delete your account. Please contact Drone Map Canada support." });
    }
  }

  try {
    const email = user.email.toLowerCase();
    const [profile] = await db(
      `profiles?id=eq.${user.id}&select=role,display_name,email`);

    // 1. Already linked: just make sure dependent rows point at the user.
    const [linked] = await db(
      `provider_profiles?user_id=eq.${user.id}&select=*`);
    if (linked) {
      await backfill(linked.id, user.id);
      return res.status(200).json({
        claimed: true, already_linked: true, backfilled: true,
        provider_id: linked.id });
    }

    // 2. Admin-invited profile for this email.
    let [target] = await db(
      `provider_profiles?invited_email=eq.${encodeURIComponent(email)}` +
        `&user_id=is.null&select=*`);
    let via = target ? "invite" : null;

    // 3. Platform admin's own seeded/unclaimed profile.
    if (!target && profile?.role === "platform_admin") {
      const unclaimed = await db(
        `provider_profiles?user_id=is.null&select=*`);
      const norm = (x) => String(x || "").trim().toLowerCase();
      if (OWNER_EMAILS.includes(email)) {
        target = (unclaimed || []).find(
          (p) => norm(p.display_name) === norm(OWNER_PROVIDER_NAME));
        if (target) via = "owner";
      }
      if (!target) {
        const myName = norm(profile.display_name ||
          user.user_metadata?.display_name);
        const matches = myName
          ? (unclaimed || []).filter((p) => norm(p.display_name) === myName)
          : [];
        if (matches.length === 1) { target = matches[0]; via = "admin_name_match"; }
      }
    }

    if (!target) return res.status(200).json({ claimed: false });

    await linkProfile(target, user);
    if (profile && profile.role === "candidate") {
      await db(`profiles?id=eq.${user.id}`, {
        method: "PATCH",
        body: { role: "provider" },
      });
    }
    if (via === "invite") {
      await sendEmail({ to: user.email, ...welcomeProviderEmail({
        name: target.display_name, city: target.city,
        province: target.province }) });
    }
    // Bank-link setup email so the provider can actually get paid.
    await emailPayoutSetup({ userId: user.id, email: user.email,
      name: target.display_name, role: "provider",
      province: target.province });
    return res.status(200).json({
      claimed: true, provider_id: target.id, via });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "claim_failed" });
  }
}
