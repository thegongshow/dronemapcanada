// Provider onboarding visibility + new-provider alerts.
//
// Why this exists: the public catalogue (and therefore the Admin
// Providers list built from it) only contains verified, non-suspended
// providers. A person who signs up and starts reviewer onboarding —
// or creates a profile but has not verified / linked Stripe yet —
// was invisible to admins. This module gives platform admins (all
// provinces) and provincial admins (own province) a server-scoped
// list of every incomplete provider, plus one-time email alerts when
// someone starts onboarding or creates a profile.
//
// Intent records live in public.provider_onboarding (migration
// 2026-12-16-provider-onboarding.sql). Everything degrades gracefully
// before that migration runs: profile-based incompleteness still
// lists, and profile-created alerts still fire (recent-profile guard).
import { db } from "./_lib.js";
import { promoteToProvider, pendingInviteFor, inviteExpired }
  from "./_invites.js";
import { sendEmail, newProviderAlertEmail, adminEmail } from "./_email.js";
import { refreshOnboardingStatus } from "./_connect.js";

export const PROVINCES = ["BC","AB","SK","MB","ON","QC","NB","NS","PE","NL","YT","NT","NU"];
const safe = (q) => db(q).catch((e) => {
  console.warn("onboarding query skipped", e.message); return null; });

// Who may see the onboarding list, and for which provinces.
// Platform admin: all. Province desk identity (bc@/on@) or a desk
// viewer carrying province_admin_code (Scott's personal login):
// own province only. Everyone else: nothing.
export async function onboardingScope(user) {
  const [me] = await db(
    `profiles?id=eq.${user.id}&select=role,province_admin_code,email`)
    .catch(() => []);
  if (!me) return null;
  if (me.role === "platform_admin") return { all: true, province: null };
  const code = PROVINCES.includes(me.province_admin_code)
    ? me.province_admin_code : null;
  if (!code) return null;
  if (me.role === "province_admin") {
    const [desk] = await db(
      `provinces?code=eq.${code}&select=admin_email`).catch(() => []);
    if ((desk?.admin_email || "").toLowerCase() !==
        String(user.email || "").toLowerCase()) return null;
    return { all: false, province: code };
  }
  // Desk viewer (provider with a province code, e.g. Scott viewing ON).
  return { all: false, province: code };
}

// Certificate step is satisfied by number+PDF on file OR by admin
// verification: a verified provider (e.g. Raghav, published/bookable)
// was credential-checked by the platform admin, so listing them as
// onboarding-incomplete for certificate while their services are
// live/bookable is contradictory. Unverified providers still need
// number+PDF before verification/listings.
export function certificateComplete(row) {
  return Boolean(row?.verified ||
    (row?.pilot_certificate_number && row?.pilot_certificate_path) ||
    row?.certificate_complete);
}
export function missingFor(row) {
  const missing = [];
  if (!row.has_profile) missing.push("profile");
  if (row.has_profile && !row.claimed) missing.push("claim");
  if (row.has_profile && row.claimed && !certificateComplete(row))
    missing.push("certificate");
  if (row.has_profile && !row.verified) missing.push("verify");
  if (row.suspended) missing.push("suspended");
  if (row.has_profile && !row.services_total) missing.push("services");
  else if (row.has_profile && row.verified && !row.services_active) missing.push("services_active");
  // Availability is a counted checklist step and bookable requires
  // it; Admin completeness must agree or providers look done while
  // candidates still cannot book them.
  if (row.has_profile && row.claimed && !row.availability_set)
    missing.push("availability");
  if (!row.stripe_complete) missing.push("stripe");
  if (row.charge_taxes && (!row.legal_name || !row.tax_number))
    missing.push("tax");
  return missing;
}

// Deep link to the exact next step, so admin reminders land the
// provider on the right tab instead of a generic page.
export function nextStepPath(row) {
  const missing = row.missing || missingFor(row);
  if (row.kind === "invite") return "/register";
  if (missing.includes("profile") || missing.includes("claim"))
    return "/onboarding";
  if (missing.includes("certificate")) return "/provider?tab=profile&focus=cert";
  if (missing.includes("services") || missing.includes("services_active"))
    return "/provider?tab=services";
  if (missing.includes("availability")) return "/provider?tab=availability";
  if (missing.includes("stripe")) return "/provider?tab=overview&focus=payout";
  if (missing.includes("tax")) return "/provider?tab=profile";
  return "/provider";
}
const stuckDays = (since) => {
  const t = Date.parse(since || "");
  return Number.isFinite(t)
    ? Math.max(0, Math.floor((Date.now() - t) / 864e5)) : null;
};

// Who owns the next action, so Admin can tell user delay from
// admin delay from dead invites at a glance.
export function onboardingOwner(row) {
  const missing = row.missing || missingFor(row);
  if (row.kind === "invite") return "invite_not_joined";
  if (missing.length && missing.every((m) => m === "verify"))
    return "awaiting_admin";
  if (missing.includes("verify") &&
      missing.every((m) => ["verify", "services_active"].includes(m)))
    return "awaiting_admin";
  return "user_action";
}

// Targeted reminder recipients: only people with a step they can
// act on now. Invite-not-joined and awaiting-admin rows are excluded,
// duplicates collapse by email, suspended rows are left to support,
// and Scott's accounts are excluded from bulk nudges per Robin.
const REMINDER_ORDER = ["profile","claim","certificate","services",
  "services_active","availability","stripe","tax"];
export function reminderRecipients(rows) {
  const byEmail = new Map();
  for (const row of rows || []) {
    const email = String(row?.email || "").trim().toLowerCase();
    const name = String(row?.name || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) continue;
    if ((row.owner || onboardingOwner(row)) !== "user_action") continue;
    if (row.suspended || row.missing?.includes("suspended")) continue;
    if (["sstren@gmail.com","on@dronemapcanada.ca",
      "strenaviationservices@gmail.com"].includes(email) ||
      name === "scott stren") continue;
    const missing = REMINDER_ORDER.filter((m) => row.missing?.includes(m));
    if (!missing.length) continue;
    const candidate = { ...row, email, missing,
      primary_missing: missing[0], next_path: nextStepPath({ ...row, missing }) };
    const existing = byEmail.get(email);
    if (!existing || missing.length > existing.missing.length)
      byEmail.set(email, candidate);
  }
  return [...byEmail.values()].sort((a,b) =>
    REMINDER_ORDER.indexOf(a.primary_missing) -
    REMINDER_ORDER.indexOf(b.primary_missing) ||
    String(a.email).localeCompare(String(b.email)));
}

// Unified incomplete-provider list. Complete = claimed + verified +
// not suspended + certificate + at least one active service +
// availability set + Stripe complete (+ tax details if charging).
export async function listProviderOnboarding(scope) {
  const providerCols = "id,user_id,invited_email,display_name,city,province,verified,suspended,charge_taxes,legal_name,tax_number,pilot_certificate,roc_a_examiner,avatar_url,availability,created_at";
  const [providersRaw, profiles, services, accounts, intents, invites,
    auditInvites] =
    await Promise.all([
      safe(`provider_profiles?select=${providerCols},pilot_certificate_number,pilot_certificate_path&order=created_at.desc`)
        .then((r) => r || safe(`provider_profiles?select=${providerCols}&order=created_at.desc`)),
      safe("profiles?select=id,email,display_name,role,province_admin_code,created_at&order=created_at.desc"),
      safe("services?select=id,provider_id,is_active"),
      safe("provider_payout_accounts?select=user_id,stripe_account_id,stripe_onboarding_complete"),
      safe("provider_onboarding?select=user_id,province,source,started_at,profile_created_at,alerted_at,created_alerted_at&order=started_at.desc"),
      safe("role_invites?select=id,email,role,province,display_name,company_name,provider_id,invited_by,claimed_at,expires_at,sent_at,resent_count,created_at&order=created_at.desc"),
      // Historical provider invites from before invite records
      // existed, so early invitees are not missing here either.
      safe("admin_audit_log?or=(action.eq.invite_provider," +
        "action.eq.referral_invite_provider,action.eq.admin_add_provider," +
        "action.eq.admin_remove_invite,action.eq.referral_remove)" +
        "&select=created_at,actor_email,province,action,target,details" +
        "&order=created_at.asc&limit=1000"),
    ]);
  const providers = providersRaw;
  // Self-heal legacy reviewer signups (e.g. started onboarding before
  // promotion-on-start shipped): an onboarding intent, provider
  // profile, or provider invite means Reviewer/provider, never
  // Pilot/candidate. Correct the stored role, not just the label.
  const reviewerIntentIds = new Set((intents || []).map((x) => x.user_id));
  for (const x of providers || []) if (x.user_id) reviewerIntentIds.add(x.user_id);
  const providerInviteEmails = new Set((invites || [])
    .filter((x) => x.role === "provider")
    .map((x) => String(x.email || "").toLowerCase()));
  await Promise.all((profiles || [])
    .filter((x) => x.role === "candidate" &&
      (reviewerIntentIds.has(x.id) ||
       providerInviteEmails.has(String(x.email || "").toLowerCase())))
    .map(async (x) => {
      if (await promoteToProvider(x.id, x.role).catch(() => false))
        x.role = "provider";
    }));
  const profileById = new Map((profiles || []).map((x) => [x.id, x]));
  const providerNameByUser = new Map((providers || [])
    .filter((x) => x.user_id)
    .map((x) => [x.user_id, x.display_name]));
  const senderName = (uid) => uid
    ? (providerNameByUser.get(uid) ||
       profileById.get(uid)?.display_name ||
       profileById.get(uid)?.email || null) : null;
  // Latest invite per email (any status) -> who referred/invited them.
  const inviteByEmail = new Map();
  for (const inv of invites || []) {
    const key = String(inv.email || "").toLowerCase();
    if (key && !inviteByEmail.has(key)) inviteByEmail.set(key, inv);
  }
  const referredByFor = (email) => {
    const inv = email ? inviteByEmail.get(String(email).toLowerCase())
      : null;
    return inv?.invited_by ? senderName(inv.invited_by) : null;
  };
  // Refresh Stripe capability before deriving missing steps. The
  // cached flag can lag hosted onboarding/webhooks, which made a
  // linked provider (Robin/admin) look Stripe-incomplete in Admin
  // onboarding while payout/Admin Stripe views refreshed live.
  // Dedupe shared Stripe accounts; skip Scott's accounts per Robin.
  const scottUserIds = new Set((profiles || [])
    .filter((x) => ["sstren@gmail.com", "on@dronemapcanada.ca",
      "strenaviationservices@gmail.com"].includes(
        String(x.email || "").toLowerCase()) ||
      String(x.display_name || "").trim().toLowerCase() === "scott stren")
    .map((x) => x.id));
  const refreshedByStripeId = new Map();
  await Promise.all((accounts || [])
    .filter((x) => x.stripe_account_id && !scottUserIds.has(x.user_id))
    .map(async (acct) => {
      if (!refreshedByStripeId.has(acct.stripe_account_id))
        refreshedByStripeId.set(acct.stripe_account_id,
          refreshOnboardingStatus(acct).catch(() => acct));
      const refreshed = await refreshedByStripeId.get(acct.stripe_account_id);
      acct.stripe_onboarding_complete =
        Boolean(refreshed?.stripe_onboarding_complete);
    }));
  const acctByUser = new Map((accounts || []).map((x) => [x.user_id, x]));
  const svcByProvider = new Map();
  for (const s of services || []) {
    const cur = svcByProvider.get(s.provider_id) || { total: 0, active: 0 };
    cur.total += 1; if (s.is_active !== false) cur.active += 1;
    svcByProvider.set(s.provider_id, cur);
  }
  const rows = [];
  const profileUserIds = new Set();
  for (const p of providers || []) {
    if (p.user_id) profileUserIds.add(p.user_id);
    const prof = p.user_id ? profileById.get(p.user_id) : null;
    const acct = p.user_id ? acctByUser.get(p.user_id) : null;
    const svc = svcByProvider.get(p.id) || { total: 0, active: 0 };
    const row = {
      kind: "profile", provider_id: p.id, user_id: p.user_id || null,
      name: p.display_name || prof?.display_name || "Reviewer",
      email: prof?.email || p.invited_email || null,
      city: p.city || null, province: p.province || null,
      role: prof?.role || null,
      has_profile: true, claimed: Boolean(p.user_id),
      verified: Boolean(p.verified), suspended: Boolean(p.suspended),
      services_total: svc.total, services_active: svc.active,
      availability_set: Array.isArray(p.availability) && p.availability.length > 0,
      stripe_linked: Boolean(acct?.stripe_account_id),
      stripe_complete: Boolean(acct?.stripe_onboarding_complete),
      charge_taxes: Boolean(p.charge_taxes),
      legal_name: p.legal_name || null,
      tax_number: p.tax_number ? "on file" : null,
      pilot_certificate: p.pilot_certificate || null,
      certificate_complete: certificateComplete(p),
      certificate_on_file: Boolean(p.pilot_certificate_number &&
        p.pilot_certificate_path),
      type_mismatch: Boolean(prof && prof.role === "candidate"),
      avatar_url: p.avatar_url || null,
      referred_by_name: referredByFor(prof?.email || p.invited_email),
      started_at: p.created_at || null, created_at: p.created_at || null,
    };
    row.missing = missingFor(row);
    row.complete = row.missing.length === 0;
    row.next_path = nextStepPath(row);
    row.stuck_days = stuckDays(row.started_at);
    rows.push(row);
  }
  // Accounts that started onboarding (intent record) or hold the
  // provider role but have no profile yet — e.g. signed up, opened
  // Become a reviewer / My Dashboard, never submitted the form.
  const intentByUser = new Map((intents || []).map((x) => [x.user_id, x]));
  const seen = new Set();
  const addAccountRow = (prof, intent) => {
    if (!prof || seen.has(prof.id) || profileUserIds.has(prof.id)) return;
    if (prof.role === "platform_admin" || prof.role === "province_admin")
      return;
    seen.add(prof.id);
    const acct = acctByUser.get(prof.id);
    const row = {
      kind: "account", provider_id: null, user_id: prof.id,
      name: prof.display_name || prof.email || "New account",
      email: prof.email || null, city: null,
      province: intent?.province || null, role: prof.role || "candidate",
      has_profile: false, claimed: true, verified: false,
      suspended: false, services_total: 0, services_active: 0,
      stripe_linked: Boolean(acct?.stripe_account_id),
      stripe_complete: Boolean(acct?.stripe_onboarding_complete),
      charge_taxes: false, legal_name: null, tax_number: null,
      pilot_certificate: null, certificate_complete: false,
      type_mismatch: false, avatar_url: null,
      referred_by_name: referredByFor(prof.email),
      source: intent?.source || "provider_role",
      started_at: intent?.started_at || prof.created_at || null,
      created_at: prof.created_at || null,
    };
    row.missing = missingFor(row);
    row.complete = false;
    row.next_path = nextStepPath(row);
    row.stuck_days = stuckDays(row.started_at);
    rows.push(row);
  };
  for (const intent of intents || [])
    addAccountRow(profileById.get(intent.user_id), intent);
  for (const prof of profiles || [])
    if (prof.role === "provider") addAccountRow(prof, intentByUser.get(prof.id));

  // Invited but not signed up yet: pending provider invites with no
  // account and no pre-created profile row (those already show as
  // profile rows). This was a blind spot — no invite record existed.
  const accountEmails = new Set((profiles || []).map((x) =>
    String(x.email || "").toLowerCase()));
  const invitedProfileEmails = new Set((providers || [])
    .filter((x) => !x.user_id && x.invited_email)
    .map((x) => String(x.invited_email).toLowerCase()));
  const profileByEmail = new Map((profiles || []).map((x) =>
    [String(x.email || "").toLowerCase(), x]));
  // Latest manual invite removal per email: removed invites stay
  // out of onboarding (and its counts) unless re-invited later.
  const removedInviteAt = new Map();
  for (const a of auditInvites || []) {
    if (a.action !== "admin_remove_invite" &&
        a.action !== "referral_remove") continue;
    const email = String(a.target || "").trim().toLowerCase();
    if (!email.includes("@") || !a.created_at) continue;
    if (!removedInviteAt.has(email) ||
        a.created_at > removedInviteAt.get(email))
      removedInviteAt.set(email, a.created_at);
  }
  for (const inv of invites || []) {
    if (inv.role !== "provider" || inv.claimed_at) continue;
    const email = String(inv.email || "").toLowerCase();
    const removedAt = removedInviteAt.get(email);
    if (removedAt && removedAt >=
        String(inv.sent_at || inv.created_at || "")) continue;
    const acct = profileByEmail.get(email);
    if (acct && !profileUserIds.has(acct.id))
      addAccountRow(acct, intentByUser.get(acct.id) ||
        { province: inv.province, source: "invite",
          started_at: inv.sent_at || inv.created_at });
    if (accountEmails.has(email) || invitedProfileEmails.has(email))
      continue;
    const row = {
      kind: "invite", provider_id: inv.provider_id || null, user_id: null,
      invite_id: inv.id, resendable: true,
      name: inv.display_name || inv.company_name || email,
      email, city: null, province: inv.province || null,
      role: "provider", invite_role: inv.role,
      has_profile: false, claimed: false, verified: false,
      suspended: false, services_total: 0, services_active: 0,
      stripe_linked: false, stripe_complete: false,
      charge_taxes: false, legal_name: null, tax_number: null,
      pilot_certificate: null, certificate_complete: false,
      type_mismatch: false, avatar_url: null, source: "invite",
      invite_sent_at: inv.sent_at || inv.created_at || null,
      invite_expires_at: inv.expires_at || null,
      invite_expired: inviteExpired(inv),
      resent_count: inv.resent_count || 0,
      referred_by_name: senderName(inv.invited_by),
      started_at: inv.sent_at || inv.created_at || null,
      created_at: inv.created_at || null,
    };
    row.missing = ["profile", "certificate", "verify", "services", "availability", "stripe"];
    row.complete = false;
    row.next_path = "/register";
    row.stuck_days = stuckDays(row.started_at);
    rows.push(row);
  }

  // Historical invitees with no account, no pre-created profile,
  // and no invite record (invited before records existed).
  const knownInviteEmails = new Set(rows.map((r) =>
    String(r.email || "").toLowerCase()));
  for (const a of auditInvites || []) {
    if (a.action === "admin_remove_invite" ||
        a.action === "referral_remove") continue;
    const email = String(a.target || "").trim().toLowerCase();
    const removedAt = removedInviteAt.get(email);
    if (removedAt && removedAt >= String(a.created_at || ""))
      continue;
    if (!email.includes("@") || knownInviteEmails.has(email) ||
        accountEmails.has(email) || invitedProfileEmails.has(email))
      continue;
    knownInviteEmails.add(email);
    rows.push({
      kind: "invite", provider_id: null, user_id: null,
      invite_id: null, resendable: false, historical: true,
      name: (a.details || "").split(" / ")[0].split(",")[0] || email,
      email, city: null, province: a.province || null,
      role: "provider", invite_role: "provider",
      has_profile: false, claimed: false, verified: false,
      suspended: false, services_total: 0, services_active: 0,
      stripe_linked: false, stripe_complete: false,
      charge_taxes: false, legal_name: null, tax_number: null,
      pilot_certificate: null, certificate_complete: false,
      type_mismatch: false, avatar_url: null, source: "audit",
      invite_sent_at: a.created_at, invite_expires_at: null,
      invite_expired: true, resent_count: 0,
      referred_by_name: a.action === "referral_invite_provider"
        ? a.actor_email : null,
      started_at: a.created_at, created_at: a.created_at,
      missing: ["profile", "certificate", "verify", "services", "availability", "stripe"],
      complete: false, next_path: "/register",
      stuck_days: stuckDays(a.created_at),
    });
  }

  for (const r of rows) r.owner = onboardingOwner(r);
  const scoped = scope.all ? rows
    : rows.filter((r) => r.province === scope.province);
  const incomplete = scoped.filter((r) => !r.complete)
    .sort((a, b) => String(b.started_at || "").localeCompare(
      String(a.started_at || "")));
  return {
    scope: scope.all ? "all" : scope.province,
    intent_tracking: intents !== null,
    counts: {
      incomplete: incomplete.length,
      no_profile: incomplete.filter((r) => !r.has_profile).length,
      unverified: incomplete.filter((r) => r.has_profile && !r.verified).length,
      no_stripe: incomplete.filter((r) => !r.stripe_complete).length,
      invited: incomplete.filter((r) => r.kind === "invite").length,
      historical_invites: incomplete.filter((r) => r.historical).length,
      awaiting_admin: incomplete.filter((r) => r.owner === "awaiting_admin").length,
      user_action: incomplete.filter((r) => r.owner === "user_action").length,
      invite_not_joined: incomplete.filter((r) => r.owner === "invite_not_joined").length,
      no_availability: incomplete.filter((r) => r.missing?.includes("availability")).length,
      no_certificate: incomplete.filter((r) => r.missing?.includes("certificate")).length,
      stuck_7d: incomplete.filter((r) => (r.stuck_days ?? 0) >= 7).length,
      by_missing: Object.fromEntries([...new Set(incomplete.flatMap((r) => r.missing || []))]
        .map((m) => [m, incomplete.filter((r) => r.missing?.includes(m)).length])),
      invite_tracking: invites !== null,
      total_providers: scoped.filter((r) => r.has_profile).length,
    },
    incomplete,
  };
}

// Alert recipients: platform admin always; the province desk holder
// (provinces.admin_email, forwarding to their inbox) when the
// province is known. Deduped; never the new provider themselves.
async function alertRecipients(province, excludeEmail) {
  const out = new Set([adminEmail().toLowerCase()]);
  if (province && PROVINCES.includes(province)) {
    const [row] = await db(
      `provinces?code=eq.${province}&select=admin_email`).catch(() => []);
    if (row?.admin_email) out.add(row.admin_email.toLowerCase());
  }
  out.delete(String(excludeEmail || "").toLowerCase());
  return [...out];
}

export async function alertNewProvider({ stage, name, email, city,
  province, missing }) {
  const recipients = await alertRecipients(province, email);
  const results = [];
  for (const to of recipients)
    results.push(await sendEmail({ to, ...newProviderAlertEmail({
      stage, name, email, city, province, missing }) }));
  return { recipients, sent: results.filter((r) => r.sent).length };
}

// Record that a signed-in account started reviewer onboarding.
// First start (per account) alerts admin + province desk once.
export async function startProviderOnboarding(user, { province, source } = {}) {
  const code = PROVINCES.includes(province) ? province : null;
  const [existingProfile] = await db(
    `provider_profiles?user_id=eq.${user.id}&select=id`).catch(() => []);
  if (existingProfile) return { started: false, has_profile: true };
  const [me] = await db(
    `profiles?id=eq.${user.id}&select=display_name,role`).catch(() => []);
  if (me?.role === "platform_admin" || me?.role === "province_admin")
    return { started: false, admin: true };
  // Joining as a reviewer sets the account type immediately, not
  // only once a profile exists. Customer accounts stay candidate.
  if (me?.role === "candidate")
    await promoteToProvider(user.id, me.role).catch(() => {});
  let first = false, tracked = true;
  const [intent] = await db(
    `provider_onboarding?user_id=eq.${user.id}&select=user_id,province,alerted_at`)
    .catch(() => { tracked = false; return []; });
  if (tracked && !intent) {
    try {
      await db("provider_onboarding", { method: "POST", body: {
        user_id: user.id, province: code,
        source: String(source || "onboarding").slice(0, 40),
        alerted_at: new Date().toISOString() } });
      first = true;
    } catch (e) { tracked = false; console.warn("intent insert skipped", e.message); }
  } else if (tracked && intent && code && !intent.province) {
    await db(`provider_onboarding?user_id=eq.${user.id}`,
      { method: "PATCH", body: { province: code } }).catch(() => {});
  }
  let alert = null;
  if (first) {
    alert = await alertNewProvider({ stage: "started",
      name: me?.display_name || user.email, email: user.email,
      province: code, missing: ["profile", "verify", "stripe"] })
      .catch((e) => { console.warn("new provider alert failed", e); return null; });
  }
  return { started: true, first, tracked, alerted: alert?.sent || 0 };
}

// Called right after a provider profile is created (self onboarding)
// or claimed. Alerts once per account when intent tracking exists;
// otherwise only for profiles created in the last 15 minutes, so
// repeat calls cannot spam admins.
export async function providerProfileCreated(user, { providerId } = {}) {
  const [provider] = providerId
    ? await db(`provider_profiles?id=eq.${providerId}&select=*`).catch(() => [])
    : await db(`provider_profiles?user_id=eq.${user.id}&select=*`).catch(() => []);
  if (!provider || provider.user_id !== user.id)
    return { alerted: 0, reason: "no_own_profile" };
  // Owning a reviewer profile means reviewer account type — this
  // was the missing promotion for self-serve onboarding.
  const [me] = await db(`profiles?id=eq.${user.id}&select=role`)
    .catch(() => []);
  if (me?.role === "candidate")
    await promoteToProvider(user.id, me.role).catch(() => {});
  let shouldAlert = false, tracked = true;
  const [intent] = await db(
    `provider_onboarding?user_id=eq.${user.id}&select=user_id,created_alerted_at`)
    .catch(() => { tracked = false; return []; });
  if (tracked) {
    if (!intent) {
      await db("provider_onboarding", { method: "POST", body: {
        user_id: user.id, province: provider.province || null,
        source: "profile_created",
        profile_created_at: new Date().toISOString(),
        created_alerted_at: new Date().toISOString() } }).catch(() => {});
      shouldAlert = true;
    } else if (!intent.created_alerted_at) {
      await db(`provider_onboarding?user_id=eq.${user.id}`,
        { method: "PATCH", body: {
          province: provider.province || null,
          profile_created_at: new Date().toISOString(),
          created_alerted_at: new Date().toISOString() } }).catch(() => {});
      shouldAlert = true;
    }
  } else {
    const created = Date.parse(provider.created_at || "");
    shouldAlert = Number.isFinite(created) &&
      Date.now() - created < 15 * 60 * 1000;
  }
  if (!shouldAlert) return { alerted: 0, tracked, reason: "already_alerted" };
  const acctRows = await db(
    `provider_payout_accounts?user_id=eq.${user.id}&select=stripe_onboarding_complete`)
    .catch(() => []);
  const missing = ["verify"];
  if (!acctRows?.[0]?.stripe_onboarding_complete) missing.push("stripe");
  const alert = await alertNewProvider({ stage: "profile_created",
    name: provider.display_name, email: user.email,
    city: provider.city, province: provider.province, missing })
    .catch((e) => { console.warn("new provider alert failed", e); return null; });
  return { alerted: alert?.sent || 0, tracked };
}

// Guided-checklist truth for the signed-in provider: six counted
// steps (account, profile, certificate, services, availability,
// payouts) plus verification/bookable state. Server-driven so the
// checklist resumes correctly on any device — no localStorage.
export async function myOnboardingStatus(user) {
  const email = String(user.email || "").toLowerCase();
  const [profile] = await db(
    `profiles?id=eq.${user.id}&select=role,display_name,province_admin_code`)
    .catch(() => []);
  let [provider] = await db(
    "provider_profiles?user_id=eq." + user.id +
    "&select=id,display_name,city,province,verified,suspended,availability,pilot_certificate_number,pilot_certificate_path")
    .catch(() => []);
  if (!provider) {
    [provider] = await db(
      `provider_profiles?user_id=eq.${user.id}&select=id,display_name,city,province,verified,suspended,availability`)
      .catch(() => []);
  }
  const [intent] = await db(
    `provider_onboarding?user_id=eq.${user.id}&select=province,source,started_at,availability_confirmed_at`)
    .catch(() => []);
  const pending = await pendingInviteFor(email).catch(() => null);
  const role = profile?.role || "candidate";
  const isProviderPath = role === "provider" || Boolean(provider) ||
    Boolean(intent) || pending?.role === "provider";
  const services = provider ? await db(
    `services?provider_id=eq.${provider.id}&select=id,is_active`)
    .catch(() => []) : [];
  const [acctRow] = await db(
    `provider_payout_accounts?user_id=eq.${user.id}&select=user_id,stripe_account_id,stripe_onboarding_complete`)
    .catch(() => []);
  // Checklist must agree with payout panel/Admin: refresh the live
  // Stripe capability instead of trusting a possibly stale cached
  // flag. Unknown Stripe shape/outage preserves the cached value.
  const acct = acctRow?.stripe_account_id
    ? await refreshOnboardingStatus(acctRow).catch(() => acctRow)
    : acctRow;
  const avail = Array.isArray(provider?.availability)
    ? provider.availability : [];
  const steps = [
    { key: "account", done: true, path: "/account" },
    { key: "profile", done: Boolean(provider),
      path: "/onboarding?focus=profile" },
    { key: "certificate",
      done: certificateComplete(provider),
      path: "/provider?tab=profile&focus=cert" },
    { key: "services",
      // At least ONE service completes this step. Services added
      // before verification start inactive and activate on verify,
      // so requiring an active one would trap new providers here.
      done: (services || []).length >= 1,
      path: "/provider?tab=services" },
    { key: "availability",
      // No days set is never done, even if an old confirmation stamp
      // survives from before the days were cleared.
      done: avail.length > 0,
      preset: avail.length > 0,
      path: "/provider?tab=availability" },
    { key: "payouts", done: Boolean(acct?.stripe_onboarding_complete),
      path: "/provider?tab=overview&focus=payout" },
  ];
  const next = steps.find((x) => !x.done) || null;
  const verified = Boolean(provider?.verified);
  return {
    is_provider_path: isProviderPath, role,
    name: profile?.display_name || provider?.display_name || null,
    province: provider?.province || pending?.province ||
      intent?.province || profile?.province_admin_code || null,
    provider_id: provider?.id || null,
    certificate_number_saved: Boolean(provider?.pilot_certificate_number),
    certificate_pdf_saved: Boolean(provider?.pilot_certificate_path),
    payouts_linked: Boolean(acct?.stripe_account_id),
    verified, suspended: Boolean(provider?.suspended),
    // Stripe-last: a verified provider with services + availability
    // is live/bookable before Stripe. Checkout holds funds in escrow
    // and payout release (api/_release.js) is what requires Stripe.
    payout_ready: Boolean(acct?.stripe_onboarding_complete),
    bookable: Boolean(provider && verified && !provider.suspended &&
      steps.filter((x) => x.key !== "payouts").every((x) => x.done)),
    steps, total_steps: steps.length,
    current_step: next ? steps.indexOf(next) + 1 : steps.length,
    next_step: next ? { key: next.key, path: next.path } : null,
    pending_invite: pending ? { role: pending.role,
      province: pending.province || null,
      expired: inviteExpired(pending) } : null,
  };
}

// One-tap availability confirmation. Degrades before the migration
// (availability_confirmed_at missing): reports migration_pending
// and the UI sends them to the Availability tab to review/save.
export async function confirmAvailability(user) {
  // Confirming with no days set must not complete the step.
  const [prov] = await db(
    `provider_profiles?user_id=eq.${user.id}&select=availability`)
    .catch(() => []);
  if (!Array.isArray(prov?.availability) || !prov.availability.length)
    return { ok: false,
      message: "Choose at least one available day first — open Availability, tick your days, and save." };
  const now = new Date().toISOString();
  const [intent] = await db(
    `provider_onboarding?user_id=eq.${user.id}&select=user_id`)
    .catch(() => []);
  try {
    if (intent) {
      await db(`provider_onboarding?user_id=eq.${user.id}`,
        { method: "PATCH", body: { availability_confirmed_at: now } });
    } else {
      const [provider] = await db(
        `provider_profiles?user_id=eq.${user.id}&select=province`)
        .catch(() => []);
      await db("provider_onboarding", { method: "POST", body: {
        user_id: user.id, province: provider?.province || null,
        source: "checklist", availability_confirmed_at: now } });
    }
    return { ok: true, confirmed_at: now };
  } catch (e) {
    console.warn("availability confirm skipped", e.message);
    return { ok: false, migration_pending: true,
      message: "Availability confirmation is being installed — please review your days in My Dashboard → Availability and save." };
  }
}

export function validAvailability(input){
  if(!Array.isArray(input)||input.length>7)return null;
  const seen=new Set(),out=[];
  for(const x of input){const day=Number(x?.day),start=String(x?.start||""),end=String(x?.end||"");
    if(!Number.isInteger(day)||day<0||day>6||seen.has(day)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(start)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(end)||end<=start)return null;
    seen.add(day);out.push({day,start,end});}
  return out.sort((a,b)=>a.day-b.day);
}
// Atomic server save: persist hours + confirm onboarding in one awaited
// call. Old flow updated via browser RLS (silent 0-row possible), then
// fire-and-forget confirm raced checklist reload -> step stayed open.
export async function saveAvailability(user,input){
  const chosen=validAvailability(input);
  if(!chosen)return {ok:false,message:"Enter valid start and end times, with end after start."};
  const [provider]=await db(`provider_profiles?user_id=eq.${user.id}&select=id,province`);
  if(!provider)return {ok:false,message:"Create your reviewer profile first."};
  const updated=await db(`provider_profiles?id=eq.${provider.id}&user_id=eq.${user.id}&select=id,availability`,
    {method:"PATCH",body:{availability:chosen},prefer:"return=representation"});
  if(!updated?.length)throw new Error("availability update matched no provider row");
  const now=new Date().toISOString();
  // The hours above are already saved. The onboarding-confirmation
  // stamp is secondary: its failure (e.g. migration not run) must
  // not turn a saved availability into a 500, and clearing every
  // day must clear the confirmation so the step reopens.
  let confirmWarning=null;
  try{
    const [intent]=await db(`provider_onboarding?user_id=eq.${user.id}&select=user_id`).catch(()=>[]);
    if(intent)await db(`provider_onboarding?user_id=eq.${user.id}`,
      {method:"PATCH",body:{availability_confirmed_at:chosen.length?now:null}});
    else if(chosen.length)await db("provider_onboarding",{method:"POST",body:{user_id:user.id,
      province:provider.province||null,source:"availability_save",availability_confirmed_at:now}});
  }catch(e){
    console.warn("availability confirm stamp skipped",e.message);
    confirmWarning="Your hours are saved. The setup checklist may take a moment to catch up.";
  }
  return {ok:true,availability:chosen,confirmed_at:chosen.length?now:null,
    ...(confirmWarning?{warning:confirmWarning}:{}),
    onboarding:await myOnboardingStatus(user)};
}
