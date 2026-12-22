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

// Private reviewer data must not survive deletion/anonymization:
// exact location pins/notes and certificate number/path are removed
// even when the provider row itself is kept (anonymized) for
// booking history. Best-effort per table (pre-migration safe).
async function cleanupProviderPrivate(providerId) {
  if (!providerId) return;
  await db(`provider_locations?provider_id=eq.${providerId}`,
    { method: "DELETE" }).catch(() => {});
  await db(`provider_profiles?id=eq.${providerId}`, { method: "PATCH",
    body: { pilot_certificate_number: null, pilot_certificate_path: null,
      pilot_certificate_name: null, pilot_certificate_uploaded_at: null } })
    .catch(() => {});
}
// A Hire a Pilot listing must not stay live for a deleted/anonymized
// account (auth-user deletion cascades it; anonymize does not).
async function suspendPilotProfile(userId) {
  await db(`pilot_profiles?user_id=eq.${userId}`, { method: "PATCH",
    body: { suspended: true, accept_inquiries: false,
      display_name: "Deleted pilot", business_name: null, bio: null,
      photo_url: null, lat: null, lng: null, service_areas: [] } })
    .catch(async () => {
      await db(`pilot_profiles?user_id=eq.${userId}`, { method: "PATCH",
        body: { suspended: true, accept_inquiries: false } }).catch(() => {});
    });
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
    // NOTE: live payouts is the legacy shape — it has provider_id and
    // provider_user_id, but NO admin_user_id column. Querying
    // admin_user_id made the safety check throw for every account, so
    // self-delete always failed closed. Match payouts by provider
    // user/profile plus this account's booking ids instead.
    const payoutOrs = [`provider_user_id.eq.${user.id}`];
    if (providerRow?.id) payoutOrs.push(`provider_id.eq.${providerRow.id}`);
    payouts = await db(
      `payouts?or=(${payoutOrs.join(",")})&select=id,status,booking_id`);
    const bookingIds = (bookings || []).map((b) => b.id).filter(Boolean);
    if (bookingIds.length) {
      const byBooking = await db(
        `payouts?booking_id=in.(${bookingIds.join(",")})&select=id,status,booking_id`);
      const seen = new Set((payouts || []).map((x) => x.id));
      payouts = [...(payouts || []),
        ...(byBooking || []).filter((x) => !seen.has(x.id))];
    }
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
    await cleanupProviderPrivate(provider.id);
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

// ---- Admin account removal (platform admin; province desk own province) ----
// Robin asked to remove test/duplicate accounts from the back end
// instead of deleting users by hand in Supabase. Safeguards:
// caller must be an allowlisted platform admin; target can never be
// self, an allowlisted admin, or a province-desk holder (reassign
// the desk first); confirm_email must match the target exactly.
// No money history -> full removal incl. Supabase Auth user, so the
// email can re-register. Completed/paid bookings or payouts ->
// hard delete blocked; mode:"anonymize" disables + anonymizes
// while preserving booking/payout records for accounting.
import { isPlatformAdminEmail } from "./_lib.js";
import { logAudit } from "./_audit.js";
import { onboardingScope } from "./_onboarding.js";

const MONEY_BOOKING = ["pending_payment", "scheduled", "paid",
  "completed", "disputed"];

async function callerIsPlatformAdmin(user) {
  if (!user?.id || !isPlatformAdminEmail(user.email)) return false;
  const [me] = await db(
    `profiles?id=eq.${user.id}&select=role`).catch(() => []);
  return me?.role === "platform_admin";
}

export async function adminRemoveInvite(req, res, user) {
  const isPlatform = await callerIsPlatformAdmin(user);
  const scope = isPlatform ? { all: true, province: null }
    : await onboardingScope(user).catch(() => null);
  if (!scope)
    return res.status(403).json({ error: "admin_only",
      message: "Only the platform admin or a province desk can remove invites." });
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!email) return res.status(400).json({ error: "email_required" });
  if (isPlatformAdminEmail(email))
    return blocked(res, "Admin accounts can't be removed here.");
  // Pending, claimed/accepted, and historical audit-only residue:
  // after an invited account is deleted its invite row is gone but
  // the audit sighting resurrects it as Sent/Accepted with no way
  // to clear it. Removal deletes any rows and writes a tombstone
  // carrying every role seen, so lists/counts stay clean. A live
  // account is never touched by invite removal.
  const [rows, sightings, manual, account] = await Promise.all([
    db(`role_invites?email=eq.${encodeURIComponent(email)}` +
      "&select=id,role,province,claimed_at").catch(() => null),
    db("admin_audit_log?or=(action.like.invite_*," +
      "action.in.(referral_invite_provider,admin_add_provider))" +
      `&target=eq.${encodeURIComponent(email)}` +
      "&select=province,action,details&order=created_at.desc&limit=20")
      .catch(() => []),
    db(`provider_profiles?invited_email=eq.${encodeURIComponent(email)}` +
      "&user_id=is.null&select=province").catch(() => []),
    db(`profiles?email=eq.${encodeURIComponent(email)}&select=id`)
      .catch(() => []),
  ]);
  if (!rows) return blocked(res,
    "Invite tracking isn't available right now — try again shortly.");
  if (!rows.length && !(sightings || []).length && !(manual || []).length)
    return res.status(404).json({ error: "invite_not_found",
      message: "No invite for that email." });
  const provinces = [...rows, ...(sightings || []), ...(manual || [])]
    .map((x) => x.province).filter(Boolean);
  if (!scope.all && provinces.length &&
      !provinces.includes(scope.province))
    return res.status(403).json({ error: "own_province_only",
      message: `Province desks can only remove invites in their own province (${scope.province}).` });
  if (!scope.all && !provinces.length)
    return res.status(403).json({ error: "own_province_only",
      message: `Province desks can only remove invites in their own province (${scope.province}).` });
  const roles = [...new Set([
    ...rows.map((r) => r.role),
    ...(sightings || []).map((a) =>
      /^invite_(candidate|pilot|provider|province_admin|platform_admin)$/
        .test(a.action) ? a.action.replace("invite_", "")
      : a.action === "invite_resend" || a.action === "invite_link_copied"
        ? String(a.details || "").trim() : "provider"),
    ...((manual || []).length ? ["provider"] : []),
  ].filter((r) => ["candidate","pilot","provider","province_admin",
    "platform_admin"].includes(r)))];
  if (rows.length)
    await db(`role_invites?email=eq.${encodeURIComponent(email)}`,
      { method: "DELETE" });
  await logAudit({ user, province: scope.province || provinces[0] || null,
    action: "admin_remove_invite", target: email,
    details: roles.join(",") || "candidate" });
  return res.status(200).json({ ok: true,
    removed_invites: rows.length,
    historical: rows.length === 0,
    account_exists: Boolean(account?.length) });
}

export async function adminRemoveAccount(req, res, user) {
  const isPlatform = await callerIsPlatformAdmin(user);
  const scope = isPlatform ? { all: true, province: null }
    : await onboardingScope(user).catch(() => null);
  if (!scope)
    return res.status(403).json({ error: "admin_only",
      message: "Only the platform admin or a province desk can remove accounts." });
  const targetId = /^[0-9a-f-]{36}$/i.test(req.body?.user_id || "")
    ? req.body.user_id : null;
  const confirmEmail = String(req.body?.confirm_email || "")
    .trim().toLowerCase();
  const mode = req.body?.mode === "anonymize" ? "anonymize" : "remove";
  if (!targetId) return res.status(400).json({ error: "user_id_required" });
  if (targetId === user.id)
    return blocked(res, "You can't remove your own account here.");

  let target, provinceRows, bookings, payouts, providerRow;
  try {
    [target] = await db(
      `profiles?id=eq.${targetId}&select=id,email,display_name,role,province_admin_code`);
    if (!target) return res.status(404).json({ error: "account_not_found",
      message: "That account no longer exists." });
    if (confirmEmail !== String(target.email || "").toLowerCase())
      return res.status(400).json({ error: "confirm_email_mismatch",
        message: "Type the account's email exactly to confirm removal." });
    if (isPlatformAdminEmail(target.email) ||
        target.role === "platform_admin")
      return blocked(res,
        "Admin panel accounts can't be removed here.");
    provinceRows = await db(
      `provinces?or=(admin_user_id.eq.${targetId},admin_email.eq.${encodeURIComponent(String(target.email).toLowerCase())})&select=code`);
    if (target.role === "province_admin" || (provinceRows || []).length)
      return blocked(res,
        "This account holds a province desk. Reassign the desk in Account types first, then remove the account.");
    bookings = await db(
      `bookings?or=(candidate_id.eq.${targetId},provider_user_id.eq.${targetId})` +
      `&select=id,status,candidate_id,provider_user_id`);
    [providerRow] = await db(
      `provider_profiles?user_id=eq.${targetId}&select=id,display_name,province`);
    if (!scope.all) {
      // Province desk: own-province candidate/provider accounts only,
      // never admin/desk holders (checked above/below as well).
      if (!["candidate", "provider", "pilot"].includes(target.role))
        return res.status(403).json({ error: "desk_scope",
          message: "Province desks can only remove customer/pilot and reviewer/provider accounts. Ask the platform admin for admin accounts." });
      const [pending] = await db(
        `role_invites?email=eq.${encodeURIComponent(String(target.email).toLowerCase())}&claimed_at=is.null&select=province`)
        .catch(() => []);
      const [intent] = await db(
        `provider_onboarding?user_id=eq.${targetId}&select=province`)
        .catch(() => []);
      const targetProvince = providerRow?.province || pending?.province ||
        intent?.province || target.province_admin_code;
      if (targetProvince !== scope.province)
        return res.status(403).json({ error: "own_province_only",
          message: `That account is not in your province (${scope.province}), so your desk can't remove it. Ask the platform admin.` });
    }
    // Live payouts has no admin_user_id column (see deleteAccount).
    const payoutOrs = [`provider_user_id.eq.${targetId}`];
    if (providerRow?.id) payoutOrs.push(`provider_id.eq.${providerRow.id}`);
    payouts = await db(
      `payouts?or=(${payoutOrs.join(",")})&select=id,status,booking_id`);
    const bookingIds = (bookings || []).map((b) => b.id).filter(Boolean);
    if (bookingIds.length) {
      const byBooking = await db(
        `payouts?booking_id=in.(${bookingIds.join(",")})&select=id,status,booking_id`);
      const seen = new Set((payouts || []).map((x) => x.id));
      payouts = [...(payouts || []),
        ...(byBooking || []).filter((x) => !seen.has(x.id))];
    }
  } catch (e) {
    console.error("admin-remove safety check failed", e.message);
    return blocked(res,
      "We couldn't verify this account is safe to remove right now. Please try again shortly.");
  }
  const moneyBookings = (bookings || [])
    .filter((b) => MONEY_BOOKING.includes(b.status));
  const hasMoney = moneyBookings.length > 0 || (payouts || []).length > 0;
  if (hasMoney && mode !== "anonymize")
    return res.status(409).json({ error: "money_history",
      can_anonymize: true,
      bookings_count: (bookings || []).length,
      money_bookings_count: moneyBookings.length,
      payouts_count: (payouts || []).length,
      message: `This account has ${moneyBookings.length} paid/completed booking(s) and ${(payouts || []).length} payout record(s), so it can't be fully deleted — booking and payout records must be kept. You can anonymize and disable it instead.` });

  const email = String(target.email).toLowerCase();
  // Detach + anonymize candidate-side records (both modes).
  await db(`bookings?candidate_id=eq.${targetId}`, { method: "PATCH",
    body: { candidate_id: null, candidate_name: "Deleted candidate",
      candidate_email: null, candidate_phone: null, notes: null } })
    .catch(async () => {
      await db(`bookings?candidate_id=eq.${targetId}`, { method: "PATCH",
        body: { candidate_id: null, candidate_name: "Deleted candidate",
          candidate_email: null } }).catch(() => {});
    });
  await db(`reviews?candidate_id=eq.${targetId}`, { method: "PATCH",
    body: { candidate_id: null, candidate_name: "Deleted candidate" } })
    .catch(() => {});
  await db(`service_records?candidate_id=eq.${targetId}`, { method: "PATCH",
    body: { candidate_id: null, candidate_name: "Deleted candidate",
      candidate_email: null } }).catch(() => {});
  await db(`role_invites?email=eq.${encodeURIComponent(email)}`,
    { method: "DELETE" }).catch(() => {});
  await db(`provider_onboarding?user_id=eq.${targetId}`,
    { method: "DELETE" }).catch(() => {});

  if (providerRow) {
    await db(`services?provider_id=eq.${providerRow.id}`, { method: "PATCH",
      body: { is_active: false, provider_user_id: null } }).catch(() => {});
    await db(`provider_schools?provider_id=eq.${providerRow.id}`,
      { method: "DELETE" }).catch(() => {});
    await cleanupProviderPrivate(providerRow.id);
    let deleted = false;
    if (mode === "remove") {
      try {
        await db(`provider_profiles?id=eq.${providerRow.id}`,
          { method: "DELETE" });
        deleted = true;
      } catch { /* referenced by bookings — anonymize below */ }
    }
    if (!deleted)
      await db(`provider_profiles?id=eq.${providerRow.id}`, { method: "PATCH",
        body: { user_id: null, invited_email: null,
          display_name: "Deleted reviewer", bio: null, avatar_url: null,
          tax_number: null, legal_name: null, charge_taxes: false,
          verified: false, suspended: true, service_areas: [] } })
        .catch(async () => {
          await db(`provider_profiles?id=eq.${providerRow.id}`,
            { method: "PATCH", body: { user_id: null, invited_email: null,
              display_name: "Deleted reviewer", verified: false,
              suspended: true } }).catch(() => {});
        });
  }

  if (mode === "anonymize") {
    await suspendPilotProfile(targetId);
    // Keep records, kill identity + sign-in, free the email.
    const tomb = `deleted-${targetId}@removed.dronemapcanada.ca`;
    await db(`profiles?id=eq.${targetId}`, { method: "PATCH",
      body: { display_name: "Deleted account", email: tomb,
        role: "candidate", province_admin_code: null } }).catch(() => {});
    const r = await fetch(
      `${env("SUPABASE_URL")}/auth/v1/admin/users/${targetId}`, {
        method: "PUT",
        headers: { apikey: env("SUPABASE_SERVICE_ROLE_KEY"),
          Authorization: `Bearer ${env("SUPABASE_SERVICE_ROLE_KEY")}`,
          "Content-Type": "application/json" },
        body: JSON.stringify({ email: tomb, email_confirm: true,
          ban_duration: "876000h",
          user_metadata: { display_name: "Deleted account" } }),
      });
    if (!r.ok) {
      console.error("auth anonymize failed", r.status);
      return res.status(500).json({ error: "anonymize_failed",
        message: "Records were anonymized but sign-in could not be disabled. Check Supabase before retrying." });
    }
    await logAudit({ user, province: providerRow?.province,
      action: "admin_anonymize_account", target: email,
      details: `${target.role}; bookings=${(bookings || []).length}; payouts=${(payouts || []).length}` });
    return res.status(200).json({ ok: true, anonymized: true,
      bookings_count: (bookings || []).length });
  }

  await db(`provider_payout_accounts?user_id=eq.${targetId}`,
    { method: "DELETE" }).catch(() => {});
  const r = await fetch(
    `${env("SUPABASE_URL")}/auth/v1/admin/users/${targetId}`, {
      method: "DELETE",
      headers: { apikey: env("SUPABASE_SERVICE_ROLE_KEY"),
        Authorization: `Bearer ${env("SUPABASE_SERVICE_ROLE_KEY")}` },
    });
  if (!r.ok) {
    console.error("auth delete failed", r.status);
    return res.status(500).json({ error: "delete_failed",
      message: "We couldn't remove that account. It may be partially cleaned up — check Account types before retrying." });
  }
  await logAudit({ user, province: providerRow?.province,
    action: "admin_remove_account", target: email,
    details: `${target.role}; provider_profile=${providerRow ? "yes" : "no"}; bookings=${(bookings || []).length}` });
  return res.status(200).json({ ok: true, removed: true,
    bookings_count: (bookings || []).length });
}
