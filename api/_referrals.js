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
      id: r.id, email: r.email, name: r.display_name || null,
      province: r.province || null, status: inviteStatus(r),
      sent_at: r.sent_at || r.created_at || null,
      claimed_at: r.claimed_at || null,
      resent_count: r.resent_count || 0,
    })),
  });
}

// Remove one of your own pending referrals. Deletes only the
// unclaimed invite record (the link stops working); an accepted
// referral/account can never be removed this way.
async function referralRemove(req, res, user) {
  const id = String(req.body?.id || "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(id))
    return res.status(400).json({ error: "invalid_referral",
      message: "That referral couldn't be found." });
  const [row] = await db(
    `role_invites?id=eq.${id}&invited_by=eq.${user.id}` +
    `&role=eq.provider&select=id,email,province,claimed_at`);
  if (!row) return res.status(404).json({ error: "referral_not_found",
    message: "That referral couldn't be found." });
  if (row.claimed_at) return res.status(409).json({
    error: "already_accepted",
    message: "That referral was already accepted and can't be removed." });
  const deleted = await db(
    `role_invites?id=eq.${id}&invited_by=eq.${user.id}` +
    `&claimed_at=is.null`,
    { method: "DELETE", prefer: "return=representation" });
  if (!deleted?.length) return res.status(409).json({
    error: "already_accepted",
    message: "That referral was already accepted and can't be removed." });
  await logAudit({ user, role: "provider", province: row.province,
    action: "referral_remove", target: row.email,
    details: "Pending referral invite removed by referrer" })
    .catch(() => {});
  return res.status(200).json({ ok: true, removed: row.email });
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

  const pendingDup = await pendingInviteFor(email);
  if (pendingDup)
    return res.status(409).json({ error: "already_invited",
      message: "That email already has a pending Drone Map Canada invite, so no duplicate was sent. The admins can resend the existing invite from Invites & referrals.",
      message_fr: "Ce courriel a déjà une invitation en attente; aucun doublon n'a été envoyé." });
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
  if (record.duplicate)
    return res.status(409).json({ error: "already_invited",
      message: "That email already has a pending Drone Map Canada invite, so no duplicate was sent." });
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

// Fetch every row (PostgREST caps a page at 1000) so the list
// really covers everyone since the platform began.
async function fetchAll(query) {
  const out = [];
  for (let offset = 0; offset < 20000; offset += 1000) {
    const page = await db(`${query}&limit=1000&offset=${offset}`);
    out.push(...(page || []));
    if (!page || page.length < 1000) break;
  }
  return out;
}

async function adminInvitesList(req, res, user) {
  const scope = await onboardingScope(user);
  if (!scope) return res.status(403).json({ error: "admin_only" });
  const norm = (e) => String(e || "").trim().toLowerCase();
  let invites = null;
  try {
    invites = await fetchAll(
      "role_invites?select=id,email,role,province,display_name," +
      "company_name,invited_by,claimed_by,claimed_at,expires_at," +
      "sent_at,resent_count,created_at&order=created_at.asc");
  } catch (e) { invites = null; }
  const [audit, accounts, providerProfiles, provinceRows] =
    await Promise.all([
      fetchAll("admin_audit_log?or=(action.like.invite_*," +
        "action.in.(referral_invite_provider,referral_signup," +
        "admin_add_provider,admin_update_provider,grant_desk_viewer," +
        "admin_remove_invite,referral_remove))" +
        "&select=created_at,actor_user_id,actor_email,actor_role," +
        "province,action,target,details&order=created_at.asc")
        .catch(() => []),
      fetchAll("profiles?select=id,email,display_name,role," +
        "province_admin_code,created_at&order=created_at.asc")
        .catch(() => []),
      fetchAll("provider_profiles?select=id,user_id,invited_email," +
        "display_name,province,created_at&order=created_at.asc")
        .catch(() => []),
      db("provinces?select=code,admin_email,admin_name").catch(() => []),
    ]);
  const senders = await senderMap(invites || []);
  const accountByEmail = new Map((accounts || [])
    .filter((a) => norm(a.email)).map((a) => [norm(a.email), a]));
  const providerByUser = new Map((providerProfiles || [])
    .filter((x) => x.user_id).map((x) => [x.user_id, x]));

  // One entry per source sighting, then dedupe by normalized
  // email + account type + province, retaining earliest invite,
  // latest status, and the full status history.
  const entries = [];
  for (const r of invites || []) {
    const sender = r.invited_by ? senders.get(r.invited_by) : null;
    entries.push({ ...publicInviteRow(r, sender, sender?.province),
      history_at: r.sent_at || r.created_at });
    if (r.claimed_at) entries.push({
      email: norm(r.email), role: r.role, province: r.province || null,
      status: "accepted", sent_at: r.claimed_at,
      claimed_at: r.claimed_at, source: "invite_claimed",
      history_at: r.claimed_at });
  }
  const auditRole = (a) =>
    /^invite_(candidate|pilot|provider|province_admin|platform_admin)$/
      .test(a.action) ? a.action.replace("invite_", "")
    : a.action === "grant_desk_viewer" ? "province_admin"
    : "provider";
  // Manually removed invites are tombstoned by their removal audit
  // event: the invite row is deleted, so without this the original
  // audit sighting resurrects it in the list forever.
  const removals = [];
  for (const a of audit || []) {
    if (a.action !== "admin_remove_invite" &&
        a.action !== "referral_remove") continue;
    const email = norm(a.target);
    if (!email.includes("@") || !a.created_at) continue;
    const roles = a.action === "referral_remove" ? ["provider"]
      : String(a.details || "").split(",").map((x) => x.trim())
          .filter(Boolean);
    removals.push({ email, at: a.created_at, roles });
  }
  for (const a of audit || []) {
    const email = norm(a.target);
    if (!email.includes("@")) continue;
    if (a.action === "admin_remove_invite" ||
        a.action === "referral_remove") continue;
    if (a.action === "invite_resend" || a.action === "invite_link_copied") {
      entries.push({ email, role: auditRole(a) === "provider" &&
          /candidate|pilot|province_admin|platform_admin/.test(a.details || "")
          ? a.details : null, province: a.province || null,
        status: a.action === "invite_resend" ? "resent" : "link_copied",
        sent_at: a.created_at, source: "audit",
        history_at: a.created_at, history_only: true });
      continue;
    }
    entries.push({
      id: null, email, name: a.details?.split(" / ")[0] || null,
      company_name: null, role: auditRole(a),
      province: a.province || null,
      sent_by_name: a.actor_email || null,
      sent_by_email: a.actor_email || null,
      sent_by_role: a.actor_role || null,
      is_referral: a.action.startsWith("referral_"),
      referrer_province: null,
      status: a.action === "referral_signup" ? "accepted" : "sent",
      sent_at: a.created_at, created_at: a.created_at,
      claimed_at: a.action === "referral_signup" ? a.created_at : null,
      expires_at: null, resent_count: 0, source: "audit",
      history_at: a.created_at });
  }
  // Manually added reviewer profiles awaiting claim (invited_email)
  // predate invite records for early providers.
  for (const pp of providerProfiles || []) {
    if (pp.user_id || !norm(pp.invited_email)) continue;
    entries.push({ id: null, email: norm(pp.invited_email),
      name: pp.display_name || null, company_name: null,
      role: "provider", province: pp.province || null,
      sent_by_name: null, sent_by_email: null, sent_by_role: null,
      is_referral: false, referrer_province: null, status: "sent",
      sent_at: pp.created_at, created_at: pp.created_at,
      claimed_at: null, expires_at: null, resent_count: 0,
      source: "manual_profile", history_at: pp.created_at });
  }
  // Province desk reservations (provinces.admin_email) with no
  // account yet are pending provincial-admin invites.
  for (const pr of provinceRows || []) {
    const email = norm(pr.admin_email);
    if (!email || accountByEmail.has(email)) continue;
    entries.push({ id: null, email, name: pr.admin_name || null,
      company_name: null, role: "province_admin", province: pr.code,
      sent_by_name: null, sent_by_email: null, sent_by_role: null,
      is_referral: false, referrer_province: null, status: "pending",
      sent_at: null, created_at: null, claimed_at: null,
      expires_at: null, resent_count: 0, source: "province_desk",
      history_at: null });
  }
  // Every account ever created: an early invitee who joined before
  // invite records existed still shows, as joined/accepted.
  for (const a of accounts || []) {
    const email = norm(a.email);
    if (!email) continue;
    const pp = providerByUser.get(a.id);
    entries.push({ id: null, email,
      name: pp?.display_name || a.display_name || null,
      company_name: null,
      role: a.role === "candidate" && pp ? "provider" : a.role,
      province: pp?.province || a.province_admin_code || null,
      sent_by_name: null, sent_by_email: null, sent_by_role: null,
      is_referral: false, referrer_province: null, status: "joined",
      sent_at: a.created_at, created_at: a.created_at,
      claimed_at: a.created_at, expires_at: null, resent_count: 0,
      source: "account", history_at: a.created_at });
  }

  const STATUS_RANK = { joined: 5, accepted: 5, pending: 4,
    expired: 3, sent: 2, resent: 1, link_copied: 1 };
  const groups = new Map();
  const groupFor = (e) => {
    // A province-less sighting joins the known-province group for
    // the same email + type instead of splitting the person.
    let key = `${norm(e.email)}|${e.role || ""}|${e.province || ""}`;
    if (!e.province) {
      for (const k of groups.keys())
        if (k.startsWith(`${norm(e.email)}|${e.role || ""}|`) &&
            k !== key) { key = k; break; }
    } else {
      const bare = `${norm(e.email)}|${e.role || ""}|`;
      if (groups.has(bare) && !groups.has(key)) {
        groups.set(key, groups.get(bare)); groups.delete(bare);
        groups.get(key).province = e.province;
      }
    }
    if (!groups.has(key)) groups.set(key, null);
    return key;
  };
  // Oldest first so earliest invite details win; status/history
  // accumulate from every later sighting.
  entries.sort((a, b) => String(a.history_at || "9999")
    .localeCompare(String(b.history_at || "9999")));
  for (const e of entries) {
    if (!norm(e.email)) continue;
    if (e.history_only) {
      // Attach resend/copy events to any group for that email.
      for (const g of groups.values())
        if (g && g.email === norm(e.email)) {
          g.history.push({ status: e.status, at: e.history_at,
            source: e.source });
          if (e.status === "resent") g.resent_count += 1;
        }
      continue;
    }
    const key = groupFor(e);
    let g = groups.get(key);
    if (!g) {
      g = { ...e, email: norm(e.email), history: [],
        first_invited_at: e.sent_at || e.created_at || null,
        last_activity_at: e.history_at || null, sources: [] };
      groups.set(key, g);
    }
    g.history.push({ status: e.status, at: e.history_at,
      source: e.source });
    if (!g.sources.includes(e.source)) g.sources.push(e.source);
    if ((STATUS_RANK[e.status] || 0) >= (STATUS_RANK[g.status] || 0))
      g.status = e.status;
    if (e.id && !g.id) g.id = e.id;
    g.name ||= e.name; g.company_name ||= e.company_name;
    g.province ||= e.province;
    g.sent_by_name ||= e.sent_by_name;
    g.sent_by_email ||= e.sent_by_email;
    g.sent_by_role ||= e.sent_by_role;
    g.is_referral = g.is_referral || e.is_referral;
    g.referrer_province ||= e.referrer_province;
    g.claimed_at ||= e.claimed_at;
    g.expires_at = e.expires_at || g.expires_at;
    g.resent_count = Math.max(g.resent_count || 0, e.resent_count || 0);
    const at = e.sent_at || e.created_at;
    if (at && (!g.first_invited_at || at < g.first_invited_at) &&
        e.source !== "account") g.first_invited_at = at;
    if (e.history_at && (!g.last_activity_at ||
        e.history_at > g.last_activity_at))
      g.last_activity_at = e.history_at;
    // A pending record with a live token is resendable; expired
    // historical sightings without one are not.
    if (e.source === "invite" &&
        (e.status === "pending" || e.status === "expired"))
      g.resendable = true;
  }
  let rows = [...groups.values()].filter(Boolean).map((g) => ({
    ...g,
    sent_at: g.first_invited_at || g.sent_at || g.created_at || null,
    status: g.status === "joined" ? "accepted" : g.status,
    account_exists: accountByEmail.has(g.email),
    // Residue (historical/accepted invite whose account was later
    // deleted) must be removable, not stranded as Sent/Accepted.
    removable: !accountByEmail.has(g.email) &&
      !g.sources.includes("province_desk"),
    joined_without_record: g.sources.length === 1 &&
      g.sources[0] === "account",
  }));
  // Hide removed/cancelled invites from the default list + counts.
  // A later re-invite (invite activity after the removal) or an
  // accepted/joined account brings the person back.
  rows = rows.filter((r) => {
    const gone = removals.filter((x) => x.email === r.email &&
      (!x.roles.length || x.roles.includes(r.role)));
    if (!gone.length) return true;
    const removedAt = gone.map((x) => x.at).sort().pop();
    if (r.status === "accepted" && r.account_exists) return true;
    const reinvited = (r.history || []).some((h) => h.at &&
      h.at > removedAt &&
      ["pending", "expired", "sent", "resent", "link_copied"]
        .includes(h.status));
    return reinvited;
  });
  rows.sort((a, b) => String(b.last_activity_at || b.sent_at || "")
    .localeCompare(String(a.last_activity_at || a.sent_at || "")));

  if (!scope.all) {
    const deskEmail = norm(user.email);
    rows = rows.filter((r) =>
      r.province === scope.province ||
      r.referrer_province === scope.province ||
      norm(r.sent_by_email) === deskEmail);
  }
  const counts = { total: rows.length,
    pending: rows.filter((r) => r.status === "pending").length,
    accepted: rows.filter((r) => r.status === "accepted").length,
    expired: rows.filter((r) => r.status === "expired").length,
    sent: rows.filter((r) => r.status === "sent").length,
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
      case "referral_remove": return await referralRemove(req, res, user);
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
