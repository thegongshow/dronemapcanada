// Hire a Pilot marketplace MVP (2026-12-20).
// Folded into /api/claim-provider as pilot_* actions — Vercel
// functions are 12/12, so no new endpoint file.
// Pilot profiles are separate from reviewer provider_profiles; an
// account may hold either or both. Request-quote only: no payment
// is taken for pilot work in this phase.
import { db, env, siteUrl } from "./_lib.js";
import { sendEmail } from "./_email.js";
import { logAudit } from "./_audit.js";
import { pilotContactBotCheck } from "./_bot.js";

export const PILOT_CATEGORIES = [
  "real-estate", "thermal", "mapping", "construction", "agriculture",
  "infrastructure", "search-rescue", "cinematography", "events",
  "environmental", "other",
];
/* Free Pexels stock photos (Pexels Licence: free commercial use,
   attribution not required), four per category. Client sends only
   an ID; canonical URL is built here. */
export const PILOT_STOCK_PHOTOS = {
  "real-estate": [7098056, 1590336, 7937291, 667221],
  thermal: [7859787, 8783541, 15751141, 8457866],
  mapping: [3266772, 3963063, 9670308, 1571135],
  construction: [3714734, 2833686, 6915593, 12247594],
  agriculture: [34182310, 37288742, 23439909, 18431212],
  infrastructure: [13185335, 2464067, 27018689, 8170192],
  "search-rescue": [28242058, 14776562, 19010107, 9424561],
  cinematography: [30382829, 29705625, 10170838, 8821965],
  events: [34003747, 3924173, 3924174, 27151636],
  environmental: [11871982, 35450980, 11598785, 9708019],
  other: [28864634, 4355183, 28712136, 34182337],
};
export const pilotStockUrl = (id) =>
  `https://images.pexels.com/photos/${id}/pexels-photo-${id}.jpeg?auto=compress&cs=tinysrgb&w=1200`;
export function pilotStockIdFromUrl(url) {
  const m = String(url || "").match(/images\.pexels\.com\/photos\/(\d+)\//);
  if (!m) return null;
  const id = +m[1];
  return Object.values(PILOT_STOCK_PHOTOS).some((ids) => ids.includes(id)) ? id : null;
}
const PROVINCES = ["BC","AB","SK","MB","ON","QC","NB","NS","PE","NL","YT","NT","NU"];
// Hire a Pilot is for drone work only. Flight reviews, exams and
// training belong to the separate flight-reviewer network, so those
// categories/titles are never listed here (existing rows are hidden
// on read and deactivated by the service-photo migration).
const FORBIDDEN_PILOT_SERVICE =
  /(flight[ -]?review|reviewer rating|roc[ -]?a|pilot (?:training|exam|certification)|flight training|drone training|training (?:course|program|programme)|prep(?:aration)? training|advanced (?:prep|flight)|level ?1 (?:complex )?(?:prep|flight)|examen en vol|formation (?:de|des|au|en)|cours de formation)/i;
export const isForbiddenPilotService = (s) =>
  FORBIDDEN_PILOT_SERVICE.test(
    `${s?.category_key || s?.categoryKey || ""} ${s?.title || ""}`);
const SERVICE_PHOTO_MARKER = /\n?\[\[dmc-service-photo:([^\]]+)\]\]/;
const servicePhotoUrl = (s) =>
  s?.photo_url || s?.photoUrl ||
  (String(s?.description || "").match(SERVICE_PHOTO_MARKER)?.[1] || "");
const cleanServiceDescription = (s) =>
  String(s?.description || "").replace(SERVICE_PHOTO_MARKER, "").trim();
const clean = (v, n) => String(v ?? "").trim().slice(0, n);
const isMissingTable = (e) =>
  /relation .* does not exist|42P01|PGRST205|Could not find the table/i
    .test(e?.message || "");
const installing = (res) => res.status(503).json({
  error: "migration_pending", installing: true,
  message: "Hire a Pilot is being installed — please try again shortly.",
});
const escH = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const slugify = (s) => clean(s, 80).toLowerCase()
  .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "pilot";


const PILOT_PHOTO_BUCKET = "pilot-photos";
const PILOT_PHOTO_MAX = 2_500_000;
const pilotStorageHeaders = (extra = {}) => ({
  apikey: env("SUPABASE_SERVICE_ROLE_KEY"),
  Authorization: `Bearer ${env("SUPABASE_SERVICE_ROLE_KEY")}`, ...extra });
function parsePilotPhoto(dataUrl) {
  if (!dataUrl) return null;
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/
    .exec(String(dataUrl));
  if (!m) return { error: "Please choose a JPG, PNG or WebP photo." };
  const bytes = Buffer.from(m[2], "base64");
  if (!bytes.length || bytes.length > PILOT_PHOTO_MAX)
    return { error: "That photo is too large — please choose one under 2.5 MB after cropping." };
  const ok = (m[1] === "image/jpeg" && bytes[0] === 0xff && bytes[1] === 0xd8) ||
    (m[1] === "image/png" && bytes[0] === 0x89 && bytes[1] === 0x50) ||
    (m[1] === "image/webp" && bytes.toString("ascii", 0, 4) === "RIFF" &&
      bytes.toString("ascii", 8, 12) === "WEBP");
  return ok ? { mime: m[1], bytes,
    ext: m[1] === "image/png" ? "png" : m[1] === "image/webp" ? "webp" : "jpg" }
    : { error: "That file doesn't look like a photo." };
}
async function ensurePilotPhotoBucket() {
  const r = await fetch(`${env("SUPABASE_URL")}/storage/v1/bucket`, {
    method: "POST",
    headers: pilotStorageHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ id: PILOT_PHOTO_BUCKET, name: PILOT_PHOTO_BUCKET,
      public: true, file_size_limit: PILOT_PHOTO_MAX,
      allowed_mime_types: ["image/jpeg", "image/png", "image/webp"] }) });
  if (r.ok) return;
  const text = await r.text().catch(() => "");
  if (/already exists|duplicate|BucketAlreadyExists/i.test(text)) return;
  throw new Error(`pilot photo bucket: ${r.status} ${text.slice(0, 200)}`);
}
async function deletePilotPhoto(publicUrl, userId) {
  const marker = `/storage/v1/object/public/${PILOT_PHOTO_BUCKET}/`;
  const i = String(publicUrl || "").indexOf(marker);
  if (i < 0) return;
  const path = decodeURIComponent(
    String(publicUrl).slice(i + marker.length).split("?")[0]);
  if (!path.startsWith(userId + "/") || path.includes("..")) return;
  await fetch(`${env("SUPABASE_URL")}/storage/v1/object/${PILOT_PHOTO_BUCKET}/${path}`,
    { method: "DELETE", headers: pilotStorageHeaders() }).catch(() => {});
}

function publicPilot(p, services) {
  return {
    id: p.id, slug: p.slug, name: p.display_name,
    businessName: p.business_name || "", city: p.city,
    province: p.province,
    lat: p.lat == null ? null : Number(p.lat),
    lng: p.lng == null ? null : Number(p.lng),
    bio: p.bio || "", photoUrl: p.photo_url || "",
    credentials: p.credentials || "",
    insuranceStatus: p.insurance_status || "",
    experienceYears: p.experience_years,
    aircraft: p.aircraft || "",
    languages: Array.isArray(p.languages) ? p.languages : ["English"],
    availabilityNote: p.availability_note || "",
    // One pin only: the city where the pilot provides the service.
    // No home pin and no extra service-area pins on Hire a Pilot.
    serviceAreas: [],
    verified: !!p.verified, suspended: !!p.suspended,
    acceptInquiries: p.accept_inquiries !== false,
    services: (services || []).filter((s) => !isForbiddenPilotService(s))
      .map((s) => ({
      id: s.id, categoryKey: s.category_key, title: s.title,
      description: cleanServiceDescription(s),
      photoUrl: servicePhotoUrl(s),
      stockPhotoId: pilotStockIdFromUrl(servicePhotoUrl(s)),
      photoSource: pilotStockIdFromUrl(servicePhotoUrl(s)) ? "stock"
        : servicePhotoUrl(s) ? "own" : "none",
      priceCents: s.price_cents, priceUnit: s.price_unit,
      active: s.is_active !== false, sortOrder: s.sort_order || 0,
    })),
  };
}

async function loadPilots(rows) {
  if (!rows?.length) return [];
  const ids = rows.map((p) => p.id).join(",");
  const services = await db(
    `pilot_services?pilot_id=in.(${ids})&select=*&order=sort_order,created_at`);
  const byPilot = new Map();
  (services || []).forEach((s) => {
    if (!byPilot.has(s.pilot_id)) byPilot.set(s.pilot_id, []);
    byPilot.get(s.pilot_id).push(s);
  });
  return rows.map((p) => publicPilot(p, byPilot.get(p.id)));
}

// A pilot profile held by an already-verified, non-suspended flight
// reviewer carries that verification. Scott Stren still did not show
// after the first carry-over fix: he holds more than one account
// (personal reviewer login + Ontario desk / platform-admin login),
// and the pilot row can sit under a different user_id than the
// verified reviewer profile, so same-user_id matching alone misses
// him. Match the verified reviewer identity across accounts instead:
// same user, account email = reviewer invited_email, or a unique
// verified reviewer with the same name + province where the pilot
// city matches or the account itself is that named person / a desk
// or platform admin for the province. New non-reviewer pilots still
// wait for platform verification; this never manually verifies
// anyone — it only honours verification already on file.
const normName = (v) => clean(v, 160).toLowerCase()
  .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9]+/g, " ").trim();
async function trustedReviewerMatches(rows) {
  const matches = new Map(); // pilot row id (or user_id) -> provider row
  const list = (rows || []).filter(Boolean);
  if (!list.length) return matches;
  try {
    const userIds = [...new Set(list.map((p) => p.user_id).filter(Boolean))];
    const [provs, accounts] = await Promise.all([
      db("provider_profiles?verified=eq.true&select=id,user_id," +
        "display_name,city,province,lat,lng,service_areas,suspended," +
        "invited_email&limit=1000")
        .catch(() => db("provider_profiles?verified=eq.true&select=id," +
          "user_id,display_name,city,province,lat,lng,suspended&limit=1000")),
      userIds.length ? db(
        `profiles?id=in.(${userIds.join(",")})` +
        "&select=id,email,display_name,role,province_admin_code")
        .catch(() => []) : [],
    ]);
    const reviewers = (provs || []).filter((x) => !x.suspended);
    const accountById = new Map((accounts || []).map((a) => [a.id, a]));
    for (const p of list) {
      const account = accountById.get(p.user_id) || {};
      const email = clean(account.email, 200).toLowerCase();
      let hit = reviewers.find((x) => x.user_id && x.user_id === p.user_id)
        || (email && reviewers.find((x) =>
          clean(x.invited_email, 200).toLowerCase() === email));
      if (!hit) {
        const names = new Set([normName(p.display_name),
          normName(p.business_name),
          normName(account.display_name)].filter(Boolean));
        // Province/city on the pilot row can differ from the reviewer
        // profile (editor defaults, desk account, nearby home city),
        // so a unique verified-reviewer name is the anchor and the
        // strength checks below decide.
        const named = reviewers.filter((x) =>
          names.has(normName(x.display_name)));
        const adminHat = account.role === "platform_admin" ||
          account.role === "province_admin" ||
          account.province_admin_code === p.province;
        const strong = named.filter((x) =>
          (normName(x.city) === normName(p.city) &&
            x.province === p.province) || adminHat ||
          normName(account.display_name) === normName(x.display_name) ||
          (normName(p.display_name) === normName(x.display_name) &&
            x.province === p.province));
        if (strong.length === 1) hit = strong[0];
      }
      if (hit) matches.set(p.id || p.user_id, hit);
    }
  } catch { /* fall through: pilot.verified alone decides */ }
  return matches;
}
const trustedFor = (p, matches) =>
  !!p && (matches.get(p.id) || matches.get(p.user_id));
const effectivelyVerified = (p, matches) =>
  !!p && !p.suspended && (!!p.verified || !!trustedFor(p, matches));
// A trusted reviewer's coordinates may fill a missing pilot pin
// only when they are for the same service city/province. Reviewer
// home/service-area pins never carry into Hire a Pilot.
function withReviewerPins(p, matches) {
  const prov = trustedFor(p, matches);
  const sameCity = prov && normName(prov.city) === normName(p.city) &&
    prov.province === p.province;
  return { ...p, service_areas: [],
    lat: p.lat ?? (sameCity ? prov.lat ?? null : null),
    lng: p.lng ?? (sameCity ? prov.lng ?? null : null) };
}

export async function pilotPublic(req, res, user) {
  try {
    const slug = clean(req.body?.slug, 100);
    const rows = slug
      ? await db(`pilot_profiles?slug=eq.${encodeURIComponent(slug)}&select=*`)
      // No suspended=eq.false pre-filter: a legacy row with
      // suspended=null would be excluded before effectivelyVerified
      // (which treats null as not suspended) ever sees it.
      : await db("pilot_profiles?select=*&order=display_name");
    const trusted = await trustedReviewerMatches(rows);
    const visible = (rows || [])
      .filter((p) => effectivelyVerified(p, trusted))
      .map((p) => ({ ...withReviewerPins(p, trusted), verified: true,
        trusted_reviewer: !p.verified && !!trustedFor(p, trusted) }));
    const pilots = await loadPilots(visible);
    pilots.forEach((p, i) => { p.trustedReviewer = !!visible[i].trusted_reviewer;
      p.isMine = !!user?.id && visible[i].user_id === user.id; });
    return res.status(200).json({ pilots });
  } catch (e) {
    if (isMissingTable(e))
      return res.status(200).json({ pilots: [], installing: true });
    console.error("pilot public failed", e);
    return res.status(500).json({ error: "pilot_failed" });
  }
}

async function scopeOf(user) {
  const [me] = await db(
    `profiles?id=eq.${user.id}&select=role,email,province_admin_code`);
  const codes = new Set();
  if (me?.province_admin_code) codes.add(me.province_admin_code);
  const rows = await db(`provinces?admin_user_id=eq.${user.id}&select=code`)
    .catch(() => []);
  (rows || []).forEach((r) => codes.add(r.code));
  return {
    me,
    isAdmin: me?.role === "platform_admin",
    desk: [...codes][0] || null,
    codes: [...codes],
  };
}

async function myPilotRow(userId) {
  const [row] = await db(`pilot_profiles?user_id=eq.${userId}&select=*`);
  return row || null;
}

// Per-user archive/delete view state for pilot inquiries: the
// pilot, platform admin and province desk each manage only
// their own view; nobody deletes anyone else's copy.
async function applyInquiryViews(rows, userId) {
  const list = rows || [];
  if (!list.length) return list;
  const views = await db(
    `pilot_inquiry_views?user_id=eq.${userId}&inquiry_id=in.(${list.map((q) => q.id).join(",")})&select=inquiry_id,archived_at,deleted_at`)
    .catch(() => []);
  const byId = new Map((views || []).map((v) => [v.inquiry_id, v]));
  return list.filter((q) => !byId.get(q.id)?.deleted_at)
    .map((q) => ({ ...q, archived: Boolean(byId.get(q.id)?.archived_at) }));
}
async function pilotMine(req, res, user) {
  try {
    const row = await myPilotRow(user.id);
    if (!row) return res.status(200).json({ pilot: null, inquiries: [] });
    const trusted = await trustedReviewerMatches([row]);
    const effective = effectivelyVerified(row, trusted);
    const [pilot] = await loadPilots(
      [{ ...withReviewerPins(row, trusted), verified: effective }]);
    pilot.trustedReviewer = effective && !row.verified;
    pilot.isMine = true;
    const inquiries = await db(
      `pilot_inquiries?pilot_id=eq.${row.id}&select=*&order=created_at.desc&limit=100`);
    return res.status(200).json({ pilot,
      inquiries: await applyInquiryViews(inquiries, user.id) });
  } catch (e) {
    if (isMissingTable(e)) return installing(res);
    console.error("pilot mine failed", e);
    return res.status(500).json({ error: "pilot_failed" });
  }
}

async function pilotSave(req, res, user) {
  const b = req.body || {};
  const name = clean(b.display_name, 120);
  const city = clean(b.city, 80);
  const province = clean(b.province, 2).toUpperCase();
  if (!name || !city || !PROVINCES.includes(province))
    return res.status(400).json({ error: "invalid_profile",
      message: "Enter your display name, city, and province." });
  const services = (Array.isArray(b.services) ? b.services : []).slice(0, 20)
    .map((s, i) => ({
      category_key: PILOT_CATEGORIES.includes(s.category_key)
        ? s.category_key : "other",
      title: clean(s.title, 120),
      description: clean(s.description, 600) || null,
      price_cents: s.price_unit === "quote" || s.price_cents == null ||
        s.price_cents === "" ? null
        : Math.max(0, Math.min(100000000, Math.round(+s.price_cents || 0))),
      price_unit: ["flat", "hour", "quote"].includes(s.price_unit)
        ? s.price_unit : "quote",
      is_active: s.active !== false, sort_order: i,
      _id: clean(s.id, 40), _photo_data_url: s.photo_data_url || "",
      _photo_remove: !!s.photo_remove,
      _stock_photo_id: s.stock_photo_id == null ? null : +s.stock_photo_id,
    }))
    .filter((s) => s.title);
  if (services.some(isForbiddenPilotService))
    return res.status(400).json({ error: "reviewer_service_not_allowed",
      message: "Flight reviews and training are listed in the flight-reviewer network, not Hire a Pilot. Remove that service and list drone work only." });
  if (!services.length)
    return res.status(400).json({ error: "service_required",
      message: "Add at least one service you offer." });
  if (services.some((x) => x._stock_photo_id != null &&
      !(PILOT_STOCK_PHOTOS[x.category_key] || [])
        .includes(x._stock_photo_id)))
    return res.status(400).json({ error: "invalid_stock_photo",
      message: "Choose a stock photo for this service type, or upload your own." });
  if (services.some((x) => x.price_unit !== "quote" && !(x.price_cents > 0)))
    return res.status(400).json({ error: "price_required",
      message: "Enter a price for flat-rate or hourly services, or choose Request quote." });
  const photo = parsePilotPhoto(b.photo_data_url);
  if (photo?.error)
    return res.status(400).json({ error: "invalid_photo", message: photo.error });
  const servicePhotos = services.map((s) => parsePilotPhoto(s._photo_data_url));
  const badServicePhoto = servicePhotos.find((x) => x?.error);
  if (badServicePhoto)
    return res.status(400).json({ error: "invalid_service_photo",
      message: badServicePhoto.error });
  // Extra service-area pins are retired: ignore any submitted areas.
  const areas = [];
  let stage = "load_existing";
  try {
    const existing = await myPilotRow(user.id);
    const priorServices = existing ? await db(
      `pilot_services?pilot_id=eq.${existing.id}&select=*`).catch(() => []) : [];
    const priorById = new Map((priorServices || []).map((x) => [x.id, x]));
    const priorByTitle = new Map((priorServices || []).map((x) =>
      [`${x.category_key}|${normName(x.title)}`, x]));
    let slug = existing?.slug;
    if (!slug) {
      const base = slugify(name) + "-" + slugify(city);
      slug = base;
      for (let i = 2; i < 50; i++) {
        const clash = await db(
          `pilot_profiles?slug=eq.${encodeURIComponent(slug)}&select=id`);
        if (!clash?.length) break;
        slug = i === 49 ? `${base}-${String(user.id).slice(0, 8)}`
          : `${base}-${i}`;
      }
    }
    const trusted = await trustedReviewerMatches(
      [{ id: existing?.id, user_id: user.id, display_name: name,
         city, province }]);
    let uploadedPhotoUrl = null;
    if (photo) {
      stage = "upload_photo";
      await ensurePilotPhotoBucket();
      const path = `${user.id}/avatar-${Date.now()}.${photo.ext}`;
      const up = await fetch(
        `${env("SUPABASE_URL")}/storage/v1/object/${PILOT_PHOTO_BUCKET}/${path}`,
        { method: "POST", headers: pilotStorageHeaders({
            "Content-Type": photo.mime, "x-upsert": "true",
            "cache-control": "31536000" }), body: photo.bytes });
      if (!up.ok) {
        const text = await up.text().catch(() => "");
        throw new Error(`pilot photo upload: ${up.status} ${text.slice(0, 200)}`);
      }
      uploadedPhotoUrl =
        `${env("SUPABASE_URL")}/storage/v1/object/public/${PILOT_PHOTO_BUCKET}/${path}`;
    }
    const uploadedServicePhotoUrls = [];
    try {
      for (let i = 0; i < services.length; i++) {
        const prior = priorById.get(services[i]._id) ||
          priorByTitle.get(`${services[i].category_key}|${normName(services[i].title)}`);
        let url = services[i]._photo_remove ? null
          : services[i]._stock_photo_id
            ? pilotStockUrl(services[i]._stock_photo_id)
            : servicePhotoUrl(prior) || null;
        if (servicePhotos[i]) {
          stage = "upload_service_photo";
          await ensurePilotPhotoBucket();
          const path = `${user.id}/service-${Date.now()}-${i}.${servicePhotos[i].ext}`;
          const up = await fetch(
            `${env("SUPABASE_URL")}/storage/v1/object/${PILOT_PHOTO_BUCKET}/${path}`,
            { method: "POST", headers: pilotStorageHeaders({
                "Content-Type": servicePhotos[i].mime, "x-upsert": "true",
                "cache-control": "31536000" }), body: servicePhotos[i].bytes });
          if (!up.ok) {
            const text = await up.text().catch(() => "");
            throw new Error(`service photo upload: ${up.status} ${text.slice(0, 200)}`);
          }
          url = `${env("SUPABASE_URL")}/storage/v1/object/public/${PILOT_PHOTO_BUCKET}/${path}`;
          uploadedServicePhotoUrls.push(url);
        }
        services[i].photo_url = url;
      }
    } catch (e) {
      for (const url of uploadedServicePhotoUrls)
        await deletePilotPhoto(url, user.id);
      if (uploadedPhotoUrl) await deletePilotPhoto(uploadedPhotoUrl, user.id);
      throw e;
    }
    const lat = Number.isFinite(+b.lat) && b.lat !== "" ? +b.lat : null;
    const lng = Number.isFinite(+b.lng) && b.lng !== "" ? +b.lng : null;
    const payload = {
      user_id: user.id, slug, display_name: name,
      business_name: clean(b.business_name, 160) || null,
      city, province,
      lat: lat != null && lat >= 41 && lat <= 84 ? lat : null,
      lng: lng != null && lng >= -142 && lng <= -52 ? lng : null,
      bio: clean(b.bio, 3000) || null,
      // Upload-only: photo_url input is ignored. Preserve an existing
      // stored photo unless replaced by an upload or explicitly removed.
      photo_url: uploadedPhotoUrl || (b.photo_remove ? null
        : existing?.photo_url || null),
      credentials: clean(b.credentials, 600) || null,
      insurance_status: clean(b.insurance_status, 200) || null,
      experience_years: b.experience_years === "" || b.experience_years == null
        ? null : Math.max(0, Math.min(80, Math.round(+b.experience_years || 0))),
      aircraft: clean(b.aircraft, 600) || null,
      languages: (Array.isArray(b.languages) ? b.languages : ["English"])
        .map((x) => clean(x, 40)).filter(Boolean).slice(0, 6),
      availability_note: clean(b.availability_note, 600) || null,
      service_areas: areas,
      accept_inquiries: b.accept_inquiries !== false,
      verified: !!(existing?.verified || trusted.size),
      suspended: !!existing?.suspended,
      updated_at: new Date().toISOString(),
    };
    let row;
    stage = existing ? "update_profile" : "insert_profile";
    try {
      if (existing) {
        [row] = await db(`pilot_profiles?id=eq.${existing.id}`, {
          method: "PATCH", prefer: "return=representation", body: payload });
      } else {
        // Upsert on user_id: a row created by a double-submit/race is
        // updated instead of failing the whole save on the unique key.
        [row] = await db("pilot_profiles?on_conflict=user_id", {
          method: "POST", prefer: "return=representation,resolution=merge-duplicates",
          body: payload });
      }
      if (!row?.id) throw new Error("pilot profile write returned no row");
    } catch (e) {
      if (uploadedPhotoUrl) await deletePilotPhoto(uploadedPhotoUrl, user.id);
      for (const url of uploadedServicePhotoUrls)
        await deletePilotPhoto(url, user.id);
      throw e;
    }
    // Replace services insert-first: if the insert fails the old
    // services stay intact instead of being deleted first.
    const oldServices = priorServices;
    stage = "insert_services";
    const serviceRows = services.map(({ _id, _photo_data_url, _photo_remove, _stock_photo_id, ...s }) =>
      ({ ...s, pilot_id: row.id }));
    try {
      await db("pilot_services", { method: "POST", body: serviceRows });
    } catch (e) {
      // Until the photo_url migration runs, persist the uploaded
      // photo in a stripped-on-read description marker so saving a
      // service photo still works end to end.
      if (!/photo_url|PGRST204|column/i.test(e?.message || "")) {
        for (const url of uploadedServicePhotoUrls)
          await deletePilotPhoto(url, user.id);
        throw e;
      }
      await db("pilot_services", { method: "POST", body: serviceRows.map(
        ({ photo_url, ...s }) => ({ ...s,
          description: [s.description,
            photo_url ? `[[dmc-service-photo:${photo_url}]]` : ""]
            .filter(Boolean).join("\n") || null })) });
    }
    const oldIds = (oldServices || []).map((x) => x.id).filter(Boolean);
    let cleanupWarning = null;
    if (oldIds.length) {
      stage = "remove_old_services";
      try {
        await db(`pilot_services?id=in.(${oldIds.join(",")})`,
          { method: "DELETE" });
      } catch {
        // Profile + new services are already saved. A cleanup hiccup
        // must not report "couldn't save" (that caused duplicate
        // retries); retry once, then surface a warning only.
        try {
          await db(`pilot_services?id=in.(${oldIds.join(",")})`,
            { method: "DELETE" });
        } catch { cleanupWarning = "old_services_cleanup_pending"; }
      }
    }
    // Pilot is its own account type: only a plain candidate is
    // re-typed; reviewer/admin/desk hats are never removed.
    let me = null;
    try {
      ({ me } = await scopeOf(user));
      if (me?.role === "candidate")
        await db(`profiles?id=eq.${user.id}`, {
          method: "PATCH", body: { role: "pilot" } }).catch(() => {});
    } catch { /* saved already; account-type sync is best effort */ }
    stage = "readback";
    let pilot = null;
    try { [pilot] = await loadPilots([row]); } catch { pilot = null; }
    if (!pilot || !(pilot.services || []).length)
      pilot = publicPilot(row, services.map((x, i) => ({
        id: `saved-${i}`, ...x })));
    pilot.trustedReviewer = !!row.verified && !existing?.verified;
    if ((uploadedPhotoUrl || b.photo_remove) && existing?.photo_url &&
        existing.photo_url !== uploadedPhotoUrl)
      await deletePilotPhoto(existing.photo_url, user.id);
    const retainedServicePhotos = new Set(
      services.map((x) => x.photo_url).filter(Boolean));
    for (const old of priorServices || []) {
      const url = servicePhotoUrl(old);
      if (url && !retainedServicePhotos.has(url))
        await deletePilotPhoto(url, user.id);
    }
    return res.status(200).json({ ok: true, pilot,
      ...(cleanupWarning ? { warning: cleanupWarning } : {}),
      account_type: me?.role === "candidate" ? "pilot" : me?.role });
  } catch (e) {
    if (isMissingTable(e)) return installing(res);
    console.error("pilot save failed", stage, e);
    return res.status(500).json({ error: "pilot_save_failed", stage,
      detail: clean(e?.message, 300) || undefined,
      message: "Your pilot profile couldn't be saved. Please try again." });
  }
}

async function pilotServiceOrder(req, res, user) {
  const ids = (Array.isArray(req.body?.service_ids)
    ? req.body.service_ids : []).map((x) => clean(x, 40)).filter(Boolean);
  if (!ids.length || ids.length > 20 || new Set(ids).size !== ids.length)
    return res.status(400).json({ error: "invalid_service_order",
      message: "Service order could not be saved." });
  try {
    const pilot = await myPilotRow(user.id);
    if (!pilot) return res.status(404).json({ error: "pilot_not_found",
      message: "Create your pilot profile first." });
    const mine = await db(
      `pilot_services?pilot_id=eq.${pilot.id}&select=id,sort_order`);
    const mineIds = new Set((mine || []).map((x) => x.id));
    if (ids.length !== mineIds.size || ids.some((id) => !mineIds.has(id)))
      return res.status(400).json({ error: "invalid_service_order",
        message: "Service order could not be saved. Refresh and try again." });
    for (let i = 0; i < ids.length; i++) {
      const [row] = await db(
        `pilot_services?id=eq.${ids[i]}&pilot_id=eq.${pilot.id}`, {
          method: "PATCH", prefer: "return=representation",
          body: { sort_order: i } });
      if (!row || row.sort_order !== i)
        throw new Error("service order update returned no row");
    }
    const [fresh] = await loadPilots([pilot]);
    return res.status(200).json({ ok: true, pilot: fresh || null,
      service_ids: ids });
  } catch (e) {
    if (isMissingTable(e)) return installing(res);
    console.error("pilot service order failed", e);
    return res.status(500).json({ error: "pilot_service_order_failed",
      message: "Service order couldn't be saved. Please try again." });
  }
}

async function pilotInquiry(req, res, user) {
  const b = req.body || {};
  const bot = await pilotContactBotCheck(req, { signedIn: !!user?.email });
  if (bot?.honeypot) return res.status(200).json({ ok: true }); // silent drop
  if (bot) return res.status(bot.status).json(bot);
  const name = clean(b.requester_name || user?.name, 120);
  const email = clean(b.requester_email || user?.email, 200).toLowerCase();
  const message = clean(b.message, 4000);
  const slug = clean(b.slug, 100);
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !message || !slug)
    return res.status(400).json({ error: "invalid_inquiry",
      message: "Enter your name, a valid email, and a message for the pilot." });
  try {
    const [pilot] = await db(
      `pilot_profiles?slug=eq.${encodeURIComponent(slug)}&select=*`);
    const trusted = await trustedReviewerMatches([pilot]);
    if (!pilot || !effectivelyVerified(pilot, trusted) ||
        pilot.accept_inquiries === false)
      return res.status(404).json({ error: "pilot_unavailable",
        message: "This pilot isn't accepting messages right now." });
    if (user && pilot.user_id === user.id)
      return res.status(400).json({ error: "own_profile",
        message: "This is your own pilot profile." });
    const since = new Date(Date.now() - 3600e3).toISOString();
    const recent = await db(
      `pilot_inquiries?requester_email=eq.${encodeURIComponent(email)}` +
      `&created_at=gte.${since}&select=id`);
    if ((recent || []).length >= 5)
      return res.status(429).json({ error: "rate_limited",
        message: "Too many messages — please wait an hour and try again." });
    const [row] = await db("pilot_inquiries", {
      method: "POST", prefer: "return=representation",
      body: {
        pilot_id: pilot.id,
        requester_user_id: user?.id || null,
        requester_name: name, requester_email: email,
        requester_phone: clean(b.requester_phone, 40) || null,
        service_title: clean(b.service_title, 160) || null,
        category_key: PILOT_CATEGORIES.includes(b.category_key) &&
          !isForbiddenPilotService(b) ? b.category_key : null,
        location: clean(b.location, 160) || null,
        preferred_date: /^\d{4}-\d{2}-\d{2}$/.test(b.preferred_date || "")
          ? b.preferred_date : null,
        budget: clean(b.budget, 80) || null,
        message,
      } });
    // Notify the pilot (and admin) from hello@; contact details go
    // only to the pilot/admin, never public.
    const [owner] = await db(
      `profiles?id=eq.${pilot.user_id}&select=email,display_name`);
    const url = `${siteUrl()}/hire-a-pilot/profile`;
    const subject = `New direct message for ${pilot.display_name} — Hire a Pilot / Nouveau message direct pour ${pilot.display_name} — Embaucher un pilote`;
    const text = `${name} sent you a direct Hire a Pilot message on Drone Map Canada. Reply to this email to answer them directly.\n\n` +
      `Service: ${row.service_title || "General inquiry"}\n` +
      `Location: ${row.location || "Not specified"}\n` +
      `Preferred date: ${row.preferred_date || "Flexible"}\n` +
      `Budget: ${row.budget || "Not specified"}\n\n${message}\n\n` +
      `Reply to ${name} at ${email}${row.requester_phone ? " or " + row.requester_phone : ""}, ` +
      `or view it in your pilot profile: ${url}\n\n` +
      `--- Français ---\n${name} vous a envoyé un message direct Embaucher un pilote sur Drone Map Canada. Répondez à ce courriel pour lui répondre directement.\n\n` +
      `Service : ${row.service_title || "Demande générale"}\n` +
      `Lieu : ${row.location || "Non précisé"}\n` +
      `Date préférée : ${row.preferred_date || "Flexible"}\n` +
      `Budget : ${row.budget || "Non précisé"}\n\n${message}\n\n` +
      `Répondez à ${name} à ${email}${row.requester_phone ? " ou au " + row.requester_phone : ""}, ` +
      `ou consultez votre profil de pilote : ${url}`;
    const html = `<p><b>${escH(name)}</b> sent you a direct Hire a Pilot message on Drone Map Canada. <b>Reply to this email to answer them directly.</b></p>` +
      `<p>Service: ${escH(row.service_title || "General inquiry")}<br>` +
      `Location: ${escH(row.location || "Not specified")}<br>` +
      `Preferred date: ${row.preferred_date || "Flexible"}<br>` +
      `Budget: ${escH(row.budget || "Not specified")}</p><p>${escH(message)}</p>` +
      `<p>Reply to ${escH(name)} at ${escH(email)}, or view it in your pilot profile: ` +
      `<a href="${url}">${url}</a></p><hr><div lang="fr-CA">` +
      `<p><b>${escH(name)}</b> vous a envoyé un message direct Embaucher un pilote sur Drone Map Canada. <b>Répondez à ce courriel pour lui répondre directement.</b></p>` +
      `<p>Service : ${escH(row.service_title || "Demande générale")}<br>` +
      `Lieu : ${escH(row.location || "Non précisé")}<br>` +
      `Date préférée : ${row.preferred_date || "Flexible"}<br>` +
      `Budget : ${escH(row.budget || "Non précisé")}</p><p>${escH(message)}</p>` +
      `<p>Répondez à ${escH(name)} à ${escH(email)}, ou consultez votre profil de pilote : ` +
      `<a href="${url}">${url}</a></p></div>`;
    if (owner?.email)
      await sendEmail({ to: owner.email, subject, text, html, replyToOverride: email }).catch(() => {});
    await sendEmail({ to: "admin@dronemapcanada.ca",
      subject: `[Hire a Pilot] ${subject}`, text, html }).catch(() => {});
    return res.status(200).json({ ok: true, inquiry_id: row.id });
  } catch (e) {
    if (isMissingTable(e)) return installing(res);
    console.error("pilot inquiry failed", e);
    return res.status(500).json({ error: "inquiry_failed",
      message: "Your message couldn't be sent. Please try again." });
  }
}

async function pilotInquiryStatus(req, res, user) {
  const id = clean(req.body?.inquiry_id, 40);
  const status = clean(req.body?.status, 20);
  if (!/^[0-9a-f-]{36}$/i.test(id) ||
      !["new", "contacted", "closed"].includes(status))
    return res.status(400).json({ error: "invalid_status" });
  try {
    const mine = await myPilotRow(user.id);
    const { isAdmin } = await scopeOf(user);
    const [inq] = await db(`pilot_inquiries?id=eq.${id}&select=*`);
    if (!inq || (!isAdmin && (!mine || inq.pilot_id !== mine.id)))
      return res.status(403).json({ error: "pilot_only" });
    await db(`pilot_inquiries?id=eq.${id}`,
      { method: "PATCH", body: { status } });
    return res.status(200).json({ ok: true, status });
  } catch (e) {
    if (isMissingTable(e)) return installing(res);
    return res.status(500).json({ error: "inquiry_failed" });
  }
}

async function pilotInquiryView(req, res, user) {
  const id = clean(req.body?.inquiry_id, 40);
  const view = clean(req.body?.view, 20);
  if (!/^[0-9a-f-]{36}$/i.test(id) ||
      !["archive", "unarchive", "delete"].includes(view))
    return res.status(400).json({ error: "invalid_view" });
  try {
    const mine = await myPilotRow(user.id);
    const { isAdmin, codes } = await scopeOf(user);
    const [inq] = await db(`pilot_inquiries?id=eq.${id}&select=*`);
    if (!inq) return res.status(404).json({ error: "not_found" });
    let allowed = isAdmin || (mine && inq.pilot_id === mine.id);
    if (!allowed && codes.length) {
      const [pilot] = await db(
        `pilot_profiles?id=eq.${inq.pilot_id}&select=province`);
      allowed = Boolean(pilot && codes.includes(pilot.province));
    }
    if (!allowed) return res.status(403).json({ error: "pilot_only" });
    const now = new Date().toISOString();
    const patch = view === "archive" ? { archived_at: now }
      : view === "unarchive" ? { archived_at: null }
      : { deleted_at: now, archived_at: null };
    await db("pilot_inquiry_views?on_conflict=user_id,inquiry_id",
      { method: "POST", prefer: "resolution=merge-duplicates",
        body: { user_id: user.id, inquiry_id: id, ...patch } });
    return res.status(200).json({ ok: true, view });
  } catch (e) {
    if (isMissingTable(e)) return installing(res);
    console.error("pilot inquiry view failed", e);
    return res.status(500).json({ error: "inquiry_failed" });
  }
}
async function pilotAdminList(req, res, user) {
  try {
    const { isAdmin, desk, codes } = await scopeOf(user);
    if (!isAdmin && !codes.length)
      return res.status(403).json({ error: "admin_only" });
    const rows = await db("pilot_profiles?select=*&order=created_at.desc");
    const scoped = isAdmin ? rows : (rows || []).filter((p) =>
      codes.includes(p.province));
    const pilots = await loadPilots(scoped || []);
    const ids = (scoped || []).map((p) => p.id);
    let inquiries = [];
    if (ids.length)
      inquiries = await db(
        `pilot_inquiries?pilot_id=in.(${ids.join(",")})&select=*&order=created_at.desc&limit=200`);
    // Account emails for admin/desk follow-up only.
    const userIds = [...new Set((scoped || []).map((p) => p.user_id))];
    const profiles = userIds.length ? await db(
      `profiles?id=in.(${userIds.join(",")})&select=id,email,role`) : [];
    const byId = new Map((profiles || []).map((x) => [x.id, x]));
    const trusted = await trustedReviewerMatches(scoped);
    pilots.forEach((p, i) => {
      p.rawVerified = !!scoped[i].verified;
      p.trustedReviewer = !scoped[i].verified &&
        effectivelyVerified(scoped[i], trusted);
      p.verified = effectivelyVerified(scoped[i], trusted);
      p.accountEmail = byId.get(scoped[i].user_id)?.email || "";
      p.accountRole = byId.get(scoped[i].user_id)?.role || "";
    });
    return res.status(200).json({ pilots,
      inquiries: await applyInquiryViews(inquiries, user.id),
      scope: isAdmin ? "all" : desk });
  } catch (e) {
    if (isMissingTable(e))
      return res.status(200).json({ pilots: [], inquiries: [], installing: true });
    console.error("pilot admin list failed", e);
    return res.status(500).json({ error: "pilot_failed" });
  }
}

async function pilotAdminModerate(req, res, user) {
  const { isAdmin } = await scopeOf(user);
  if (!isAdmin) return res.status(403).json({ error: "platform_admin_only" });
  const id = clean(req.body?.pilot_id, 40);
  if (!/^[0-9a-f-]{36}$/i.test(id))
    return res.status(400).json({ error: "invalid_pilot" });
  const patch = {};
  if (typeof req.body.verified === "boolean") patch.verified = req.body.verified;
  if (typeof req.body.suspended === "boolean") patch.suspended = req.body.suspended;
  if (!Object.keys(patch).length)
    return res.status(400).json({ error: "nothing_to_change" });
  try {
    const [row] = await db(`pilot_profiles?id=eq.${id}`, {
      method: "PATCH", prefer: "return=representation",
      body: { ...patch, updated_at: new Date().toISOString() } });
    if (!row) return res.status(404).json({ error: "pilot_not_found" });
    await logAudit({ user, province: row.province,
      action: patch.suspended ? "pilot_suspend"
        : patch.verified ? "pilot_verify" : "pilot_moderate",
      target: row.display_name }).catch(() => {});
    const [pilot] = await loadPilots([row]);
    return res.status(200).json({ ok: true, pilot });
  } catch (e) {
    if (isMissingTable(e)) return installing(res);
    return res.status(500).json({ error: "pilot_failed" });
  }
}

export async function handlePilots(req, res, user) {
  const action = String(req.body?.action || "");
  if (action === "pilot_public") return pilotPublic(req, res, user);
  if (action === "pilot_inquiry") return pilotInquiry(req, res, user);
  if (!user?.email)
    return res.status(401).json({ error: "sign_in_required" });
  if (action === "pilot_mine") return pilotMine(req, res, user);
  if (action === "pilot_save") return pilotSave(req, res, user);
  if (action === "pilot_service_order")
    return pilotServiceOrder(req, res, user);
  if (action === "pilot_inquiry_status")
    return pilotInquiryStatus(req, res, user);
  if (action === "pilot_inquiry_view")
    return pilotInquiryView(req, res, user);
  if (action === "pilot_admin_list") return pilotAdminList(req, res, user);
  if (action === "pilot_admin_moderate")
    return pilotAdminModerate(req, res, user);
  return res.status(400).json({ error: "unknown_action" });
}
