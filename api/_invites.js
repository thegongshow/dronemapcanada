// Server-side invite records (role_invites) shared by /api/invite,
// /api/accept-invite, /api/claim-invite and the admin account tools.
//
// Every invite type (candidate, provider, province_admin,
// platform_admin) gets a pending record keyed by email, with a
// single-use token whose SHA-256 hash is stored (never the token
// itself) and a 30-day expiry. The token link proves mailbox
// control, so an invited person can create a pre-verified account
// without a second confirmation email; the confirmed-email claim on
// sign-in is the safety net when the link is lost.
//
// Degrades gracefully before the 2026-12-20-account-type-invites
// migration runs: recordInvite reports stored:false /
// migration_pending:true and callers fall back to the legacy
// /register?invite=… link, so existing flows keep working. Provider
// invites only stick permanently once the migration has run.
import crypto from "node:crypto";
import { db, siteUrl, isPlatformAdminEmail } from "./_lib.js";

export const INVITE_ROLES =
  ["candidate", "pilot", "provider", "province_admin", "platform_admin"];
export const ROLE_RANK =
  { candidate: 0, pilot: 1, provider: 2, province_admin: 3, platform_admin: 4 };
export const INVITE_EXPIRY_DAYS = 30;

export const newInviteToken = () =>
  crypto.randomBytes(32).toString("base64url");
export const hashInviteToken = (token) =>
  crypto.createHash("sha256").update(String(token || "")).digest("hex");
export const inviteExpiry = () =>
  new Date(Date.now() + INVITE_EXPIRY_DAYS * 864e5).toISOString();
export const inviteUrlFor = (token) =>
  `${siteUrl()}/register?invite_token=${encodeURIComponent(token)}`;
export const legacyInviteUrl = ({ role, province, email, name }) =>
  `${siteUrl()}/register?invite=${role}` +
  (province ? `&province=${province}` : "") +
  `&email=${encodeURIComponent(email)}` +
  (name ? `&name=${encodeURIComponent(name)}` : "");

// Record the one pending invite for an email. Duplicate invites
// to the same email are NOT allowed: if a pending invite already
// exists it is returned as { duplicate:true, existing } and
// nothing is deleted or inserted — callers offer Resend invite
// (rotateInviteToken) on the existing record instead, so the
// original invite history is retained. When claimedBy is given
// (existing account, role applied immediately) a pending invite
// for that email is marked claimed rather than duplicated.
export async function recordInvite({ email, role, province, name,
  companyName, providerId, invitedBy, claimedBy }) {
  const token = newInviteToken();
  const now = new Date().toISOString();
  const row = {
    email, role,
    province: province || null,
    display_name: name || null,
    company_name: companyName || null,
    provider_id: providerId || null,
    token_hash: claimedBy ? null : hashInviteToken(token),
    expires_at: inviteExpiry(),
    sent_at: now,
    resent_count: 0,
    invited_by: invitedBy || null,
    claimed_by: claimedBy || null,
    claimed_at: claimedBy ? now : null,
  };
  email = String(email || "").trim().toLowerCase();
  row.email = email;
  try {
    const pending = await pendingInviteFor(email);
    if (pending && !claimedBy)
      return { stored: false, duplicate: true, existing: pending,
        migration_pending: false, token: null, invite_url: null };
    if (pending && claimedBy) {
      await markInviteClaimed(pending, claimedBy);
      return { stored: true, duplicate: false, existing: pending,
        migration_pending: false, token: null, invite_url: null };
    }
    await db("role_invites", { method: "POST", body: row });
    return { stored: true, migration_pending: false,
      token: claimedBy ? null : token,
      invite_url: claimedBy ? null : inviteUrlFor(token) };
  } catch (e) {
    if (/duplicate key|unique/i.test(e.message || "")) {
      const existing = await pendingInviteFor(email);
      if (existing) return { stored: false, duplicate: true,
        existing, migration_pending: false, token: null,
        invite_url: null };
    }
    // Pre-migration schema: only platform_admin rows, minimal
    // columns. Try that shape so platform invites keep working.
    try {
      await db("role_invites", { method: "POST", body: {
        email, role, invited_by: invitedBy || null,
        claimed_by: claimedBy || null,
        claimed_at: claimedBy ? now : null } });
      return { stored: true, migration_pending: true, token: null,
        invite_url: null };
    } catch (e2) {
      console.warn("invite record skipped (migration pending?):",
        e2.message);
      return { stored: false, migration_pending: true, token: null,
        invite_url: null };
    }
  }
}

// Pending invite for an email, or null. Never throws (pre-migration
// table/columns read as "no invite").
export async function pendingInviteFor(email) {
  try {
    const [row] = await db(
      `role_invites?email=eq.${encodeURIComponent(email)}` +
      `&claimed_at=is.null&select=*&order=created_at.desc&limit=1`);
    return row || null;
  } catch (e) { return null; }
}

export async function inviteByToken(token) {
  if (!token || String(token).length < 20) return null;
  try {
    const [row] = await db(
      `role_invites?token_hash=eq.${hashInviteToken(token)}&select=*&limit=1`);
    return row || null;
  } catch (e) { return null; }
}

export const inviteExpired = (row) =>
  Boolean(row?.expires_at && Date.parse(row.expires_at) < Date.now());

// Rotate the token on an existing pending invite (resend / copy
// link): the old link stops working, expiry restarts at 30 days.
export async function rotateInviteToken(row, { countResend = true } = {}) {
  const token = newInviteToken();
  await db(`role_invites?id=eq.${row.id}`, { method: "PATCH", body: {
    token_hash: hashInviteToken(token),
    expires_at: inviteExpiry(),
    sent_at: new Date().toISOString(),
    resent_count: (row.resent_count || 0) + (countResend ? 1 : 0),
  } });
  return { token, invite_url: inviteUrlFor(token) };
}

export async function markInviteClaimed(row, userId) {
  if (!row?.id) return;
  await db(`role_invites?id=eq.${row.id}`, { method: "PATCH", body: {
    claimed_at: new Date().toISOString(), claimed_by: userId,
    token_hash: null } }).catch(() => {});
}

// candidate -> provider only; admin roles are never touched.
export async function promoteToProvider(userId, currentRole) {
  if (currentRole !== "candidate") return false;
  await db(`profiles?id=eq.${userId}`, { method: "PATCH",
    body: { role: "provider" } });
  return true;
}

// Demote a province-desk holder without losing their reviewer type:
// provider-if-profile, else candidate. Platform admins keep role.
export async function demoteDeskHolder(userId, { clearCode = true } = {}) {
  const [prof] = await db(
    `profiles?id=eq.${userId}&select=role,province_admin_code`)
    .catch(() => []);
  if (!prof) return null;
  if (prof.role === "platform_admin") {
    if (clearCode && prof.province_admin_code)
      await db(`profiles?id=eq.${userId}`, { method: "PATCH",
        body: { province_admin_code: null } }).catch(() => {});
    return "platform_admin";
  }
  if (prof.role !== "province_admin") {
    if (clearCode && prof.province_admin_code)
      await db(`profiles?id=eq.${userId}`, { method: "PATCH",
        body: { province_admin_code: null } }).catch(() => {});
    return prof.role;
  }
  const [own] = await db(
    `provider_profiles?user_id=eq.${userId}&select=id`).catch(() => []);
  const role = own ? "provider" : "candidate";
  await db(`profiles?id=eq.${userId}`, { method: "PATCH", body: {
    role, province_admin_code: clearCode ? null
      : prof.province_admin_code } });
  return role;
}

// Link an unclaimed provider profile to a user + backfill dependent
// rows. Shared by claim paths; caller decides on promotion/emails.
export async function linkProviderProfile(providerId, userId) {
  await db(`provider_profiles?id=eq.${providerId}`, { method: "PATCH",
    body: { user_id: userId, invited_email: null } });
  for (const table of ["services", "bookings"]) {
    await db(`${table}?provider_id=eq.${providerId}&provider_user_id=is.null`,
      { method: "PATCH", body: { provider_user_id: userId } })
      .catch(() => {});
  }
}

// Apply a pending invite to a confirmed-email account. Precedence
// platform > province > provider > candidate; never downgrades an
// existing higher role (invite is marked claimed/superseded and
// kept_existing is returned). Province-desk assignment itself stays
// with claim-invite's provinces-row logic; here a province_admin
// invite only stamps the record once the desk is theirs, or sets
// the code when the provinces row already names them.
// Returns { applied, kept_existing, role, invite_role, province }.
export async function applyInviteToAccount(row, user, profile) {
  const email = String(user.email || "").toLowerCase();
  const current = profile?.role || "candidate";
  const finish = async (patch) => {
    let role = current;
    if (patch && Object.keys(patch).length) {
      await db(`profiles?id=eq.${user.id}`, { method: "PATCH", body: patch });
      role = patch.role || current;
    }
    await markInviteClaimed(row, user.id);
    return { applied: true, kept_existing: false, role,
      invite_role: row.role, province: row.province || null };
  };
  const keep = async () => {
    await markInviteClaimed(row, user.id);
    return { applied: false, kept_existing: true, role: current,
      invite_role: row.role, province: row.province || null };
  };

  if (row.role === "platform_admin") {
    if (!isPlatformAdminEmail(email)) return keep();
    return finish(current === "platform_admin" ? {} :
      { role: "platform_admin" });
  }
  if (row.role === "province_admin") {
    // Desk authority is the provinces row (claim-invite). Only stamp
    // here when it already names this account; otherwise leave the
    // invite pending for that path.
    const named = await db(
      `provinces?admin_email=eq.${encodeURIComponent(email)}&select=code`)
      .catch(() => []);
    if (!named?.length) return { applied: false, kept_existing: false,
      pending_province: true, role: current, invite_role: row.role,
      province: row.province || null };
    return finish({});
  }
  if (row.role === "provider") {
    // Link a pre-created profile carried on the invite, if still
    // unclaimed and this account has none of its own.
    if (row.provider_id) {
      const [target] = await db(
        `provider_profiles?id=eq.${row.provider_id}&user_id=is.null&select=id`)
        .catch(() => []);
      const [own] = await db(
        `provider_profiles?user_id=eq.${user.id}&select=id`).catch(() => []);
      if (target && !own)
        await linkProviderProfile(target.id, user.id).catch(() => {});
    }
    if (current === "candidate") return finish({ role: "provider" });
    return keep(); // provider already, or an admin hat above it
  }
  if (row.role === "pilot") {
    // Hire a Pilot is its own account type. Reviewer/admin hats
    // are higher and can also hold a pilot profile, so keep them.
    if (current === "candidate") return finish({ role: "pilot" });
    return keep();
  }
  // candidate invite: never demote anyone.
  if (current === "candidate") return finish({});
  return keep();
}

// Self-heal: owning a provider profile is proof of reviewer type.
// So is a claimed provider invite for this account/email or a
// reviewer-onboarding intent: an invite claimed before the profile
// trigger landed (or otherwise marked claimed without the role
// patch sticking) must not strand the account as Pilot/candidate
// forever. Admin roles are never touched; a plain candidate with
// no reviewer evidence is left alone.
export async function selfHealProviderRole(userId, currentRole, email) {
  if (currentRole !== "candidate") return false;
  const [own] = await db(
    `provider_profiles?user_id=eq.${userId}&select=id`).catch(() => []);
  let evidence = Boolean(own);
  if (!evidence) {
    const [intent] = await db(
      `provider_onboarding?user_id=eq.${userId}&select=user_id`)
      .catch(() => []);
    evidence = Boolean(intent);
  }
  if (!evidence && email) {
    const rows = await db(
      `role_invites?email=eq.${encodeURIComponent(String(email).toLowerCase())}` +
      `&role=eq.provider&claimed_at=not.is.null&select=id,claimed_by&limit=5`)
      .catch(() => []);
    evidence = (rows || []).some((r) => !r.claimed_by || r.claimed_by === userId);
  }
  if (!evidence) return false;
  await promoteToProvider(userId, currentRole).catch(() => {});
  return true;
}
