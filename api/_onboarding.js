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
import { sendEmail, newProviderAlertEmail, adminEmail } from "./_email.js";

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

function missingFor(row) {
  const missing = [];
  if (!row.has_profile) missing.push("profile");
  if (row.has_profile && !row.claimed) missing.push("claim");
  if (row.has_profile && !row.verified) missing.push("verify");
  if (row.suspended) missing.push("suspended");
  if (row.has_profile && !row.services_total) missing.push("services");
  else if (row.has_profile && !row.services_active) missing.push("services_active");
  if (!row.stripe_complete) missing.push("stripe");
  if (row.charge_taxes && (!row.legal_name || !row.tax_number))
    missing.push("tax");
  return missing;
}

// Unified incomplete-provider list. Complete = claimed + verified +
// not suspended + at least one active service + Stripe complete.
export async function listProviderOnboarding(scope) {
  const [providers, profiles, services, accounts, intents] =
    await Promise.all([
      safe("provider_profiles?select=id,user_id,invited_email,display_name,city,province,verified,suspended,charge_taxes,legal_name,tax_number,pilot_certificate,roc_a_examiner,avatar_url,created_at&order=created_at.desc"),
      safe("profiles?select=id,email,display_name,role,province_admin_code,created_at&order=created_at.desc"),
      safe("services?select=id,provider_id,is_active"),
      safe("provider_payout_accounts?select=user_id,stripe_account_id,stripe_onboarding_complete"),
      safe("provider_onboarding?select=user_id,province,source,started_at,profile_created_at,alerted_at,created_alerted_at&order=started_at.desc"),
    ]);
  const profileById = new Map((profiles || []).map((x) => [x.id, x]));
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
      stripe_linked: Boolean(acct?.stripe_account_id),
      stripe_complete: Boolean(acct?.stripe_onboarding_complete),
      charge_taxes: Boolean(p.charge_taxes),
      legal_name: p.legal_name || null,
      tax_number: p.tax_number ? "on file" : null,
      pilot_certificate: p.pilot_certificate || null,
      avatar_url: p.avatar_url || null,
      started_at: p.created_at || null, created_at: p.created_at || null,
    };
    row.missing = missingFor(row);
    row.complete = row.missing.length === 0;
    rows.push(row);
  }
  // Accounts that started onboarding (intent record) or hold the
  // provider role but have no profile yet — e.g. signed up, opened
  // Become a reviewer / Studio, never submitted the form.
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
      pilot_certificate: null, avatar_url: null,
      source: intent?.source || "provider_role",
      started_at: intent?.started_at || prof.created_at || null,
      created_at: prof.created_at || null,
    };
    row.missing = missingFor(row);
    row.complete = false;
    rows.push(row);
  };
  for (const intent of intents || [])
    addAccountRow(profileById.get(intent.user_id), intent);
  for (const prof of profiles || [])
    if (prof.role === "provider") addAccountRow(prof, intentByUser.get(prof.id));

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
