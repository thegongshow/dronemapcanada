// Refer-a-friend reviewer invites + invite tracking (2026-12-20).
//
// No new tables/columns: a referral is a normal role_invites row
// (role=provider) whose invited_by is the referring provider, so
// admins/desks see who sent every invite in one place. The personal
// referral code is derived server-side (HMAC over the provider
// profile id, keyed with the service-role secret that never leaves
// the server) — stable per provider, nothing to store, and the
// public link carries only the code, never an email or user id.
//
// Actions (folded into /api/claim-provider, no new Vercel function):
//   my_referrals     provider: own code/link + own sent referrals
//   referral_send    provider: email a friend (hello@, rate-limited)
//   referral_claim   signed-in: attribute signup to a referral code
//   admin_invites_list  platform admin: all; province desk: own
//                    province invites + referrals from own-province
//                    providers. Includes historical audit-log invites
//                    that predate role_invites records.
import crypto from "node:crypto";
import { db, env, siteUrl } from "./_lib.js";
import { sendEmail, inviteEmail } from "./_email.js";
import { recordInvite, pendingInviteFor, inviteExpired,
  promoteToProvider } from "./_invites.js";
import { logAudit } from "./_audit.js";
import { onboardingScope } from "./_onboarding.js";

const PROVINCES = ["BC","AB","SK","MB","ON","QC","NB","NS","PE","NL","YT","NT","NU"];
const REFERRAL_DAILY_LIMIT = 10;

export function referralCodeFor(providerId) {
  const mac = crypto.createHmac("sha256",
    env("SUPABASE_SERVICE_ROLE_KEY") || "dmc-referral")
    .update(`referral:${providerId}`).digest();
  // 10 chars, unambiguous alphabet (no 0/O/1/I/L).
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 10; i++) code += alphabet[mac[i] % alphabet.length];
  return code;
}
export const referralUrlFor = (code) =>
  `${siteUrl()}/register?invite=provider&ref=${encodeURIComponent(code)}`;

async function myProviderProfile(userId) {
  const [p] = await db(
    `provider_profiles?user_id=eq.${userId}` +
    `&select=id,display_name,city,province,verified,suspended`)
    .catch(() => []);
  return p || null;
}

const inviteStatus = (r) => r.claimed_at ? "accepted"
  : inviteExpired(r) ? "expired" : "pending";

function publicInviteRow(r, sender, referrerProvince) {
  return {
    id: r.id, email: r.email, name: r.display_name || null,
    company_name: r.company_name || null, role: r.role,
    province: r.province || null,
    sent_by_name: sender?.name || null,
    sent_by_email: sender?.email || null,
    sent_by_role: sender?.role || null,
    is_referral: Boolean(sender?.is_provider &&
      sender.role !== "platform_admin" &&
      sender.role !== "province_admin"),
    referrer_province: referrerProvince || null,
    status: inviteStatus(r),
    sent_at: r.sent_at || r.created_at || null,
    created_at: r.created_at || null,
    claimed_at: r.claimed_at || null,
    expires_at: r.expires_at || null,
    resent_count: r.resent_count || 0,
    source: "invite",
  };
}

// Resolve invited_by ids -> { name, email, role, is_provider,
// province } using profiles + provider_profiles.
async function senderMap(invites) {
  const ids = [...new Set((invites || []).map((r) => r.invited_by)
    .filter(Boolean))];
  const map = new Map();
  if (!ids.length) return map;
  const inList = `(${ids.join(",")})`;
  const [profiles, providers] = await Promise.all([
    db(`profiles?id=in.${inList}&select=id,email,display_name,role`)
      .catch(() => []),
    db(`provider_profiles?user_id=in.${inList}` +
       `&select=user_id,display_name,province`).catch(() => []),
  ]);
  const provByUser = new Map((providers || []).map((p) =>
    [p.user_id, p]));
  for (const pr of profiles || []) {
    const pp = provByUser.get(pr.id);
    map.set(pr.id, {
      name: pp?.display_name || pr.display_name || pr.email,
      email: pr.email, role: pr.role,
      is_provider: Boolean(pp), province: pp?.province || null,
    });
  }
  return map;
}

async function myReferrals(req, res, user) {
  const me = await myProviderProfile(user.id);
  if (!me) return res.status(403).json({ error: "provider_only",
    message: "Referrals are for reviewers with a profile. Create your reviewer profile first, then refer a friend from My Dashboard → Profile." });
  const code = referralCodeFor(me.id);
  let rows = [];
  let migrationPending = false;
  try {
    rows = await db(
      `role_invites?invited_by=eq.${user.id}&role=eq.provider` +
      `&select=id,email,display_name,province,claimed_at,expires_at,sent_at,resent_count,created_at` +
      `&order=created_at.desc&limit=100`);
  } catch (e) { migrationPending = true; }
  return res.status(200).json({
    code, link: referralUrlFor(code),
    provider_name: me.display_name, province: me.province,
    migration_pending: migrationPending,
    referrals: (rows || []).map((r) => ({
      email: r.email, name: r.display_name || null,
      province: r.province || null, status: inviteStatus(r),
      sent_at: r.sent_at || r.created_at || null,
      claimed_at: r.claimed_at || null,
      resent_count: r.resent_count || 0,
    })),
  });
}

async function referralSend(req, res, user) {
  const me = await myProviderProfile(user.id);
  if (!me) return res.status(403).json({ error: "provider_only",
    message: "Referrals are for reviewers with a profile." });
  if (me.suspended) return res.status(403).json({
    error: "suspended",
    message: "Suspended profiles can't send referrals." });
  const email = String(req.body?.email || "").trim().toLowerCase();
  const name = String(req.body?.name || "").trim().slice(0, 120);
  const province = PROVINCES.includes(req.body?.province)
    ? req.body.province : null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    return res.status(400).json({ error: "valid_email_required",
      message: "Enter your friend's email address." });
  if (email === String(user.email || "").toLowerCase())
    return res.status(400).json({ error: "self_referral",
      message: "That's your own email — enter your friend's email instead." });

  // Anti-spam: cap referral emails per provider per day, counted
  // from the invite records themselves (no extra table).
  const since = new Date(Date.now() - 864e5).toISOString();
  const recent = await db(
    `role_invites?invited_by=eq.${user.id}` +
    `&created_at=gte.${encodeURIComponent(since)}&select=id`)
    .catch(() => null);
  if (recent === null) return res.status(503).json({
    error: "migration_pending",
    message: "Referrals are being installed — please try again shortly." });
  if (recent.length >= REFERRAL_DAILY_LIMIT)
    return res.status(429).json({ error: "rate_limited",
      message: `You've sent ${REFERRAL_DAILY_LIMIT} referrals in the last day — please try again tomorrow. Your referral link still works for sharing.` });

  const [existing] = await db(
    `profiles?email=eq.${encodeURIComponent(email)}&select=id,role,display_name`)
    .catch(() => []);
  if (existing && existing.role !== "candidate")
    return res.status(409).json({ error: "already_member",
      message: "That email already has a Drone Map Canada reviewer/admin account, so no invite was sent." });

  const record = await recordInvite({ email, role: "provider",
    province, name: name || existing?.display_name || null,
    invitedBy: user.id,
    claimedBy: existing ? existing.id : null });
  if (!record.stored || record.migration_pending)
    return res.status(503).json({ error: "migration_pending",
      message: "Referrals are being installed — please try again shortly." });
  if (existing) await promoteToProvider(existing.id, existing.role)
    .catch(() => {});

  const url = existing ? `${siteUrl()}/login` : record.invite_url;
  const mail = await sendEmail({ to: email,
    ...inviteEmail({ name: name || existing?.display_name || "",
      role: "provider", province, url,
      existing: Boolean(existing),
      referrerName: me.display_name }) });
  await logAudit({ user, role: "provider", province: me.province,
    action: "referral_invite_provider", target: email,
    details: `Referred by ${me.display_name}` +
      (province ? ` (${province})` : "") });
  return res.status(200).json({ ...mail, sent_to: email,
    existing_account: Boolean(existing) });
}

// Attribute a fresh signup to a referral code (link sharing, where
// no invite email was sent). Idempotent: one claimed referral row
// per account; never overrides an existing invite attribution.
async function referralClaim(req, res, user) {
  const code = String(req.body?.code || "").trim().toUpperCase();
  if (!/^[A-Z2-9]{10}$/.test(code))
    return res.status(400).json({ error: "invalid_code" });
  const email = String(user.email || "").toLowerCase();
  const providers = await db(
    "provider_profiles?user_id=not.is.null&suspended=eq.false" +
    "&select=id,user_id,display_name,province").catch(() => []);
  const referrer = (providers || []).find((p) =>
    referralCodeFor(p.id) === code);
  if (!referrer) return res.status(404).json({
    error: "unknown_code",
    message: "That referral code isn't recognized." });
  if (referrer.user_id === user.id)
    return res.status(200).json({ ok: true, self: true });

  // Already attributed (invite email or earlier claim)? Keep first.
  const prior = await db(
    `role_invites?email=eq.${encodeURIComponent(email)}` +
    `&select=id,invited_by,claimed_at&order=created_at.asc&limit=5`)
    .catch(() => null);
  if (prior === null) return res.status(503).json({
    error: "migration_pending" });
  const pending = await pendingInviteFor(email);
  if (pending && !pending.invited_by) {
    await db(`role_invites?id=eq.${pending.id}`, { method: "PATCH",
      body: { invited_by: referrer.user_id } }).catch(() => {});
  } else if (!prior.length) {
    await recordInvite({ email, role: "provider",
      province: null, invitedBy: referrer.user_id,
      claimedBy: user.id });
  }
  const [me] = await db(
    `profiles?id=eq.${user.id}&select=role,display_name`).catch(() => []);
  if (me?.role === "candidate")
    await promoteToProvider(user.id, me.role).catch(() => {});
  await logAudit({ user, role: "provider",
    province: referrer.province, action: "referral_signup",
    target: email,
    details: `Referred by ${referrer.display_name} (code ${code})` });
  return res.status(200).json({ ok: true,
    referrer_name: referrer.display_name });
}

async function adminInvitesList(req, res, user) {
  const scope = await onboardingScope(user);
  if (!scope) return res.status(403).json({ error: "admin_only" });
  let invites = null;
  try {
    invites = await db(
      "role_invites?select=id,email,role,province,display_name," +
      "company_name,invited_by,claimed_by,claimed_at,expires_at," +
      "sent_at,resent_count,created_at&order=created_at.desc&limit=500");
  } catch (e) { invites = null; }
  const senders = await senderMap(invites || []);
  let rows = (invites || []).map((r) => {
    const sender = r.invited_by ? senders.get(r.invited_by) : null;
    return publicInviteRow(r, sender, sender?.province);
  });

  // Historical invites sent before role_invites records existed:
  // surface them from the audit log so tracking covers "so far",
  // skipping emails that already have a real invite record.
  const knownEmails = new Set(rows.map((r) =>
    String(r.email || "").toLowerCase()));
  const audit = await db(
    "admin_audit_log?action=like.invite_*&select=created_at," +
    "actor_email,actor_role,province,action,target,details" +
    "&order=created_at.desc&limit=500").catch(() => []);
  for (const a of audit || []) {
    const email = String(a.target || "").toLowerCase();
    if (!email.includes("@") || knownEmails.has(email)) continue;
    if (!/^invite_(candidate|provider|province_admin|platform_admin)$/
      .test(a.action)) continue;
    knownEmails.add(email);
    rows.push({
      id: null, email, name: null, company_name: null,
      role: a.action.replace("invite_", ""),
      province: a.province || null,
      sent_by_name: a.actor_email || null,
      sent_by_email: a.actor_email || null,
      sent_by_role: a.actor_role || null,
      is_referral: false, referrer_province: null,
      status: "sent", sent_at: a.created_at,
      created_at: a.created_at, claimed_at: null,
      expires_at: null, resent_count: 0, source: "audit",
    });
  }
  rows.sort((a, b) => String(b.sent_at || "")
    .localeCompare(String(a.sent_at || "")));

  if (!scope.all) {
    const deskEmail = String(user.email || "").toLowerCase();
    rows = rows.filter((r) =>
      r.province === scope.province ||
      r.referrer_province === scope.province ||
      String(r.sent_by_email || "").toLowerCase() === deskEmail);
  }
  const counts = { total: rows.length,
    pending: rows.filter((r) => r.status === "pending").length,
    accepted: rows.filter((r) => r.status === "accepted").length,
    expired: rows.filter((r) => r.status === "expired").length,
    referrals: rows.filter((r) => r.is_referral).length };
  return res.status(200).json({ invites: rows, counts,
    scope: scope.all ? "all" : scope.province,
    migration_pending: invites === null });
}

export async function handleReferrals(req, res, user) {
  try {
    switch (req.body?.action) {
      case "my_referrals": return await myReferrals(req, res, user);
      case "referral_send": return await referralSend(req, res, user);
      case "referral_claim": return await referralClaim(req, res, user);
      case "admin_invites_list":
        return await adminInvitesList(req, res, user);
      default: return res.status(400).json({ error: "unknown_action" });
    }
  } catch (e) {
    console.error("referrals failed", e);
    return res.status(500).json({ error: "referrals_failed",
      message: "Referrals couldn't be loaded — please try again shortly." });
  }
}
