// Provider flight-review locations (2026-12-20). Folded into
// /api/claim-provider as loc_* actions — Vercel functions are 12/12.
// Privacy: public view shows name + city/province; exact address/pin
// only when the provider chose public_precision='exact'. Notes are
// never public — they reach the candidate in the confirmed booking.
import { db, isPlatformAdminEmail } from "./_lib.js";
import { logAudit } from "./_audit.js";

const PROVINCES = ["BC","AB","SK","MB","ON","QC","NB","NS","PE","NL","YT","NT","NU"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clean = (v, n) => String(v ?? "").trim().slice(0, n);
const isMissing = (e) =>
  // Only a genuinely absent table counts as "installing". A broad
  // /provider_locations/ match masked real save errors (e.g. the
  // one-default unique index) as migration_pending.
  /relation .* does not exist|42P01|PGRST205|Could not find the table/i
    .test(e?.message || "");
const installing = (res) => res.status(503).json({
  error: "migration_pending", installing: true,
  message: "Locations are being installed — please try again shortly.",
});

export function publicLocation(r) {
  const exact = r.public_precision === "exact";
  return {
    id: r.id, providerId: r.provider_id, name: r.name,
    city: r.city || "", province: r.province || "",
    precision: exact ? "exact" : "area",
    address: exact ? (r.address || "") : "",
    // Area precision: rounded to ~1 km so the pin shows the
    // neighbourhood, never the exact spot.
    lat: r.lat == null ? null : (exact ? r.lat : Math.round(r.lat * 100) / 100),
    lng: r.lng == null ? null : (exact ? r.lng : Math.round(r.lng * 100) / 100),
    isDefault: !!r.is_default,
  };
}
const fullLocation = (r) => ({
  ...publicLocation(r),
  address: r.address || "", postalCode: r.postal_code || "",
  lat: r.lat, lng: r.lng, notes: r.notes || "",
  providerName: r.provider_name || "",
});

async function scopeOf(user) {
  const [me] = await db(
    `profiles?id=eq.${user.id}&select=role,email,province_admin_code`);
  const codes = new Set();
  if (me?.province_admin_code) codes.add(me.province_admin_code);
  const rows = await db(`provinces?admin_user_id=eq.${user.id}&select=code`)
    .catch(() => []);
  (rows || []).forEach((r) => codes.add(r.code));
  return { me, isAdmin: me?.role === "platform_admin" || isPlatformAdminEmail(user.email), codes: [...codes] };
}
async function myProvider(userId) {
  const [row] = await db(
    `provider_profiles?user_id=eq.${userId}` +
    `&select=id,user_id,display_name,city,province&order=created_at,id&limit=1`);
  return row || null;
}
// The dashboard knows exactly which provider profile it is showing.
// Resolve that profile (owner or platform admin) instead of guessing
// from user_id, which can pick a different/duplicate profile than the
// one on screen and make a saved location "disappear" from the list.
async function resolveProvider(user, providerId) {
  const pid = clean(providerId, 40);
  if (UUID.test(pid)) {
    const [row] = await db(
      `provider_profiles?id=eq.${pid}` +
      `&select=id,user_id,display_name,city,province,invited_email`);
    if (!row) return { error: "provider_not_found" };
    if (row.user_id === user.id) return { prov: row };
    if (row.invited_email && user.email &&
        row.invited_email.toLowerCase() === user.email.toLowerCase())
      return { prov: row };
    const scope = await scopeOf(user);
    if (scope.isAdmin) return { prov: row };
    return { error: "provider_not_found" };
  }
  return { prov: await myProvider(user.id) };
}
async function listMine(providerId) {
  const rows = await db(
    `provider_locations?provider_id=eq.${providerId}&select=*` +
    `&order=is_default.desc,sort_order,created_at`);
  return (rows || []).map(fullLocation);
}

export async function handleLocations(req, res, user) {
  const action = req.body?.action;
  let stage = "start";
  try {
    if (action === "loc_public") {
      const pid = clean(req.body?.provider_id, 40);
      if (!UUID.test(pid)) return res.status(400).json({ error: "provider_required" });
      try {
        // Public pins only for a verified, non-suspended reviewer:
        // an unverified/suspended/deleted-anonymized profile must not
        // leak an exact address/pin to anyone who knows its id.
        const [prov] = await db(
          `provider_profiles?id=eq.${pid}&select=id,verified,suspended`)
          .catch(() => []);
        if (!prov || !prov.verified || prov.suspended)
          return res.status(200).json({ locations: [] });
        const rows = await db(
          `provider_locations?provider_id=eq.${pid}&select=*&order=is_default.desc,sort_order,created_at`);
        return res.status(200).json({ locations: (rows || []).map(publicLocation) });
      } catch (e) {
        if (isMissing(e))
          return res.status(200).json({ locations: [], installing: true });
        throw e;
      }
    }
    if (!user?.id) return res.status(401).json({ error: "sign_in_required" });

    if (action === "loc_mine") {
      const { prov, error } = await resolveProvider(user, req.body?.provider_id);
      if (error) return res.status(404).json({ error,
        message: "We couldn't match this location list to your reviewer profile — refresh and try again." });
      if (!prov) return res.status(200).json({ locations: [], provider: null });
      return res.status(200).json({
        locations: await listMine(prov.id),
        provider: { id: prov.id, city: prov.city, province: prov.province } });
    }

    if (action === "loc_save" || action === "loc_delete") {
      // Owner edits own (exact dashboard profile); platform admin may
      // edit any provider's.
      stage = "resolve_provider";
      const { prov, error: provError } =
        await resolveProvider(user, req.body?.provider_id);
      if (provError || !prov) return res.status(404).json({
        error: "provider_not_found",
        message: "We couldn't match this save to your reviewer profile — refresh My Dashboard and try again. Nothing was saved." });

      if (action === "loc_delete") {
        const id = clean(req.body?.id, 40);
        if (!UUID.test(id)) return res.status(400).json({ error: "id_required" });
        await db(`provider_locations?id=eq.${id}&provider_id=eq.${prov.id}`,
          { method: "DELETE" });
        await logAudit({ user, province: prov.province,
          action: "location_delete", target: prov.display_name || prov.id });
        return res.status(200).json({ ok: true,
          locations: await listMine(prov.id) });
      }

      const b = req.body || {};
      const name = clean(b.name, 120);
      const lat = b.lat === "" || b.lat == null ? null : Number(b.lat);
      const lng = b.lng === "" || b.lng == null ? null : Number(b.lng);
      if (!name)
        return res.status(400).json({ error: "name_required",
          message: "Give this location a name pilots will recognize." });
      if ((lat == null) !== (lng == null) ||
          (lat != null && (!Number.isFinite(lat) || !Number.isFinite(lng) ||
            lat < 41 || lat > 84 || lng < -142 || lng > -52)))
        return res.status(400).json({ error: "invalid_coordinates",
          message: "Those GPS coordinates don't look like a place in Canada — check latitude and longitude." });
      const province = clean(b.province, 2).toUpperCase();
      stage = "existing_list";
      const existing = await db(
        `provider_locations?provider_id=eq.${prov.id}` +
        `&select=id,name,lat,lng,is_default&order=created_at`);
      let id = clean(b.id, 40);
      // A retry of the same named pin updates it instead of creating
      // a duplicate the provider then can't tell apart.
      if (!UUID.test(id) && lat != null) {
        const dupe = (existing || []).find((r) =>
          r.lat != null && Math.abs(r.lat - lat) < 0.000001 &&
          Math.abs(r.lng - lng) < 0.000001 &&
          String(r.name || "").trim().toLowerCase() === name.toLowerCase());
        if (dupe) id = dupe.id;
      }
      if (!UUID.test(id) && (existing || []).length >= 20)
        return res.status(400).json({ error: "too_many_locations",
          message: "You can save up to 20 locations. Delete one to add another." });
      const row = {
        provider_id: prov.id,
        provider_user_id: prov.user_id || user.id,
        name,
        address: clean(b.address, 240) || null,
        city: clean(b.city, 80) || prov.city || null,
        province: PROVINCES.includes(province) ? province : (prov.province || null),
        postal_code: clean(b.postal_code, 12) || null,
        lat, lng,
        notes: clean(b.notes, 1000) || null,
        public_precision: b.public_precision === "exact" ? "exact" : "area",
        is_default: !!b.is_default,
        updated_at: new Date().toISOString(),
      };
      // Save non-default first, then move the default flag. Clearing
      // defaults before the insert (and swallowing its failure) could
      // trip the one-default unique index and lose the whole save.
      const wantDefault = row.is_default || !(existing || []).length;
      row.is_default = false;
      let saved;
      stage = UUID.test(id) ? "update" : "insert";
      if (UUID.test(id)) {
        [saved] = await db(
          `provider_locations?id=eq.${id}&provider_id=eq.${prov.id}`,
          { method: "PATCH", prefer: "return=representation", body: row });
        if (!saved) return res.status(404).json({ error: "location_not_found",
          message: "That location no longer exists — refresh and add it again." });
      } else {
        [saved] = await db("provider_locations",
          { method: "POST", prefer: "return=representation", body: row });
      }
      if (!saved?.id) throw new Error("location save returned no row");
      let defaultWarning = null;
      stage = "default_flag";
      if (wantDefault) {
        try {
          await db(`provider_locations?provider_id=eq.${prov.id}` +
            `&is_default=eq.true&id=neq.${saved.id}`,
            { method: "PATCH", body: { is_default: false } });
          [saved] = await db(
            `provider_locations?id=eq.${saved.id}&provider_id=eq.${prov.id}`,
            { method: "PATCH", prefer: "return=representation",
              body: { is_default: true } });
        } catch (e) {
          console.error("location default flag failed", e);
          defaultWarning =
            "Location saved, but it couldn't be made the default — edit it and tick Default to retry.";
          [saved] = await db(
            `provider_locations?id=eq.${saved.id}&provider_id=eq.${prov.id}&select=*`);
        }
      }
      // Read back + return the authoritative list so the dashboard
      // shows the saved location immediately, no refresh needed.
      stage = "readback_list";
      const locations = await listMine(prov.id);
      if (!locations.some((l) => l.id === saved.id))
        throw new Error("saved location missing from read-back");
      await logAudit({ user, province: prov.province,
        action: "location_save", target: `${prov.display_name || ""} — ${name}` });
      return res.status(200).json({ ok: true,
        location: locations.find((l) => l.id === saved.id),
        locations, ...(defaultWarning ? { warning: defaultWarning } : {}) });
    }

    if (action === "loc_admin_list") {
      const scope = await scopeOf(user);
      if (!scope.isAdmin && !scope.codes.length)
        return res.status(403).json({ error: "admin_only" });
      const rows = await db(
        "provider_locations?select=*&order=created_at&limit=1000");
      const provIds = [...new Set((rows || []).map((r) => r.provider_id))];
      const provs = provIds.length ? await db(
        `provider_profiles?id=in.(${provIds.join(",")})&select=id,display_name,city,province`) : [];
      const byId = new Map((provs || []).map((p) => [p.id, p]));
      const list = (rows || [])
        .map((r) => ({ ...r, provider_name: byId.get(r.provider_id)?.display_name || "",
          provider_province: byId.get(r.provider_id)?.province || r.province }))
        .filter((r) => scope.isAdmin || scope.codes.includes(r.provider_province))
        .map((r) => ({ ...fullLocation(r), providerProvince: r.provider_province }));
      return res.status(200).json({ locations: list });
    }
    return res.status(400).json({ error: "unknown_action" });
  } catch (e) {
    if (isMissing(e)) return installing(res);
    console.error("locations failed", { action, stage, error: e?.message });
    const saving = action === "loc_save" || action === "loc_delete";
    // Surface a sanitized diagnostic (stage + PostgREST code/message)
    // so a failed pin save is debuggable from the screen, not a
    // generic toast. No secrets: db errors carry status + PG detail.
    let detail = "";
    const m = String(e?.message || "").match(/\{.*\}\s*$/s);
    if (m) { try { const j = JSON.parse(m[0]);
      detail = [j.code, j.message, j.details].filter(Boolean).join(" — ");
    } catch { /* keep empty */ } }
    if (!detail && /returned no row|missing from read-back/.test(e?.message || ""))
      detail = e.message;
    return res.status(500).json({ error: "locations_failed", stage,
      ...(detail ? { detail: detail.slice(0, 300) } : {}),
      message: saving
        ? "Location couldn't be saved — please try again. If it keeps happening, tell Drone Map Canada support what you entered."
        : "Locations couldn't be loaded. Please try again." });
  }
}
