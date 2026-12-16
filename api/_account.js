// Delete-account action, routed via POST /api/claim-provider
// {action:"delete_account", confirm_email} — folded into an existing
// endpoint because Vercel Hobby caps functions at 12.
//
// Safety rules (plain-language errors returned to the UI):
// - Platform admins and provincial admins must hand over their role
//   first, so the platform/province is never left without an admin.
// - Accounts with upcoming/disputed bookings or pending payouts must
//   resolve those first, so money in escrow is never orphaned.
// Completed booking/payment records are preserved for the other party
// and for accounting, but detached from the deleted account and the
// candidate's name/email are anonymized. A reviewer profile is removed
// from public listings (services deactivated, profile anonymized or
// deleted when nothing references it). Finally the Supabase auth user
// is deleted, which cascades the profile + payout-account rows.
import { db, env } from "./_lib.js";

const ACTIVE_BOOKING = ["pending_payment", "scheduled", "disputed"];
const ACTIVE_PAYOUT = ["pending", "held", "failed"];

function blocked(res, message) {
  return res.status(409).json({ error: "delete_blocked", message });
}

export async function deleteAccount(req, res, user) {
  const confirmEmail = String(req.body?.confirm_email || "")
    .trim().toLowerCase();
  if (!user?.email || confirmEmail !== user.email.toLowerCase())
    return res.status(400).json({ error: "confirm_email_mismatch",
      message: "Type your account email exactly to confirm deletion." });

  // Fail closed: a lookup error must never read as "nothing blocks
  // deletion".
  let profile, provinceRows, bookings, payouts, providerRow;
  try {
    [profile] = await db(
      `profiles?id=eq.${user.id}&select=role,province_admin_code`);
  if (profile?.role === "platform_admin")
    return blocked(res,
      "Platform admin accounts can't be deleted here. Transfer admin panel access to another account first.");
    provinceRows = await db(
      `provinces?or=(admin_user_id.eq.${user.id},admin_email.eq.${encodeURIComponent(user.email.toLowerCase())})&select=code`);
  if (profile?.role === "province_admin" || profile?.province_admin_code ||
      (provinceRows || []).length)
    return blocked(res,
      "Provincial admin accounts can't be deleted while assigned to a province. Ask the platform admin to remove or reassign your province first.");

    bookings = await db(
      `bookings?or=(candidate_id.eq.${user.id},provider_user_id.eq.${user.id})` +
      `&select=id,status,candidate_id,provider_user_id`);
    [providerRow] = await db(
      `provider_profiles?user_id=eq.${user.id}&select=id`);
    payouts = await db(
      `payouts?or=(provider_user_id.eq.${user.id},admin_user_id.eq.${user.id}` +
      (providerRow ? `,provider_id.eq.${providerRow.id}` : "") +
      `)&select=id,status,provider_user_id,admin_user_id,provider_id`);
  } catch (e) {
    console.error("delete-account safety check failed", e.message);
    return blocked(res,
      "We couldn't verify your account is safe to delete right now. Please try again shortly.");
  }
  if ((bookings || []).some((b) => ACTIVE_BOOKING.includes(b.status)))
    return blocked(res,
      "You have an upcoming or disputed booking. Complete, cancel, or resolve it before deleting your account.");

  if ((payouts || []).some((p) => ACTIVE_PAYOUT.includes(p.status)))
    return blocked(res,
      "You have a pending payout. Wait for it to be released before deleting your account.");

  // Detach + anonymize candidate records. If candidate_id is still
  // NOT NULL in the live DB, stop rather than letting the auth delete
  // cascade-delete booking history — the guest/delete migration fixes it.
  try {
    await db(`bookings?candidate_id=eq.${user.id}`, {
      method: "PATCH",
      body: { candidate_id: null, candidate_name: "Deleted candidate",
              candidate_email: null, candidate_phone: null, notes: null },
    }).catch(async () => {
      // candidate_phone column may not exist pre-migration; retry
      // without it so deletion still proceeds.
      await db(`bookings?candidate_id=eq.${user.id}`, {
        method: "PATCH",
        body: { candidate_id: null, candidate_name: "Deleted candidate",
                candidate_email: null },
      });
    });
    await db(`reviews?candidate_id=eq.${user.id}`, {
      method: "PATCH",
      body: { candidate_id: null, candidate_name: "Deleted candidate" },
    }).catch(() => {});
    await db(`service_records?candidate_id=eq.${user.id}`, {
      method: "PATCH",
      body: { candidate_id: null, candidate_name: "Deleted candidate",
              candidate_email: null },
    }).catch(() => {});
  } catch (e) {
    console.error("delete-account detach failed", e.message);
    return blocked(res,
      "Account deletion isn't available yet — please contact Drone Map Canada support and we'll delete it for you.");
  }

  // Reviewer profile: deactivate services, unlink Stripe association,
  // then delete the profile if unreferenced, else anonymize it.
  const [provider] = await db(
    `provider_profiles?user_id=eq.${user.id}&select=id`).catch(() => []);
  if (provider) {
    await db(`services?provider_id=eq.${provider.id}`, {
      method: "PATCH", body: { is_active: false, provider_user_id: null },
    }).catch(() => {});
    let deleted = false;
    try {
      await db(`provider_profiles?id=eq.${provider.id}`, { method: "DELETE" });
      deleted = true;
    } catch { /* bookings reference it — anonymize instead */ }
    if (!deleted) {
      await db(`provider_profiles?id=eq.${provider.id}`, {
        method: "PATCH",
        body: { user_id: null, invited_email: null,
                display_name: "Deleted reviewer", bio: null,
                avatar_url: null, tax_number: null, charge_taxes: false,
                verified: false, suspended: true },
      }).catch(() => {});
    }
  }
  await db(`provider_payout_accounts?user_id=eq.${user.id}`,
    { method: "DELETE" }).catch(() => {});
  await db(`role_invites?email=eq.${encodeURIComponent(user.email.toLowerCase())}`,
    { method: "DELETE" }).catch(() => {});

  // Delete the auth user (cascades profiles + payout account).
  const r = await fetch(
    `${env("SUPABASE_URL")}/auth/v1/admin/users/${user.id}`, {
      method: "DELETE",
      headers: {
        apikey: env("SUPABASE_SERVICE_ROLE_KEY"),
        Authorization: `Bearer ${env("SUPABASE_SERVICE_ROLE_KEY")}`,
      },
    });
  if (!r.ok) {
    const text = await r.text().catch(() => "");
    console.error("auth delete failed", r.status, text.slice(0, 300));
    return res.status(500).json({ error: "delete_failed",
      message: "We couldn't delete your account. Please contact Drone Map Canada support." });
  }
  return res.status(200).json({ deleted: true });
}
