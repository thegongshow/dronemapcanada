// POST /api/claim-provider
// Auth: Supabase JWT. Links a provider profile to the signed-in user:
//  1. Already linked -> backfill services/bookings provider_user_id
//     (idempotent, no emails) so My Dashboard/payouts always resolve.
//  2. Invited profile matching the user's email (admin-created,
//     user_id still null) -> claim it, promote candidate -> provider
//     (never downgrades an admin role), welcome + bank-link emails.
//  3. Platform admin with a seeded, unclaimed profile of their own
//     (Robin Bloch / Kelowna, or an exact display-name match) -> link
//     it so the admin's Provider My Dashboard works; role stays
//     platform_admin. Only unclaimed profiles are ever taken, and a
//     name match must be unambiguous.
import { configured, notConfigured, db, requireUser } from "./_lib.js";
import { sendEmail, welcomeProviderEmail, verifyUnsubscribeToken } from "./_email.js";
import { emailPayoutSetup, refreshOnboardingStatus, fetchConnectStatus } from "./_connect.js";
import { myBookings, adminClearBookings, adminReassignBooking, adminResolveDispute } from "./_bookings.js";
import { deleteAccount, adminRemoveAccount, adminRemoveInvite } from "./_account.js";
import { submitReview, submitReviewByLink, listReviews, deleteReview } from "./_reviews.js";
import { listSchools, adminSchoolSave, adminSchoolDelete,
  providerSchoolUpdate, mySchools } from "./_schools.js";
import { logAudit, handleAudit } from "./_audit.js";
import { handleMessages } from "./_messages.js";
import { handleReferrals } from "./_referrals.js";
import { handlePilots } from "./_pilots.js";
import { handleLocations } from "./_locations.js";
import { handleRentals } from "./_rentals.js";
import { handlePrivacy } from "./_privacy.js";
import { handleAnalytics } from "./_analytics.js";
import { onboardingScope, listProviderOnboarding,
  startProviderOnboarding, providerProfileCreated, myOnboardingStatus,
  confirmAvailability, saveAvailability } from "./_onboarding.js";
import { recordInvite, promoteToProvider, demoteDeskHolder }
  from "./_invites.js";
import { isPlatformAdminEmail } from "./_lib.js";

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


// Platform-admin only: who has successfully linked Stripe (providers and
// provincial admins), plus their payout/dispute activity so the main
// admin can see at a glance that money is flowing and spot disputes.
// Account ids are masked to the last 8 characters; no bank details ever
// leave Stripe.
async function adminStripeStatus(req, res, user) {
  const [me] = await db(`profiles?id=eq.${user.id}&select=role`);
  if (me?.role !== "platform_admin")
    return res.status(403).json({ error: "platform_admin_only" });
  const safe = (q) => db(q).catch((e) => {
    console.warn("admin stripe status query skipped", e.message); return []; });
  const [providers, provinces, profiles, accounts, bookings, payouts] =
    await Promise.all([
      safe("provider_profiles?select=id,user_id,display_name,city,province,invited_email,suspended,verified&order=created_at"),
      safe("provinces?select=code,admin_user_id,admin_name,admin_email"),
      safe("profiles?select=id,email,display_name,role,province_admin_code"),
      // NOTE: provider_payout_accounts has no created_at column —
      // selecting it makes PostgREST reject the whole query, which
      // safe() turned into "nobody is linked" in Admin (the desk,
      // using select=*, showed linked correctly).
      safe("provider_payout_accounts?select=user_id,stripe_account_id,stripe_onboarding_complete,updated_at"),
      safe("bookings?select=id,service_title,provider_id,provider_user_id,provider_name,candidate_name,candidate_email,province,city,scheduled_date,scheduled_time,total_cents,status,dispute_reason,paid_at,completed_at,created_at&order=created_at.desc&limit=1000"),
      safe("payouts?select=*&order=created_at.desc&limit=1000"),
    ]);
  const profileById = new Map((profiles || []).map((x) => [x.id, x]));
  const profileByEmail = new Map((profiles || [])
    .filter((x) => x.email).map((x) => [x.email.toLowerCase(), x]));
  const acctByUser = new Map((accounts || []).map((x) => [x.user_id, x]));
  // Refresh linked status live from Stripe (webhooks can lag), in parallel.
  const stripeByUser = new Map();
  await Promise.all([...acctByUser.entries()].map(async ([userId, acct]) => {
    let complete = Boolean(acct.stripe_onboarding_complete);
    let capability = null;
    if (acct.stripe_account_id) {
      const refreshed = await refreshOnboardingStatus(acct).catch(() => acct);
      complete = Boolean(refreshed?.stripe_onboarding_complete);
      const st = await fetchConnectStatus(acct.stripe_account_id).catch(() => null);
      if (st) { complete = st.complete; capability = st.capabilityStatus; }
    }
    stripeByUser.set(userId, {
      linked: Boolean(acct.stripe_account_id),
      complete,
      capability_status: capability,
      account_tail: acct.stripe_account_id
        ? "…" + acct.stripe_account_id.slice(-8) : null,
      linked_at: acct.created_at || acct.updated_at || null,
      updated_at: acct.updated_at || null,
    });
  }));
  const stripeFor = (userId) => userId && stripeByUser.get(userId) || {
    linked: false, complete: false, capability_status: null,
    account_tail: null, linked_at: null, updated_at: null };
  const cents = (v) => Number.isFinite(+v) ? Math.round(+v) : 0;
  const payoutByBooking = new Map((payouts || []).map((x) => [x.booking_id, x]));
  function activity(matchBooking, shareKey) {
    const mine = (bookings || []).filter(matchBooking);
    const myPayouts = (payouts || []).filter((po) =>
      mine.some((b) => b.id === po.booking_id));
    const sum = (rows, key) => rows.reduce((a, x) => a + cents(x[key]), 0);
    const pending = myPayouts.filter((x) => x.status !== "paid");
    const paid = myPayouts.filter((x) => x.status === "paid");
    const lastPaid = paid.map((x) => x.paid_at || x.released_at || x.created_at)
      .filter(Boolean).sort().pop() || null;
    return {
      bookings: mine.length,
      completed: mine.filter((b) => b.status === "completed").length,
      disputed: mine.filter((b) => b.status === "disputed").length,
      pending_cents: sum(pending, shareKey),
      paid_cents: sum(paid, shareKey),
      last_payout_at: lastPaid,
    };
  }
  const providerRows = (providers || []).map((p) => {
    const prof = p.user_id ? profileById.get(p.user_id) : null;
    return {
      provider_id: p.id, user_id: p.user_id || null,
      name: p.display_name, city: p.city, province: p.province,
      email: prof?.email || p.invited_email || null,
      claimed: Boolean(p.user_id), suspended: Boolean(p.suspended),
      verified: Boolean(p.verified),
      stripe: stripeFor(p.user_id),
      activity: activity(
        (b) => b.provider_id === p.id ||
               (p.user_id && b.provider_user_id === p.user_id),
        "provider_cents"),
    };
  });
  const provinceRows = (provinces || []).map((r) => {
    // The displayed admin_email is the assignment of record: resolve
    // that account first so a stale admin_user_id (e.g. left from a
    // previous desk holder) can't report someone else's Stripe state.
    const prof = (r.admin_email &&
        profileByEmail.get(r.admin_email.toLowerCase())) ||
      (profiles || []).find((x) => x.province_admin_code === r.code &&
        (!r.admin_email || (x.email || "").toLowerCase() ===
          r.admin_email.toLowerCase())) ||
      (r.admin_user_id && profileById.get(r.admin_user_id)) || null;
    const userId = prof?.id || r.admin_user_id || null;
    return {
      code: r.code, admin_name: prof?.display_name || r.admin_name || null,
      admin_email: prof?.email || r.admin_email || null,
      user_id: userId, assigned: Boolean(r.admin_email || prof),
      stripe: stripeFor(userId),
      activity: activity((b) => b.province === r.code, "admin_cents"),
    };
  }).sort((a, b) => a.code.localeCompare(b.code));
  const disputes = (bookings || []).filter((b) => b.status === "disputed")
    .slice(0, 50).map((b) => {
      const po = payoutByBooking.get(b.id);
      return {
        booking_id: b.id, service_title: b.service_title,
        candidate_name: b.candidate_name, candidate_email: b.candidate_email,
        provider_name: b.provider_name, province: b.province, city: b.city,
        scheduled_date: b.scheduled_date, scheduled_time: b.scheduled_time,
        total_cents: b.total_cents, dispute_reason: b.dispute_reason || "",
        payout_status: po?.status || null,
        provider_transfer_id: po?.provider_transfer_id || po?.stripe_transfer_id || null,
        admin_transfer_id: po?.admin_transfer_id || null,
      };
    });
  const linkedCount = (rows) => rows.filter((x) => x.stripe.complete).length;
  return res.status(200).json({
    checked_at: new Date().toISOString(),
    summary: {
      providers_total: providerRows.length,
      providers_linked: linkedCount(providerRows),
      verified_providers_total: providerRows.filter((x) => x.verified && !x.suspended).length,
      verified_providers_linked: linkedCount(providerRows.filter((x) => x.verified && !x.suspended)),
      verified_providers_stripe_not_linked: providerRows.filter((x) => x.verified && !x.suspended && !x.stripe.complete).length,
      provinces_assigned: provinceRows.filter((x) => x.assigned).length,
      provinces_linked: linkedCount(provinceRows),
      disputed: disputes.length,
    },
    providers: providerRows, provinces: provinceRows, disputes,
  });
}


// Platform-admin manual provider creation + relink, via service role.
// Client-side inserts into provider_profiles are blocked by RLS, so the
// Admin "Add a provider manually" form routes here. If a profile for
// the same person already exists (e.g. Robin Bloch), it is relinked
// to the supplied account instead of duplicated — services, bookings
// and history are preserved.
const ratingLabel = (c) => c === "level_1_complex" ? "Level 1 Complex with Flight Reviewer Rating" : "Advanced Operations with Flight Reviewer Rating";
async function requirePlatformAdmin(res, user) {
  const [me] = await db(`profiles?id=eq.${user.id}&select=role`);
  if (me?.role !== "platform_admin") {
    res.status(403).json({ error: "platform_admin_only" }); return false;
  }
  return true;
}
async function relinkProfile(provider, account, patch = {}) {
  const [other] = await db(
    `provider_profiles?user_id=eq.${account.id}&select=id,display_name`);
  if (other && other.id !== provider.id) {
    const e = new Error(`That account already has a reviewer profile (${other.display_name}).`);
    e.status = 409; throw e;
  }
  await db(`provider_profiles?id=eq.${provider.id}`, { method: "PATCH",
    body: { ...patch, user_id: account.id, invited_email: null } });
  for (const table of ["services", "bookings"]) {
    await db(`${table}?provider_id=eq.${provider.id}`, { method: "PATCH",
      body: { provider_user_id: account.id } }).catch((e) =>
      console.warn(`${table} relink skipped:`, e.message));
  }
  // Linked reviewer profile = reviewer account type (admin hats kept).
  if (account.role === "candidate")
    await promoteToProvider(account.id, account.role).catch(() => {});
}

const PROVINCE_CENTRES = { BC:[53.7,-127.6], AB:[55,-115], SK:[52.9,-106.4],
  MB:[53.8,-98.8], ON:[50,-86], QC:[53,-72], NB:[46.6,-66.2],
  NS:[45.2,-63], PE:[46.4,-63.4], NL:[53,-60], YT:[64,-135.5],
  NT:[65,-120], NU:[70,-92] };
function validCityCoords(lat, lng, province) {
  if (lat == null || lng == null || lat === "" || lng === "") return false;
  const la = +lat, ln = +lng;
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return false;
  if (la < 41 || la > 84 || ln < -142 || ln > -52) return false;
  const centre = PROVINCE_CENTRES[province];
  if (centre && Math.abs(la - centre[0]) < 0.001 &&
      Math.abs(ln - centre[1]) < 0.001) return false;
  return true;
}

async function adminAddOrRelinkProvider(req, res, user) {
  if (!await requirePlatformAdmin(res, user)) return;
  const b = req.body || {};
  const email = String(b.email || "").trim().toLowerCase();
  const name = String(b.name || "").trim().slice(0, 120);
  const city = String(b.city || "").trim().slice(0, 120);
  const province = String(b.province || "").trim().toUpperCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !name || !city ||
      !/^[A-Z]{2}$/.test(province))
    return res.status(400).json({ error: "invalid_provider",
      message: "Name, valid email, province and city are required." });
  const cert = b.pilot_certificate === "level_1_complex"
    ? "level_1_complex" : "advanced_ops";
  const fields = {
    display_name: name, province, city,
    // City coordinates from the client geocoder. Never store a
    // province centre (the old fallback pinned e.g. Toronto
    // providers in northern Ontario) or out-of-Canada values;
    // null lets the map resolve the pin from the city instead.
    lat: validCityCoords(b.lat, b.lng, province) ? +b.lat : null,
    lng: validCityCoords(b.lat, b.lng, province) ? +b.lng : null,
    bio: String(b.bio || "").trim().slice(0, 2000) || null,
    years_experience: Math.max(0, Math.min(80, +b.years_experience || 0)),
    industry_since_year: +b.industry_since_year || null,
    reviewer_since_year: +b.reviewer_since_year || null,
    pilot_certificate: cert, roc_a_examiner: !!b.roc_a_examiner,
    verified: true,
    legal_name: String(b.legal_name || "").trim().slice(0, 160) || null,
    tax_number: String(b.tax_number || "").trim().slice(0, 32) || null,
    charge_taxes: !!b.charge_taxes,
    tax_rates: (Array.isArray(b.tax_rates) ? b.tax_rates : []).slice(0, 4),
    credentials: ["Transport Canada Flight Reviewer", ratingLabel(cert),
      ...(b.roc_a_examiner ? ["ROC-A Examiner"] : [])],
    availability: [1,2,3,4,5].map((d) =>
      ({ day: d, start: "07:00", end: "19:00" })),
  };
  const [account] = await db(
    `profiles?email=eq.${encodeURIComponent(email)}&select=id,role,display_name`);
  // Existing profile for this person? Relink/update, never duplicate.
  let [existing] = await db(
    `provider_profiles?invited_email=eq.${encodeURIComponent(email)}&select=*`)
    .catch(() => []);
  if (!existing) {
    const rows = await db("provider_profiles?select=*").catch(() => []);
    const norm = (x) => String(x || "").trim().toLowerCase();
    const matches = (rows || []).filter((r) =>
      norm(r.display_name) === norm(name) && norm(r.city) === norm(city));
    if (matches.length === 1) existing = matches[0];
  }
  if (existing) {
    const patch = { ...fields, bio: fields.bio || existing.bio || null };
    if (account) {
      await relinkProfile(existing, account, patch);
      await logAudit({user,province,action:"admin_relink_provider",target:email,details:name});
      return res.status(200).json({ ok: true, relinked: true,
        provider_id: existing.id, email });
    }
    if (existing.user_id)
      return res.status(409).json({ error: "already_claimed",
        message: `${name} already has a claimed profile. Use Relink account on their provider card with an existing account email.` });
    await db(`provider_profiles?id=eq.${existing.id}`, { method: "PATCH",
      body: { ...patch, invited_email: email } });
    await recordInvite({ email, role: "provider", province, name,
      providerId: existing.id, invitedBy: user.id }).catch(() => {});
    await logAudit({user,province,action:"admin_update_provider",target:email,details:name});
    return res.status(200).json({ ok: true, existing: true,
      provider_id: existing.id, email });
  }
  let prof;
  try {
    [prof] = await db("provider_profiles", { method: "POST",
      prefer: "return=representation",
      body: { ...fields, user_id: account?.id || null,
        invited_email: account ? null : email } });
  } catch (e) {
    if (!/industry_since_year|reviewer_since_year|legal_name/.test(e.message || "")) throw e;
    const retry = { ...fields };
    delete retry.industry_since_year; delete retry.reviewer_since_year;
    delete retry.legal_name;
    [prof] = await db("provider_profiles", { method: "POST",
      prefer: "return=representation",
      body: { ...retry, user_id: account?.id || null,
        invited_email: account ? null : email } });
  }
  // No services are created automatically: the provider adds the
  // services they offer, at their own prices, in My Dashboard -> Services
  // after claiming this profile.
  if (account && account.role === "candidate")
    await promoteToProvider(account.id, account.role).catch(() => {});
  if (!account)
    await recordInvite({ email, role: "provider", province, name,
      providerId: prof.id, invitedBy: user.id }).catch(() => {});
  await logAudit({user,province,action:"admin_add_provider",target:email,details:name+", "+city});
  return res.status(200).json({ ok: true, created: true,
    provider_id: prof.id, email, linked: !!account });
}
async function adminRelinkProvider(req, res, user) {
  if (!await requirePlatformAdmin(res, user)) return;
  const b = req.body || {};
  const email = String(b.email || "").trim().toLowerCase();
  const pid = /^[0-9a-f-]{36}$/i.test(b.provider_id || "") ? b.provider_id : null;
  if (!pid || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
    return res.status(400).json({ error: "invalid_relink" });
  const [provider] = await db(`provider_profiles?id=eq.${pid}&select=*`);
  if (!provider) return res.status(404).json({ error: "provider_not_found" });
  const [account] = await db(
    `profiles?email=eq.${encodeURIComponent(email)}&select=id,role,display_name`);
  if (!account) return res.status(404).json({ error: "account_not_found",
    message: `No account exists for ${email} yet — ask them to sign up first, then relink.` });
  const patch = {};
  if (b.pilot_certificate) {
    patch.pilot_certificate = b.pilot_certificate === "level_1_complex"
      ? "level_1_complex" : "advanced_ops";
    patch.credentials = ["Transport Canada Flight Reviewer",
      ratingLabel(patch.pilot_certificate),
      ...(provider.roc_a_examiner ? ["ROC-A Examiner"] : [])];
  }
  await relinkProfile(provider, account, patch);
  await logAudit({user,province:provider.province,action:"admin_relink_provider",target:email,details:provider.display_name});
  return res.status(200).json({ ok: true, relinked: true,
    provider_id: provider.id, email });
}


// Multiple service-area pins per provider. The profile city/province
// is the home pin; service_areas holds additional cities the
// provider serves: [{city, province, lat, lng}]. Providers manage
// their own list in My Dashboard; a province desk (identity or viewer)
// may add/remove pins in its own province only — the server merges
// so other provinces' pins are never touched by a desk. Platform
// admin may edit any provider. Column added by migration
// 2026-12-16-provider-service-areas.sql; before it runs, saves
// return migration_pending and lists return empty areas.
// Pin caps: providers add up to 12 extra areas themselves in
// My Dashboard; provincial admins (and platform admin) can add up to 30
// per provider from a province desk — including their own profile.
const PROVIDER_AREA_CAP = 12;
const ADMIN_AREA_CAP = 30;
const AREA_PROVINCES = ["BC","AB","SK","MB","ON","QC","NB","NS","PE","NL","YT","NT","NU"];
// "Vaughan", "Vaughan, Ontario" and "Vaughan ON" all mean Vaughan, ON:
// an explicit province typed with the city wins over the submitted
// province, so a pin never saves under the wrong province (which
// left it with no coordinates and invisible on the map).
const PROVINCE_NAME_TO_CODE = {
  "bc":"BC","british columbia":"BC","colombie britannique":"BC",
  "ab":"AB","alberta":"AB","sk":"SK","saskatchewan":"SK",
  "mb":"MB","manitoba":"MB","on":"ON","ontario":"ON",
  "qc":"QC","quebec":"QC","nb":"NB","new brunswick":"NB",
  "nouveau brunswick":"NB","ns":"NS","nova scotia":"NS",
  "nouvelle ecosse":"NS","pe":"PE","prince edward island":"PE",
  "pei":"PE","ile du prince edouard":"PE","nl":"NL",
  "newfoundland and labrador":"NL","newfoundland":"NL",
  "terre neuve et labrador":"NL","yt":"YT","yukon":"YT",
  "nt":"NT","northwest territories":"NT","nwt":"NT",
  "territoires du nord ouest":"NT","nu":"NU","nunavut":"NU"};
const normPlace = (v) => String(v || "").normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/\b(st|saint|ste)\b/g, "saint")
  .replace(/[^a-z0-9]+/g, " ").trim();
function parseCityProvince(rawCity, fallbackProvince) {
  const text = String(rawCity || "").trim().replace(/\s+/g, " ")
    .replace(/,\s*(canada|ca)$/i, "");
  const parts = text.split(",").map((x) => x.trim()).filter(Boolean);
  if (parts.length > 1) {
    const code = PROVINCE_NAME_TO_CODE[normPlace(parts[parts.length - 1])];
    if (code) return { city: parts.slice(0, -1).join(", "), province: code };
  }
  const words = text.split(" ");
  for (let n = Math.min(4, words.length - 1); n >= 1; n--) {
    const code = PROVINCE_NAME_TO_CODE[normPlace(words.slice(-n).join(" "))];
    if (code) return { city: words.slice(0, -n).join(" "), province: code };
  }
  return { city: text,
    province: String(fallbackProvince || "").trim().toUpperCase() };
}
// Pins always store/list alphabetically by city, then province.
const compareServiceAreas = (a, b) =>
  a.city.localeCompare(b.city, undefined, { sensitivity: "base" }) ||
  a.province.localeCompare(b.province);
// Exact town coordinates for small eastern-Ontario places whose
// stored pins came from township/county centroids (kilometres off).
// Server override self-heals stored service_areas on read/save,
// matching the client known-city table.
const KNOWN_AREA_COORDS = {
  "gananoque|ON": [44.3334, -76.1661], "perth|ON": [44.9001, -76.2494],
  "smiths falls|ON": [44.9045, -76.0233], "smith falls|ON": [44.9045, -76.0233],
  "westport|ON": [44.6795, -76.3965], "sharbot lake|ON": [44.7739, -76.6872],
  "napanee|ON": [44.2501, -76.9494], "greater napanee|ON": [44.2501, -76.9494],
  "picton|ON": [43.9638, -77.1425], "kingston|ON": [44.2312, -76.486], "omemee|ON": [44.299, -78.559],
  "omimi|ON": [44.299, -78.559],
  "belleville|ON": [44.1628, -77.3832], "brockville|ON": [44.5895, -75.6843],
  "cornwall|ON": [45.0213, -74.73],
  "saint thomas|ON": [42.774, -81.193], "pickering|ON": [43.8384, -79.0868],
  "toronto|ON": [43.6532, -79.3832], "vaughan|ON": [43.8361, -79.4983],
  "vancouver|BC": [49.2827, -123.1207], "kelowna|BC": [49.888, -119.496],
  "maple ridge|BC": [49.2193, -122.5984], "pitt meadows|BC": [49.2217, -122.6895],
  "port coquitlam|BC": [49.2624, -122.7811], "coquitlam|BC": [49.2838, -122.7932],
  "langley|BC": [49.1044, -122.6604], "surrey|BC": [49.1913, -122.849],
  "burnaby|BC": [49.2488, -122.9805], "delta|BC": [49.0847, -123.0587],
  "richmond|BC": [49.1666, -123.1336], "white rock|BC": [49.0253, -122.8026],
  "abbotsford|BC": [49.0504, -122.3045], "mission|BC": [49.1337, -122.3103],
  "l ardoise|NS": [45.6134, -60.7614], "lardoise|NS": [45.6134, -60.7614]};
function sanitizeServiceAreas(input, onlyProvince = null, cap = ADMIN_AREA_CAP) {
  const out = [], seen = new Set();
  for (const a of Array.isArray(input) ? input.slice(0, 40) : []) {
    const parsed = parseCityProvince(
      String(a?.city || "").trim().slice(0, 120), a?.province);
    const city = parsed.city;
    const province = parsed.province;
    if (!city || !AREA_PROVINCES.includes(province)) continue;
    if (onlyProvince && province !== onlyProvince) continue;
    const key = city.toLowerCase() + "|" + province;
    if (seen.has(key)) continue;
    seen.add(key);
    const known = KNOWN_AREA_COORDS[normPlace(city) + "|" + province];
    const ok = validCityCoords(a.lat, a.lng, province);
    out.push({ city, province,
      lat: known ? known[0] : ok ? +a.lat : null,
      lng: known ? known[1] : ok ? +a.lng : null });
  }
  return out.sort(compareServiceAreas).slice(0, cap);
}
async function fetchServiceAreas(providerId) {
  try {
    const [row] = await db(
      `provider_profiles?id=eq.${providerId}&select=id,service_areas`);
    return { areas: sanitizeServiceAreas(row?.service_areas),
      migrationPending: false };
  } catch (e) {
    if (/service_areas/.test(e.message || ""))
      return { areas: [], migrationPending: true };
    throw e;
  }
}
async function deskServiceAreasList(req, res, user) {
  const code = String(req.body.province || "").trim().toUpperCase();
  if (!AREA_PROVINCES.includes(code))
    return res.status(400).json({ error: "invalid_province" });
  const scope = await onboardingScope(user);
  if (!scope || (!scope.all && scope.province !== code))
    return res.status(403).json({ error: "desk_only",
      message: "Service area pins can only be managed for your own province." });
  let rows, migrationPending = false;
  try {
    rows = await db("provider_profiles?select=id,display_name,city,province,verified,suspended,service_areas&order=display_name");
  } catch (e) {
    if (!/service_areas/.test(e.message || "")) throw e;
    migrationPending = true;
    rows = await db("provider_profiles?select=id,display_name,city,province,verified,suspended&order=display_name");
  }
  const providers = (rows || []).map((r) => ({
    id: r.id, name: r.display_name, city: r.city, province: r.province,
    verified: !!r.verified, suspended: !!r.suspended,
    service_areas: sanitizeServiceAreas(r.service_areas),
  })).filter((r) => r.province === code ||
    r.service_areas.some((a) => a.province === code) ||
    (r.verified && !r.suspended));
  return res.status(200).json({ province: code, providers,
    migration_pending: migrationPending });
}
async function providerServiceAreasUpdate(req, res, user) {
  const pid = /^[0-9a-f-]{36}$/i.test(req.body.provider_id || "")
    ? req.body.provider_id : null;
  const [prov] = pid
    ? await db(`provider_profiles?id=eq.${pid}&select=id,user_id,city,province,verified,suspended`)
    : await db(`provider_profiles?user_id=eq.${user.id}&select=id,user_id,city,province,verified,suspended`);
  if (!prov) return res.status(404).json({ error: "provider_not_found" });
  const [me] = await db(`profiles?id=eq.${user.id}&select=role,province_admin_code`);
  const isAdmin = me?.role === "platform_admin";
  const isOwn = prov.user_id === user.id;
  // Provincial admins (desk identity or desk viewer) get the higher
  // cap; a regular provider managing their own pins stays at 12.
  const scope = isAdmin ? { all: true } : await onboardingScope(user);
  const isProvincialAdmin = !!(scope && !scope.all);
  const cap = (isAdmin || isProvincialAdmin)
    ? ADMIN_AREA_CAP : PROVIDER_AREA_CAP;
  const deskProvince = String(req.body.province || "").trim().toUpperCase();
  let areas;
  if (AREA_PROVINCES.includes(deskProvince)) {
    // Desk context (province desk, or platform admin / the provider
    // working from a desk): the submission replaces this desk's
    // province pins and may add explicit other-province pins, but
    // pins in other provinces are merged back in server-side — a
    // desk save must never wipe them. A provincial admin who is
    // neither platform admin nor the provider is still limited to
    // their own province.
    let submitted;
    if (isAdmin || isOwn) {
      submitted = sanitizeServiceAreas(req.body.areas);
    } else {
      if (!scope || scope.all || scope.province !== deskProvince)
        return res.status(403).json({ error: "desk_only",
          message: "Service area pins can only be managed for your own province." });
      const current0 = await fetchServiceAreas(prov.id);
      const eligible = prov.province === deskProvince ||
        current0.areas.some((a) => a.province === deskProvince) ||
        (prov.verified && !prov.suspended);
      if (!eligible)
        return res.status(403).json({ error: "provider_not_in_province",
          message: "That provider is not in your province yet." });
      submitted = sanitizeServiceAreas(req.body.areas, deskProvince);
    }
    const current = await fetchServiceAreas(prov.id);
    const samePin = (a, b) => a.province === b.province &&
      a.city.toLowerCase() === b.city.toLowerCase();
    areas = [...current.areas.filter((a) =>
        a.province !== deskProvince &&
        !submitted.some((x) => samePin(x, a))),
      ...submitted];
  } else if (isAdmin || isOwn) {
    // Merge, never blindly replace: a stale/empty panel copy must not
    // wipe pins added from the province desk or another session.
    // Only pins the client explicitly lists in `removed` come off.
    const current = await fetchServiceAreas(prov.id);
    const removed = sanitizeServiceAreas(req.body.removed);
    const isRemoved = (a) => removed.some((x) =>
      x.province === a.province &&
      x.city.toLowerCase() === a.city.toLowerCase());
    const submitted = sanitizeServiceAreas(req.body.areas)
      .filter((a) => !isRemoved(a));
    const seen = new Set(submitted.map((a) =>
      a.city.toLowerCase() + "|" + a.province));
    areas = [...submitted, ...current.areas.filter((a) =>
      !isRemoved(a) &&
      !seen.has(a.city.toLowerCase() + "|" + a.province))];
  } else {
    return res.status(403).json({ error: "desk_only",
      message: "Service area pins can only be managed for your own province." });
  }
  // Universal rule: where somebody lives does not mean they already
  // have a pin there. A service-area pin matching the home city is
  // allowed and stored like any other pin (the client map dedupes
  // it visually into the single home pin). Only true duplicates of
  // an existing service pin are removed, by sanitizeServiceAreas.
  areas = areas.sort(compareServiceAreas);
  // Enforce the cap without silent truncation. A removal-only save
  // (e.g. a provider removing a pin a provincial admin added) may
  // keep more than their own cap so pins are never lost by editing.
  const currentAll = await fetchServiceAreas(prov.id);
  const samePinAll = (a, b) => a.province === b.province &&
    a.city.toLowerCase() === b.city.toLowerCase();
  const removalOnly = areas.every((a) =>
    currentAll.areas.some((x) => samePinAll(x, a)));
  const effectiveCap = removalOnly
    ? Math.max(cap, Math.min(ADMIN_AREA_CAP, areas.length)) : cap;
  if (areas.length > effectiveCap)
    return res.status(400).json({ error: "pin_limit",
      message: cap >= ADMIN_AREA_CAP
        ? "Provincial admins can add up to " + ADMIN_AREA_CAP +
          " service area pins per provider."
        : "Providers can add up to " + PROVIDER_AREA_CAP +
          " service area pins in My Dashboard — your provincial admin can add up to " +
          ADMIN_AREA_CAP + " for you." });
  areas = areas.slice(0, effectiveCap);
  try {
    await db(`provider_profiles?id=eq.${prov.id}`, { method: "PATCH",
      body: { service_areas: areas } });
  } catch (e) {
    if (/service_areas/.test(e.message || ""))
      return res.status(503).json({ error: "migration_pending",
        message: "Service area pins are being installed — please try again shortly." });
    throw e;
  }
  if(!isOwn)await logAudit({user,province:deskProvince||prov.province,action:"service_area_pins_update",target:prov.id,details:areas.map(a=>a.city+", "+a.province).join("; ")});
  return res.status(200).json({ ok: true, provider_id: prov.id,
    service_areas: areas });
}


// Account types: every account with its stored role, provider
// profile, desk code and pending invite, so a mislabel is visible
// and fixable on the SAME profiles record (no duplicates, bookings
// / Stripe / assignments untouched). Platform admin: all accounts,
// all transitions (platform_admin still allowlist-only). Province
// desk/viewer: own-province provider/candidate accounts only, and
// candidate<->provider transitions only.
async function adminListAccounts(req, res, user) {
  const scope = await onboardingScope(user);
  if (!scope) return res.status(403).json({ error: "admin_only" });
  const safe = (q) => db(q).catch(() => null);
  const [profiles, providers, invites, intents] = await Promise.all([
    safe("profiles?select=id,email,display_name,role,province_admin_code,created_at&order=created_at.desc"),
    safe("provider_profiles?select=id,user_id,invited_email,display_name,city,province,verified,suspended"),
    safe("role_invites?claimed_at=is.null&select=email,role,province,display_name,company_name,expires_at,sent_at,resent_count,created_at"),
    safe("provider_onboarding?select=user_id,province,source,started_at"),
  ]);
  const provByUser = new Map((providers || []).filter((x) => x.user_id)
    .map((x) => [x.user_id, x]));
  const inviteByEmail = new Map((invites || []).map((x) =>
    [String(x.email || "").toLowerCase(), x]));
  const intentByUser = new Map((intents || []).map((x) => [x.user_id, x]));
  let accounts = (profiles || []).map((prof) => {
    const prov = provByUser.get(prof.id) || null;
    const inv = inviteByEmail.get(String(prof.email || "").toLowerCase());
    return {
      id: prof.id, email: prof.email, name: prof.display_name || null,
      role: prof.role, province_admin_code: prof.province_admin_code || null,
      created_at: prof.created_at || null,
      has_provider_profile: Boolean(prov),
      provider_id: prov?.id || null,
      provider_name: prov?.display_name || null,
      province: prov?.province || inv?.province ||
        intentByUser.get(prof.id)?.province ||
        prof.province_admin_code || null,
      verified: Boolean(prov?.verified), suspended: Boolean(prov?.suspended),
      type_mismatch: Boolean(prov && prof.role === "candidate"),
      pending_invite: inv ? { role: inv.role,
        province: inv.province || null,
        sent_at: inv.sent_at || inv.created_at || null,
        expires_at: inv.expires_at || null,
        resent_count: inv.resent_count || 0 } : null,
    };
  });
  if (!scope.all)
    accounts = accounts.filter((a) =>
      a.province === scope.province &&
      ["candidate", "provider"].includes(a.role));
  return res.status(200).json({ scope: scope.all ? "all" : scope.province,
    invite_tracking: invites !== null, accounts });
}

async function adminSetAccountType(req, res, user) {
  const scope = await onboardingScope(user);
  if (!scope) return res.status(403).json({ error: "admin_only" });
  const targetId = /^[0-9a-f-]{36}$/i.test(req.body?.user_id || "")
    ? req.body.user_id : null;
  const targetEmail = String(req.body?.email || "").trim().toLowerCase();
  const newRole = req.body?.role;
  const province = String(req.body?.province || "").trim().toUpperCase();
  if (!["candidate", "provider", "pilot", "province_admin", "platform_admin"]
      .includes(newRole))
    return res.status(400).json({ error: "invalid_role" });
  const [target] = targetId
    ? await db(`profiles?id=eq.${targetId}&select=id,email,display_name,role,province_admin_code`)
    : await db(`profiles?email=eq.${encodeURIComponent(targetEmail)}&select=id,email,display_name,role,province_admin_code`);
  if (!target) return res.status(404).json({ error: "account_not_found",
    message: "No account found for that person yet — invite them first; the type applies when they sign up." });
  const [ownProvider] = await db(
    `provider_profiles?user_id=eq.${target.id}&select=id,province,verified`)
    .catch(() => []);
  if (!scope.all) {
    // Desk: candidate<->provider, own province, no admin hats.
    if (!["candidate", "provider"].includes(newRole) ||
        !["candidate", "provider"].includes(target.role))
      return res.status(403).json({ error: "desk_scope",
        message: "Province desks can only switch accounts between pilot/candidate and reviewer/provider. Ask the platform admin for admin-role changes." });
    const [pending] = await db(
      `role_invites?email=eq.${encodeURIComponent(target.email.toLowerCase())}&claimed_at=is.null&select=province`)
      .catch(() => []);
    const [intent] = await db(
      `provider_onboarding?user_id=eq.${target.id}&select=province`)
      .catch(() => []);
    const targetProvince = ownProvider?.province || pending?.province ||
      intent?.province || target.province_admin_code;
    if (targetProvince !== scope.province)
      return res.status(403).json({ error: "own_province_only",
        message: `That account is not in your province (${scope.province}).` });
  }
  if (target.id === user.id && newRole !== target.role &&
      (target.role === "platform_admin" || newRole === "platform_admin"))
    return res.status(409).json({ error: "self_admin_change",
      message: "You can't change your own platform-admin access here." });
  const oldRole = target.role;
  let patch = {};
  if (newRole === "platform_admin") {
    if (!scope.all)
      return res.status(403).json({ error: "platform_admin_only" });
    if (!isPlatformAdminEmail(target.email))
      return res.status(403).json({ error: "platform_admin_allowlist",
        message: "Full Admin panel access is limited to admin@dronemapcanada.ca, the backup dronemapcanada@gmail.com, and on@dronemapcanada.ca." });
    patch = { role: "platform_admin" };
  } else if (newRole === "province_admin") {
    if (!scope.all)
      return res.status(403).json({ error: "platform_admin_only" });
    if (!/^[A-Z]{2}$/.test(province))
      return res.status(400).json({ error: "province_required",
        message: "Choose the province for this provincial admin." });
    // Desk authority moves with the provinces row, exactly like an
    // invite assignment; previous holder demotes provider-if-profile.
    const [prev] = await db(
      `provinces?code=eq.${province}&select=admin_user_id,admin_email`)
      .catch(() => []);
    if (prev?.admin_user_id && prev.admin_user_id !== target.id)
      await demoteDeskHolder(prev.admin_user_id).catch(() => {});
    patch = (oldRole === "platform_admin" || ownProvider)
      ? { province_admin_code: province }
      : { role: "province_admin", province_admin_code: province };
    await db(`profiles?id=eq.${target.id}`, { method: "PATCH", body: patch });
    await db(`provinces?code=eq.${province}`, { method: "PATCH", body: {
      admin_user_id: target.id,
      admin_name: target.display_name || null,
      admin_email: target.email.toLowerCase() } });
    patch = {};
  } else {
    // candidate / provider. Leaving a desk: clear the provinces
    // row naming them; a desk-viewer code is kept on
    // provider<->candidate (their desk view is separate), cleared
    // when they were the province_admin identity itself.
    if (oldRole === "province_admin" && target.province_admin_code) {
      await db(
        `provinces?code=eq.${target.province_admin_code}&admin_user_id=eq.${target.id}`,
        { method: "PATCH", body: { admin_user_id: null,
          admin_name: null, admin_email: null } }).catch(() => {});
      patch = { role: newRole, province_admin_code: null };
    } else {
      patch = { role: newRole };
    }
    if (oldRole === "platform_admin")
      patch.province_admin_code = target.province_admin_code || null;
  }
  if (Object.keys(patch).length)
    await db(`profiles?id=eq.${target.id}`, { method: "PATCH", body: patch });
  // A manual reassign supersedes any pending invite for them.
  await db(`role_invites?email=eq.${encodeURIComponent(target.email.toLowerCase())}&claimed_at=is.null`,
    { method: "PATCH", body: { claimed_at: new Date().toISOString(),
      claimed_by: target.id, token_hash: null } }).catch(() => {});
  const [updated] = await db(
    `profiles?id=eq.${target.id}&select=id,email,display_name,role,province_admin_code`);
  await logAudit({ user, province: province || ownProvider?.province ||
      target.province_admin_code || scope.province,
    action: "account_type_change", target: target.email,
    details: `${oldRole} -> ${updated?.role || newRole}` +
      (newRole === "province_admin" ? ` (${province})` : "") });
  return res.status(200).json({ ok: true, account: {
    id: updated.id, email: updated.email, name: updated.display_name,
    role: updated.role,
    province_admin_code: updated.province_admin_code || null,
    has_provider_profile: Boolean(ownProvider),
    provider_id: ownProvider?.id || null,
    type_mismatch: Boolean(ownProvider && updated.role === "candidate"),
  }, old_role: oldRole });
}

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  // Public catalogue: anon RLS returns zero provider_profiles rows,
  // which forced the seed fallback (no profile photos). Serve explicit
  // public columns only via service role; never tax/invited email.
  if (req.body?.action === "public_catalog") {
    try {
      const baseCols = "id,display_name,city,province,lat,lng,bio,years_experience,verified,suspended,rating,review_count,avatar_url,credentials,languages,service_area,availability,pilot_certificate,roc_a_examiner,charge_taxes,tax_rates,created_at";
      // industry/reviewer start years: fall back gracefully until the
      // migration adding those columns has been run. Flight-school
      // affiliation is private (platform admin only) and is never
      // included in the public catalogue.
      let providers;
      // service_areas (extra map pins) + start years: fall back
      // gracefully until their migrations have been run.
      for (const extra of [",industry_since_year,reviewer_since_year,service_areas",
                           ",service_areas",
                           ",industry_since_year,reviewer_since_year", ""]) {
        try {
          providers = await db(`provider_profiles?select=${baseCols}${extra}&order=created_at`);
          break;
        } catch { /* try the next column set */ }
      }
      if (!providers) throw new Error("catalog_query_failed");
      const pubProviders = (providers||[]).filter(p=>p.verified && !p.suspended);
      const ids = new Set(pubProviders.map(p=>p.id));
      const allServices = await db("services?select=id,provider_id,provider_name,title,description,includes,service_type,offering_key,price_cents,price_unit,duration_min,city,province,lat,lng,image_url,tags,is_active,sort_order,rating,review_count,created_at&order=created_at");
      const services = (allServices||[]).filter(s=>s.is_active!==false && ids.has(s.provider_id));
      return res.status(200).json({ providers: pubProviders, services });
    } catch (e) {
      console.error("public catalog failed", e);
      return res.status(500).json({ error: "catalog_failed" });
    }
  }

  // Hire a Pilot: public directory + guest quote inquiries need no
  // sign-in; everything else is checked inside handlePilots.
  if (["analytics_event","admin_analytics_funnel"].includes(req.body?.action))
    return handleAnalytics(req, res);
  if (req.body?.action === "loc_public") {
    try { return await handleLocations(req, res, await requireUser(req)); }
    catch (e) { console.error("location action failed", e);
      return res.status(500).json({ error: "locations_failed" }); }
  }
  if (req.body?.action === "rent_public") {
    try { return await handleRentals(req, res, await requireUser(req)); }
    catch (e) { console.error("rental action failed", e);
      return res.status(500).json({ error: "rentals_failed" }); }
  }
  if (["pilot_public", "pilot_inquiry"].includes(req.body?.action)) {
    try { return await handlePilots(req, res, await requireUser(req)); }
    catch (e) { console.error("pilot action failed", e);
      return res.status(500).json({ error: "pilot_failed" }); }
  }
  if (req.body?.action === "email_unsubscribe" ||
      req.query?.action === "email_unsubscribe") {
    const email = String(req.body?.email || req.query?.email || "")
      .trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ||
        !verifyUnsubscribeToken(email, req.body?.token || req.query?.token))
      return res.status(400).json({ error: "invalid_unsubscribe_link",
        message: "That unsubscribe link is not valid. Please use the link in the email, or write to admin@dronemapcanada.ca." });
    try {
      await db("email_suppressions", { method: "POST",
        body: { email, source: "email_link" },
        prefer: "resolution=ignore-duplicates" });
      return res.status(200).json({ ok: true, unsubscribed: true });
    } catch (e) {
      console.error("unsubscribe failed", e);
      return res.status(501).json({ error: "unsubscribe_not_ready",
        message: "Unsubscribe is not switched on yet — please write to admin@dronemapcanada.ca and we will remove you." });
    }
  }
  if (req.body?.action === "submit_review_link") {
    try { return await submitReviewByLink(req, res); }
    catch (e) { console.error("review link submit failed", e);
      return res.status(500).json({ error: "review_failed",
        message: "Your review could not be submitted — please try again." }); }
  }
  if (req.body?.action === "list_reviews") {
    try { return await listReviews(req, res, await requireUser(req)); }
    catch (e) { console.error("list reviews failed", e);
      return res.status(500).json({ error: "reviews_failed" }); }
  }
  const user = await requireUser(req);
  if (!user?.email) return res.status(401).json({ error: "sign_in_required" });
  if (req.body?.action === "submit_review") {
    try { return await submitReview(req, res, user); }
    catch (e) { console.error("submit review failed", e);
      return res.status(500).json({ error: "review_failed",
        message: "Your review could not be submitted — please try again." }); }
  }
  if (req.body?.action === "delete_review") {
    try { return await deleteReview(req, res, user); }
    catch (e) { console.error("delete review failed", e);
      return res.status(500).json({ error: "review_delete_failed",
        message: "That review could not be removed — please try again." }); }
  }
  if (String(req.body?.action || "").startsWith("priv_"))
    return handlePrivacy(req, res, user);
  if (req.body?.action === "my_bookings") return myBookings(req, res);
  // Tax settings live behind the server: tax_number is not readable
  // through the public catalogue (column-level grants), so My Dashboard
  // reads/writes its own via here. Platform admin may set any
  // provider's (admin add-provider flow).
  if (["provider_tax_get", "provider_tax_update"].includes(req.body?.action)) {
    try {
      const [me] = await db(`profiles?id=eq.${user.id}&select=role`);
      const isAdmin = me?.role === "platform_admin";
      const pid = /^[0-9a-f-]{36}$/i.test(req.body.provider_id || "")
        ? req.body.provider_id : null;
      const [prov] = pid
        ? await db(`provider_profiles?id=eq.${pid}&select=id,user_id,legal_name,tax_number,charge_taxes,tax_rates`)
        : await db(`provider_profiles?user_id=eq.${user.id}&select=id,user_id,legal_name,tax_number,charge_taxes,tax_rates`);
      if (!prov) return res.status(404).json({ error: "provider_not_found" });
      if (!isAdmin && prov.user_id !== user.id)
        return res.status(403).json({ error: "provider_only" });
      if (req.body.action === "provider_tax_get")
        return res.status(200).json({ legal_name: prov.legal_name || "",
          tax_number: prov.tax_number || "",
          charge_taxes: !!prov.charge_taxes, tax_rates: prov.tax_rates || [] });
      const legalName = String(req.body.legal_name || "").trim().slice(0, 160);
      const taxNumber = String(req.body.tax_number || "").trim().slice(0, 32);
      const chargeTaxes = !!req.body.charge_taxes;
      if (chargeTaxes && !legalName)
        return res.status(400).json({ error: "legal_name_required",
          message: "Enter the legal / company name that must appear on customer invoices to charge taxes." });
      if (chargeTaxes && !taxNumber)
        return res.status(400).json({ error: "tax_number_required",
          message: "Enter your tax number to charge taxes." });
      const rates = (Array.isArray(req.body.tax_rates) ? req.body.tax_rates : [])
        .slice(0, 4)
        .map((x) => ({ label: String(x.label || "").slice(0, 16),
          rate: Math.min(30, Math.max(0, Number(x.rate) || 0)) }))
        .filter((x) => x.label);
      try {
        await db(`provider_profiles?id=eq.${prov.id}`, { method: "PATCH",
          body: { legal_name: legalName || null, tax_number: taxNumber || null,
            charge_taxes: chargeTaxes, tax_rates: rates } });
      } catch (e) {
        if (!/legal_name/.test(e.message || "")) throw e;
        return res.status(503).json({ error: "migration_pending",
          message: "Tax invoicing update is being installed — please try again shortly." });
      }
      return res.status(200).json({ ok: true });
    } catch (e) {
      console.error("provider tax failed", e);
      return res.status(500).json({ error: "tax_failed" });
    }
  }
  // Province-desk tax profile: the legal/company name + tax number
  // behind the desk's 25% share (e.g. the school/company that must
  // remit the tax in that share). Desk identity (bc@/on@), an interim
  // holder named on the provinces row, or platform admin may edit.
  if (["desk_tax_get", "desk_tax_update"].includes(req.body?.action)) {
    try {
      const code = String(req.body.province || "").trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(code))
        return res.status(400).json({ error: "invalid_province" });
      const [me] = await db(`profiles?id=eq.${user.id}&select=role,email,province_admin_code`);
      const [row] = await db(
        `provinces?code=eq.${code}&select=code,admin_user_id,admin_email,legal_name,tax_number`);
      if (!row) return res.status(404).json({ error: "province_not_found" });
      // Desk VIEWERS (province_admin_code on a provider/personal
      // login) and stale province_admin holders are excluded: the
      // desk tax number belongs to the desk identity / interim
      // holder named on the provinces row, or the platform admin.
      const mine = me?.role === "platform_admin" || row.admin_user_id === user.id ||
        String(row.admin_email || "").toLowerCase() === String(user.email || "").toLowerCase();
      if (!mine) return res.status(403).json({ error: "desk_only" });
      if (req.body.action === "desk_tax_get")
        return res.status(200).json({ province: code,
          legal_name: row.legal_name || "", tax_number: row.tax_number || "" });
      const legalName = String(req.body.legal_name || "").trim().slice(0, 160);
      const taxNumber = String(req.body.tax_number || "").trim().slice(0, 32);
      if (taxNumber && !legalName)
        return res.status(400).json({ error: "legal_name_required",
          message: "Enter the legal / company name for this desk's tax profile." });
      await db(`provinces?code=eq.${code}`, { method: "PATCH",
        body: { legal_name: legalName || null, tax_number: taxNumber || null } });
      await logAudit({user,province:code,action:"desk_tax_update",target:legalName});
      return res.status(200).json({ ok: true, province: code });
    } catch (e) {
      console.error("desk tax failed", e);
      return res.status(500).json({ error: "desk_tax_failed",
        message: /legal_name|tax_number/.test(e.message || "")
          ? "Tax invoicing update is being installed — please try again shortly."
          : "Desk tax profile couldn't be saved. Please try again." });
    }
  }
  if (["desk_service_areas_list","provider_service_areas_update"].includes(req.body?.action)) {
    try {
      return req.body.action === "desk_service_areas_list"
        ? await deskServiceAreasList(req, res, user)
        : await providerServiceAreasUpdate(req, res, user);
    } catch (e) {
      console.error("service areas failed", e);
      return res.status(500).json({ error: "service_areas_failed",
        message: "Service area pins couldn't be saved. Please try again." });
    }
  }
  if (["admin_add_provider","admin_relink_provider"].includes(req.body?.action)) {
    try {
      return req.body.action === "admin_add_provider"
        ? await adminAddOrRelinkProvider(req, res, user)
        : await adminRelinkProvider(req, res, user);
    } catch (e) {
      console.error("admin provider failed", e);
      return res.status(e.status || 500).json({ error: "provider_failed",
        message: e.message || "Could not save provider." });
    }
  }
  if (req.body?.action === "admin_stripe_status") {
    try { return await adminStripeStatus(req, res, user); }
    catch (e) { console.error("admin stripe status failed", e);
      return res.status(500).json({ error: "stripe_status_failed" }); }
  }
  if (["list_schools","admin_school_save","admin_school_delete",
       "provider_school_update","my_schools"].includes(req.body?.action)) {
    try {
      if (req.body.action === "list_schools")
        return await listSchools(req, res, user);
      if (req.body.action === "admin_school_save")
        return await adminSchoolSave(req, res, user);
      if (req.body.action === "admin_school_delete")
        return await adminSchoolDelete(req, res, user);
      if (req.body.action === "my_schools")
        return await mySchools(req, res, user);
      return await providerSchoolUpdate(req, res, user);
    } catch (e) {
      console.error("schools action failed", e);
      return res.status(500).json({ error: "schools_failed" });
    }
  }
  // Provider onboarding visibility + alerts. Start/created are
  // self-service (own account only); the list is platform admin
  // (all provinces) or province desk/viewer (own province only).
  if (["provider_onboarding_start", "provider_profile_created",
       "admin_provider_onboarding", "my_onboarding_status",
       "confirm_availability", "save_availability", "admin_list_accounts",
       "admin_set_account_type"].includes(req.body?.action)) {
    try {
      if (req.body.action === "provider_onboarding_start")
        return res.status(200).json(await startProviderOnboarding(user, {
          province: req.body.province, source: req.body.source }));
      if (req.body.action === "provider_profile_created")
        return res.status(200).json(await providerProfileCreated(user, {
          providerId: /^[0-9a-f-]{36}$/i.test(req.body.provider_id || "")
            ? req.body.provider_id : null }));
      if (req.body.action === "my_onboarding_status")
        return res.status(200).json(await myOnboardingStatus(user));
      if (req.body.action === "confirm_availability")
        return res.status(200).json(await confirmAvailability(user));
      if (req.body.action === "save_availability")
        return res.status(200).json(await saveAvailability(user, req.body.availability));
      if (req.body.action === "admin_list_accounts")
        return await adminListAccounts(req, res, user);
      if (req.body.action === "admin_set_account_type")
        return await adminSetAccountType(req, res, user);
      const scope = await onboardingScope(user);
      if (!scope) return res.status(403).json({ error: "admin_only" });
      return res.status(200).json(await listProviderOnboarding(scope));
    } catch (e) {
      console.error("provider onboarding failed", e);
      return res.status(500).json({ error: "onboarding_failed" });
    }
  }
  if (String(req.body?.action || "").startsWith("loc_"))
    return handleLocations(req, res, user);
  if (String(req.body?.action || "").startsWith("rent_"))
    return handleRentals(req, res, user);
  if (String(req.body?.action || "").startsWith("pilot_"))
    return handlePilots(req, res, user);
  if (String(req.body?.action || "").startsWith("msg_"))
    return handleMessages(req, res, user);
  if (["my_referrals", "referral_send", "referral_remove", "referral_claim",
       "admin_invites_list"].includes(req.body?.action))
    return handleReferrals(req, res, user);
  if (["admin_audit_list","admin_audit_log"].includes(req.body?.action)) {
    try { return await handleAudit(req, res, user); }
    catch (e) { console.error("audit failed", e);
      return res.status(500).json({ error: "audit_failed" }); }
  }
  if (req.body?.action === "admin_clear_bookings") return adminClearBookings(req, res);
  if (req.body?.action === "admin_reassign_booking") return adminReassignBooking(req, res);
  if (req.body?.action === "admin_resolve_dispute") return adminResolveDispute(req, res);
  if (req.body?.action === "admin_remove_account" ||
      req.body?.action === "admin_remove_invite") {
    try {
      return req.body.action === "admin_remove_account"
        ? await adminRemoveAccount(req, res, user)
        : await adminRemoveInvite(req, res, user);
    } catch (e) {
      console.error("admin remove failed", e);
      return res.status(500).json({ error: "remove_failed",
        message: "We couldn't remove that account. Please try again shortly." });
    }
  }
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
    if (!user.email_confirmed_at && !user.confirmed_at)
      return res.status(200).json({ claimed: false, reason: "email_unconfirmed" });
    const [profile] = await db(
      `profiles?id=eq.${user.id}&select=role,display_name,email`);

    // 1. Already linked: just make sure dependent rows point at the user.
    const [linked] = await db(
      `provider_profiles?user_id=eq.${user.id}&select=*`);
    if (linked) {
      await backfill(linked.id, user.id);
      const promoted = profile?.role === "candidate"
        ? await promoteToProvider(user.id, profile.role).catch(() => false)
        : false;
      return res.status(200).json({
        claimed: true, already_linked: true, backfilled: true,
        promoted, provider_id: linked.id });
    }

    // 2. Admin-invited / unlinked profile for this email. Match
    // case-insensitively (and ignoring stray spaces): an invited_email
    // stored as "Paul@Example.ca" must still claim for the signed-in
    // paul@example.ca account instead of stranding them at My Dashboard.
    const unlinked = await db(
      `provider_profiles?user_id=is.null&invited_email=not.is.null&select=*`);
    let target = (unlinked || []).find((p) =>
      String(p.invited_email || "").trim().toLowerCase() === email) || null;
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
      // One merged welcome + payout-steps email (checklist covers
      // the bank link; no second payout email back-to-back).
      await sendEmail({ to: user.email, ...welcomeProviderEmail({
        name: target.display_name, city: target.city,
        province: target.province }) });
    }
    return res.status(200).json({
      claimed: true, provider_id: target.id, via });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "claim_failed" });
  }
}
