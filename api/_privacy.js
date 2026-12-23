// Scoped replacements for every direct browser table access.
// The browser keeps Supabase Auth only; provider/profile/service/review
// reads and writes go through service-role API actions that authorize
// the signed-in user and return explicit safe columns. This is the
// prerequisite for revoking anon/authenticated table grants.
import { db } from "./_lib.js";
import { PROVINCES } from "./_onboarding.js";
import { logAudit } from "./_audit.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clean = (v, n = 500) => String(v ?? "").trim().slice(0, n);
const nullableClean = (v, n = 500) => clean(v, n) || null;
const finiteOrNull = (v, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
};
const intOrNull = (v, min, max) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
};
const stringList = (v, maxItems = 20, maxLen = 160) =>
  Array.isArray(v)
    ? [...new Set(v.map((x) => clean(x, maxLen)).filter(Boolean))].slice(0, maxItems)
    : [];

const PROFILE_COLS = "id,email,display_name,phone,role,province_admin_code,created_at";
const PROVIDER_COLS =
  "id,user_id,display_name,city,province,lat,lng,bio,years_experience," +
  "verified,suspended,rating,review_count,avatar_url,credentials,languages," +
  "service_area,service_areas,availability,pilot_certificate,roc_a_examiner," +
  "charge_taxes,tax_rates,created_at,industry_since_year,reviewer_since_year";
const PROVIDER_COLS_FALLBACK = PROVIDER_COLS
  .replace(",service_areas", "")
  .replace(",industry_since_year,reviewer_since_year", "");
const SERVICE_COLS =
  "id,provider_id,provider_user_id,provider_name,title,description,includes," +
  "service_type,offering_key,price_cents,price_unit,duration_min,is_active," +
  "province,city,lat,lng,image_url,tags,sort_order,rating,review_count," +
  "bookings_count,created_at";

async function selectProvider(where) {
  for (const cols of [PROVIDER_COLS, PROVIDER_COLS_FALLBACK]) {
    try {
      const rows = await db(`provider_profiles?${where}&select=${cols}`);
      return rows?.[0] || null;
    } catch (e) {
      if (!/service_areas|industry_since_year|reviewer_since_year|column/i.test(e.message || ""))
        throw e;
    }
  }
  return null;
}

async function writeWithOptionalColumns(path, method, body, prefer) {
  const payload = { ...body };
  for (let i = 0; i < 6; i++) {
    try {
      return await db(path, { method, body: payload, prefer });
    } catch (e) {
      const m = String(e.message || "");
      const col = (m.match(/Could not find the '([^']+)' column/) ||
        m.match(/column \"?([a-z_]+)\"? (?:of relation \"[^\"]+\" )?does not exist/))?.[1];
      if (!col || !(col in payload)) throw e;
      delete payload[col];
    }
  }
  throw new Error("write_failed");
}

async function me(user) {
  const [profile] = await db(`profiles?id=eq.${user.id}&select=${PROFILE_COLS}`)
    .catch(() => []);
  return profile || null;
}

async function ownProvider(user, providerId) {
  const provider = providerId && UUID.test(providerId)
    ? await selectProvider(`id=eq.${providerId}`)
    : await selectProvider(`user_id=eq.${user.id}`);
  if (!provider) return null;
  return provider.user_id === user.id ? provider : null;
}

function providerPatch(input = {}) {
  const patch = {};
  if ("display_name" in input) patch.display_name = clean(input.display_name, 160);
  if ("city" in input) patch.city = clean(input.city, 120);
  if ("lat" in input) patch.lat = finiteOrNull(input.lat, -90, 90);
  if ("lng" in input) patch.lng = finiteOrNull(input.lng, -180, 180);
  if ("bio" in input) patch.bio = nullableClean(input.bio, 3000);
  if ("years_experience" in input)
    patch.years_experience = intOrNull(input.years_experience, 0, 80) || 0;
  if ("industry_since_year" in input)
    patch.industry_since_year = intOrNull(input.industry_since_year, 1950, 2100);
  if ("reviewer_since_year" in input)
    patch.reviewer_since_year = intOrNull(input.reviewer_since_year, 1950, 2100);
  if ("service_area" in input) patch.service_area = nullableClean(input.service_area, 500);
  if ("pilot_certificate" in input)
    patch.pilot_certificate = input.pilot_certificate === "level_1_complex"
      ? "level_1_complex" : "advanced_ops";
  if ("roc_a_examiner" in input) patch.roc_a_examiner = Boolean(input.roc_a_examiner);
  // Credentials are server-derived from certificate + ROC-A state;
  // client-supplied credential text is never trusted.
  return patch;
}

const derivedCredentials = (cert, roc) => [
  "Transport Canada Flight Reviewer",
  cert === "level_1_complex"
    ? "Level 1 Complex with Flight Reviewer Rating"
    : "Advanced Operations with Flight Reviewer Rating",
  ...(roc ? ["ROC-A Examiner"] : []),
];

const OFFERINGS = {
  "roc-a": ["ROC-A Exam", "roc_a_exam"],
  "l1-review": ["Level 1 Complex Flight Review", "flight_review"],
  "l1-prep": ["Level 1 Prep Training", "prep_session"],
  "adv-review": ["Advanced Flight Review", "flight_review"],
  "adv-prep": ["Advanced Prep Training", "prep_session"],
  "sfoc-prep": ["SFOC Preparation", "training"],
};

export async function handlePrivacy(req, res, user) {
  const action = req.body?.action;
  try {
    if (action === "priv_me") {
      const profile = await me(user);
      const provider = await selectProvider(`user_id=eq.${user.id}`);
      const services = provider
        ? await db(`services?provider_id=eq.${provider.id}&select=${SERVICE_COLS}&order=created_at`)
          .catch(async () => db(
            `services?provider_id=eq.${provider.id}&select=${SERVICE_COLS.replace(",sort_order", "")}&order=created_at`))
        : [];
      return res.status(200).json({ ok: true, profile, provider, services: services || [] });
    }

    if (action === "priv_provider_create") {
      const existing = await selectProvider(`user_id=eq.${user.id}`);
      if (existing) return res.status(200).json({ ok: true, provider: existing, existing: true });
      const province = clean(req.body.province, 2).toUpperCase();
      const displayName = clean(req.body.display_name, 160);
      const city = clean(req.body.city, 120);
      if (!PROVINCES.includes(province) || !displayName || !city)
        return res.status(400).json({ error: "invalid_provider",
          message: "Enter your name, city, and province to create your reviewer profile." });
      const patch = providerPatch(req.body);
      patch.credentials = derivedCredentials(patch.pilot_certificate,
        patch.roc_a_examiner);
      const invited = await db(
        `provider_profiles?user_id=is.null&invited_email=eq.${encodeURIComponent(String(user.email || "").toLowerCase())}&select=id`)
        .catch(() => []);
      if (invited?.length === 1) {
        await writeWithOptionalColumns(
          `provider_profiles?id=eq.${invited[0].id}`, "PATCH",
          { ...patch, user_id: user.id, invited_email: null,
            display_name: displayName, province, city, availability: [] });
        return res.status(200).json({ ok: true, claimed_invited: true,
          provider: await selectProvider(`id=eq.${invited[0].id}`) });
      }
      const rows = await writeWithOptionalColumns("provider_profiles", "POST", {
        ...patch,
        user_id: user.id,
        display_name: displayName,
        province,
        city,
        verified: false,
        suspended: false,
        availability: [],
      }, "return=representation");
      const provider = rows?.[0]
        ? await selectProvider(`id=eq.${rows[0].id}`) : null;
      if (!provider) throw new Error("provider_create_failed");
      return res.status(200).json({ ok: true, provider });
    }

    if (action === "priv_provider_update") {
      const provider = await ownProvider(user, req.body.provider_id);
      if (!provider) return res.status(403).json({ error: "provider_only",
        message: "You can only update your own reviewer profile." });
      const patch = providerPatch(req.body.patch || {});
      patch.credentials = derivedCredentials(
        patch.pilot_certificate || provider.pilot_certificate,
        "roc_a_examiner" in patch ? patch.roc_a_examiner : provider.roc_a_examiner);
      if (patch.display_name === "" || patch.city === "")
        return res.status(400).json({ error: "invalid_provider",
          message: "Name and city cannot be blank." });
      if (Object.keys(patch).length)
        await writeWithOptionalColumns(
          `provider_profiles?id=eq.${provider.id}`, "PATCH", patch);
      if (req.body.sync_services_location) {
        const city = patch.city || provider.city;
        await db(`services?provider_id=eq.${provider.id}`, {
          method: "PATCH",
          body: { city, lat: patch.lat ?? provider.lat, lng: patch.lng ?? provider.lng },
        }).catch(() => {});
      }
      return res.status(200).json({ ok: true,
        provider: await selectProvider(`id=eq.${provider.id}`) });
    }

    if (action === "priv_service_save") {
      const provider = await ownProvider(user, req.body.provider_id);
      if (!provider) return res.status(403).json({ error: "provider_only",
        message: "You can only manage services on your own profile." });
      const offeringKey = clean(req.body.offering_key, 40);
      const offering = OFFERINGS[offeringKey];
      const priceCents = intOrNull(req.body.price_cents, 1, 100000000);
      const durationMin = intOrNull(req.body.duration_min, 1, 720);
      if (!offering || !priceCents || !durationMin)
        return res.status(400).json({ error: "invalid_service",
          message: "Choose a service and enter your own price and time." });
      const serviceId = UUID.test(req.body.service_id || "") ? req.body.service_id : null;
      let existing = null;
      if (serviceId) {
        [existing] = await db(
          `services?id=eq.${serviceId}&provider_id=eq.${provider.id}&select=id,provider_id,offering_key`);
        if (!existing) return res.status(403).json({ error: "service_only",
          message: "That service does not belong to your profile." });
      } else {
        const duplicates = await db(
          `services?provider_id=eq.${provider.id}&offering_key=eq.${encodeURIComponent(offeringKey)}&select=id,is_active`);
        existing = (duplicates || []).find((s) => s.is_active === false) || null;
        if ((duplicates || []).some((s) => s.is_active !== false))
          return res.status(409).json({ error: "service_exists",
            message: "You already offer this service. Pause or delete the existing one first." });
      }
      const body = {
        provider_id: provider.id,
        provider_user_id: user.id,
        provider_name: provider.display_name,
        title: offering[0],
        description: nullableClean(req.body.description, 2000),
        includes: stringList(req.body.includes, 20, 200),
        service_type: offering[1],
        offering_key: offeringKey,
        price_cents: priceCents,
        price_unit: req.body.price_unit === "hour" ? "hour" : "flat",
        duration_min: durationMin,
        is_active: Boolean(provider.verified && !provider.suspended),
        province: provider.province,
        city: provider.city,
        lat: provider.lat,
        lng: provider.lng,
      };
      const rows = existing
        ? await db(`services?id=eq.${existing.id}&provider_id=eq.${provider.id}`,
            { method: "PATCH", body, prefer: "return=representation" })
        : await db("services", { method: "POST", body, prefer: "return=representation" });
      const service = rows?.[0] || null;
      if (!service) throw new Error("service_save_failed");
      if (offeringKey === "roc-a") {
        const credentials = stringList([
          ...(provider.credentials || []), "ROC-A Examiner"], 12, 120);
        await db(`provider_profiles?id=eq.${provider.id}`, {
          method: "PATCH", body: { roc_a_examiner: true, credentials },
        }).catch(() => {});
      }
      return res.status(200).json({ ok: true, service });
    }

    if (action === "priv_service_update") {
      const provider = await ownProvider(user, req.body.provider_id);
      const serviceId = UUID.test(req.body.service_id || "") ? req.body.service_id : null;
      if (!provider || !serviceId)
        return res.status(403).json({ error: "service_only",
          message: "You can only manage services on your own profile." });
      const [service] = await db(
        `services?id=eq.${serviceId}&provider_id=eq.${provider.id}&select=id,is_active,offering_key`);
      if (!service) return res.status(404).json({ error: "service_not_found" });
      if (req.body.operation === "delete") {
        await db(`services?id=eq.${serviceId}&provider_id=eq.${provider.id}`,
          { method: "DELETE" });
        return res.status(200).json({ ok: true, deleted: true });
      }
      const patch = {};
      if ("price_cents" in req.body) {
        patch.price_cents = intOrNull(req.body.price_cents, 1, 100000000);
        if (!patch.price_cents) return res.status(400).json({ error: "invalid_price" });
      }
      if ("duration_min" in req.body) {
        patch.duration_min = intOrNull(req.body.duration_min, 1, 720);
        if (!patch.duration_min) return res.status(400).json({ error: "invalid_duration" });
      }
      if ("is_active" in req.body) {
        patch.is_active = Boolean(req.body.is_active);
        if (patch.is_active && service.offering_key === "roc-a" &&
            !provider.roc_a_examiner)
          return res.status(403).json({ error: "roc_a_not_enabled",
            message: "Turn on ROC-A Examiner before activating the ROC-A Exam service." });
        if (patch.is_active && (!provider.verified || provider.suspended))
          return res.status(403).json({ error: "not_verified",
            message: "Services go live once your profile is verified and not suspended." });
      }
      if (!Object.keys(patch).length)
        return res.status(400).json({ error: "nothing_to_update" });
      const rows = await db(
        `services?id=eq.${serviceId}&provider_id=eq.${provider.id}`,
        { method: "PATCH", body: patch, prefer: "return=representation" });
      return res.status(200).json({ ok: true, service: rows?.[0] || null });
    }

    if (action === "priv_service_order") {
      const provider = await ownProvider(user, req.body.provider_id);
      const ids = Array.isArray(req.body.service_ids)
        ? req.body.service_ids.filter((id) => UUID.test(id)).slice(0, 50) : [];
      if (!provider || !ids.length)
        return res.status(400).json({ error: "invalid_order" });
      const owned = await db(
        `services?provider_id=eq.${provider.id}&select=id`) || [];
      const ownedIds = new Set(owned.map((s) => s.id));
      if (ids.some((id) => !ownedIds.has(id)))
        return res.status(403).json({ error: "service_only" });
      for (const [sortOrder, id] of ids.entries()) {
        await writeWithOptionalColumns(
          `services?id=eq.${id}&provider_id=eq.${provider.id}`,
          "PATCH", { sort_order: sortOrder });
      }
      return res.status(200).json({ ok: true });
    }

    if (action === "priv_admin_provider_certificate_update") {
      const providerId = UUID.test(req.body.provider_id || "")
        ? req.body.provider_id : null;
      const certificate = clean(req.body.pilot_certificate, 40);
      if (!providerId || !["advanced_ops", "level_1_complex"].includes(certificate))
        return res.status(400).json({ error: "invalid_certificate",
          message: "Choose Advanced Operations or Level 1 Complex with Flight Reviewer Rating." });
      const profile = await me(user);
      if (profile?.role !== "platform_admin")
        return res.status(403).json({ error: "platform_admin_only",
          message: "Only the platform admin can correct a provider's Pilot Certificate type." });
      const provider = await selectProvider(`id=eq.${providerId}`);
      if (!provider) return res.status(404).json({ error: "provider_not_found" });
      const previous = provider.pilot_certificate === "level_1_complex"
        ? "level_1_complex" : "advanced_ops";
      const rows = await db(`provider_profiles?id=eq.${providerId}`, {
        method: "PATCH",
        body: { pilot_certificate: certificate,
          credentials: derivedCredentials(certificate, provider.roc_a_examiner) },
        prefer: "return=representation" });
      if (!rows?.[0] || rows[0].pilot_certificate !== certificate)
        throw new Error("certificate_update_not_confirmed");
      await logAudit({ user, role: profile.role, province: provider.province,
        action: "provider_certificate_update",
        target: provider.display_name || providerId,
        details: `${previous} -> ${certificate}` });
      return res.status(200).json({ ok: true,
        provider: await selectProvider(`id=eq.${providerId}`) });
    }

    if (action === "priv_admin_provider_action") {
      const providerId = UUID.test(req.body.provider_id || "")
        ? req.body.provider_id : null;
      const operation = clean(req.body.operation, 20);
      if (!providerId || !["verify", "unverify", "suspend", "unsuspend", "delete"]
        .includes(operation))
        return res.status(400).json({ error: "invalid_action" });
      const provider = await selectProvider(`id=eq.${providerId}`);
      if (!provider) return res.status(404).json({ error: "provider_not_found" });
      const profile = await me(user);
      if (profile?.role !== "platform_admin")
        return res.status(403).json({ error: "platform_admin_only",
          message: "Only the platform admin can verify, suspend, or delete reviewers." });
      if (operation === "delete") {
        await db(`provider_profiles?id=eq.${providerId}`, { method: "DELETE" });
      } else {
        const patch = operation === "verify" ? { verified: true }
          : operation === "unverify" ? { verified: false }
          : operation === "suspend" ? { suspended: true }
          : { suspended: false };
        await db(`provider_profiles?id=eq.${providerId}`,
          { method: "PATCH", body: patch });
        if (operation === "verify" && req.body.activate_services)
          await db(`services?provider_id=eq.${providerId}`,
            { method: "PATCH", body: { is_active: true } }).catch(() => {});
      }
      await logAudit({ user, role: profile?.role,
        province: provider.province,
        action: `${operation}_provider`,
        target: provider.display_name || providerId,
        details: `${provider.city || ""}, ${provider.province || ""}` });
      return res.status(200).json({ ok: true });
    }

    if (action === "priv_review_moderate") {
      const reviewId = UUID.test(req.body.review_id || "") ? req.body.review_id : null;
      if (!reviewId) return res.status(400).json({ error: "invalid_review" });
      const [review] = await db(
        `reviews?id=eq.${reviewId}&select=id,province,provider_id,candidate_name,rating,status`);
      if (!review) return res.status(404).json({ error: "review_not_found" });
      const profile = await me(user);
      if (profile?.role !== "platform_admin")
        return res.status(403).json({ error: "platform_admin_only",
          message: "Only the platform admin can moderate reviews." });
      const patch = { moderated_by: user.id, moderated_at: new Date().toISOString() };
      if ("status" in req.body) {
        if (!["approved", "rejected", "pending"].includes(req.body.status))
          return res.status(400).json({ error: "invalid_status" });
        patch.status = req.body.status;
      }
      if ("comment" in req.body) patch.comment = nullableClean(req.body.comment, 2000);
      if ("rating" in req.body) {
        patch.rating = intOrNull(req.body.rating, 1, 5);
        if (!patch.rating) return res.status(400).json({ error: "invalid_rating" });
      }
      await writeWithOptionalColumns(`reviews?id=eq.${reviewId}`, "PATCH", patch);
      await logAudit({ user, role: profile?.role, province: review.province,
        action: `review_${patch.status || "edit"}`,
        target: review.provider_id || reviewId,
        details: `${review.candidate_name || ""} ${patch.rating || review.rating || ""}-star` });
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: "unknown_privacy_action" });
  } catch (e) {
    console.error("privacy action failed", action, e);
    return res.status(500).json({ error: "privacy_action_failed",
      message: "That change couldn't be saved — please try again." });
  }
}
