// Transport Canada self-declared flight schools (folded into
// /api/claim-provider — Vercel Hobby caps functions at 12).
// Actions (auth: Supabase JWT):
//  { action:"list_schools" }            any signed-in user; platform
//                                        admin also gets inactive rows
//                                        + affiliated-provider counts
//  { action:"admin_school_save", id?, name, province, manager_email?,
//    active?, notes? }                   platform admin only
//  { action:"admin_school_delete", id }  platform admin only; schools
//                                        with history are deactivated
//                                        instead of deleted
//  { action:"provider_school_update", provider_id?, tc_school_id }
//                                        provider (own profile) or
//                                        platform admin (any provider)
// Everything degrades gracefully before the tc_schools migration runs:
// list returns [] with migration_pending, writes explain the migration.
import { db } from "./_lib.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVINCES = ["BC","AB","SK","MB","ON","QC","NB","NS","PE","NL","YT","NT","NU"];
const COLS = "id,name,province,manager_email,manager_user_id,active,notes,created_at,updated_at";
const MIGRATION_MSG =
  "The flight-schools table isn't set up yet — run the tc_schools migration in Supabase, then try again.";

async function roleOf(userId) {
  const [p] = await db(`profiles?id=eq.${userId}&select=role,email,province_admin_code`)
    .catch(() => []);
  return p || {};
}

export async function listSchools(req, res, user) {
  const me = await roleOf(user.id);
  const isAdmin = me.role === "platform_admin";
  let schools;
  try {
    schools = await db(`tc_schools?select=${COLS}&order=province,name`);
  } catch (e) {
    console.warn("tc_schools list skipped:", e.message);
    return res.status(200).json({ schools: [], migration_pending: true });
  }
  schools = schools || [];
  if (!isAdmin) schools = schools.filter((s) => s.active !== false);
  // Affiliated provider counts + names for the admin view.
  if (isAdmin && schools.length) {
    const providers = await db(
      "provider_profiles?select=id,display_name,city,province,tc_school_id")
      .catch(() => []);
    for (const s of schools) {
      const mine = (providers || []).filter((p) => p.tc_school_id === s.id);
      s.provider_count = mine.length;
      s.providers = mine.map((p) => ({
        id: p.id, name: p.display_name, city: p.city, province: p.province }));
    }
  }
  return res.status(200).json({ schools });
}

export async function adminSchoolSave(req, res, user) {
  const me = await roleOf(user.id);
  if (me.role !== "platform_admin")
    return res.status(403).json({ error: "platform_admin_only" });
  const b = req.body || {};
  const name = String(b.name || "").trim().slice(0, 160);
  const province = String(b.province || "").trim().toUpperCase();
  const managerEmail = String(b.manager_email || "").trim().toLowerCase().slice(0, 200);
  if (name.length < 2)
    return res.status(400).json({ error: "school_name_required",
      message: "Enter the flight school's name." });
  if (!PROVINCES.includes(province))
    return res.status(400).json({ error: "school_province_required",
      message: "Choose the school's province or territory." });
  if (managerEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(managerEmail))
    return res.status(400).json({ error: "manager_email_invalid",
      message: "Enter a valid manager email, or leave it blank." });
  // Manager = that province's admin by default: resolve the account
  // behind the email (or the province assignment) when one exists.
  let managerUserId = null;
  try {
    if (managerEmail) {
      const [prof] = await db(
        `profiles?email=eq.${encodeURIComponent(managerEmail)}&select=id`);
      managerUserId = prof?.id || null;
    }
    if (!managerUserId && !managerEmail) {
      const [prov] = await db(
        `provinces?code=eq.${province}&select=admin_user_id,admin_email`);
      managerUserId = prov?.admin_user_id || null;
    }
  } catch (e) { console.warn("school manager resolve skipped:", e.message); }
  const row = {
    name, province,
    manager_email: managerEmail || null,
    manager_user_id: managerUserId,
    active: b.active !== false,
    notes: String(b.notes || "").trim().slice(0, 500) || null,
    updated_at: new Date().toISOString(),
  };
  try {
    let saved;
    if (b.id && UUID.test(b.id)) {
      saved = await db(`tc_schools?id=eq.${b.id}`, {
        method: "PATCH", prefer: "return=representation", body: row });
      if (!saved?.length)
        return res.status(404).json({ error: "school_not_found" });
      // Keep denormalized affiliation names in step with a rename.
      await db(`provider_profiles?tc_school_id=eq.${b.id}`, {
        method: "PATCH", body: { tc_school_name: name } }).catch(() => {});
    } else {
      saved = await db("tc_schools", {
        method: "POST", prefer: "return=representation", body: row });
    }
    return res.status(200).json({ ok: true,
      school: Array.isArray(saved) ? saved[0] : saved });
  } catch (e) {
    console.error("school save failed", e);
    if (/tc_schools|does not exist|schema cache/i.test(e.message || ""))
      return res.status(503).json({ error: "schools_migration_pending",
        message: MIGRATION_MSG });
    if (/duplicate|unique/i.test(e.message || ""))
      return res.status(400).json({ error: "school_exists",
        message: "A school with that name already exists in that province." });
    return res.status(500).json({ error: "school_save_failed" });
  }
}

export async function adminSchoolDelete(req, res, user) {
  const me = await roleOf(user.id);
  if (me.role !== "platform_admin")
    return res.status(403).json({ error: "platform_admin_only" });
  const id = req.body?.id;
  if (!id || !UUID.test(id))
    return res.status(400).json({ error: "school_id_required" });
  try {
    const [school] = await db(`tc_schools?id=eq.${id}&select=${COLS}`);
    if (!school) return res.status(404).json({ error: "school_not_found" });
    // History (affiliated providers or completed records) must survive:
    // deactivate instead of deleting so past records keep their school.
    const affiliated = await db(
      `provider_profiles?tc_school_id=eq.${id}&select=id&limit=1`).catch(() => []);
    const recorded = await db(
      `bookings?completion_school_id=eq.${id}&select=id&limit=1`).catch(() => []);
    if ((affiliated || []).length || (recorded || []).length) {
      await db(`tc_schools?id=eq.${id}`, { method: "PATCH",
        body: { active: false, updated_at: new Date().toISOString() } });
      return res.status(200).json({ ok: true, deactivated: true,
        message: "This school has providers or records attached, so it was deactivated instead of deleted. Past records keep showing it." });
    }
    await db(`tc_schools?id=eq.${id}`, { method: "DELETE" });
    return res.status(200).json({ ok: true, deleted: true });
  } catch (e) {
    console.error("school delete failed", e);
    if (/tc_schools|does not exist|schema cache/i.test(e.message || ""))
      return res.status(503).json({ error: "schools_migration_pending",
        message: MIGRATION_MSG });
    return res.status(500).json({ error: "school_delete_failed" });
  }
}

export async function providerSchoolUpdate(req, res, user) {
  const me = await roleOf(user.id);
  const isAdmin = me.role === "platform_admin";
  const pid = UUID.test(req.body?.provider_id || "")
    ? req.body.provider_id : null;
  let prov;
  try {
    [prov] = pid
      ? await db(`provider_profiles?id=eq.${pid}&select=id,user_id,province`)
      : await db(`provider_profiles?user_id=eq.${user.id}&select=id,user_id,province`);
  } catch (e) {
    return res.status(503).json({ error: "schools_migration_pending",
      message: MIGRATION_MSG });
  }
  if (!prov) return res.status(404).json({ error: "provider_not_found" });
  if (!isAdmin && prov.user_id !== user.id)
    return res.status(403).json({ error: "provider_only" });
  const schoolId = req.body?.tc_school_id || null;
  let school = null;
  if (schoolId) {
    if (!UUID.test(schoolId))
      return res.status(400).json({ error: "school_invalid" });
    try {
      [school] = await db(`tc_schools?id=eq.${schoolId}&select=${COLS}`);
    } catch (e) {
      return res.status(503).json({ error: "schools_migration_pending",
        message: MIGRATION_MSG });
    }
    if (!school || school.active === false)
      return res.status(400).json({ error: "school_not_found",
        message: "That flight school isn't available — pick another one." });
  }
  try {
    await db(`provider_profiles?id=eq.${prov.id}`, { method: "PATCH",
      body: { tc_school_id: school ? school.id : null,
        tc_school_name: school ? school.name : null } });
  } catch (e) {
    if (/tc_school|column|schema cache/i.test(e.message || ""))
      return res.status(503).json({ error: "schools_migration_pending",
        message: MIGRATION_MSG });
    throw e;
  }
  return res.status(200).json({ ok: true, provider_id: prov.id,
    tc_school_id: school ? school.id : null,
    tc_school_name: school ? school.name : null });
}

// Resolve the school a completion is submitted under. Explicit choice
// wins; otherwise the provider's affiliation. Returns {school} or
// {error} — an explicit inactive/unknown school is an error, a missing
// schools table (migration pending) is not.
export async function resolveCompletionSchool({ booking, schoolId }) {
  let schools = null;
  try {
    schools = await db(`tc_schools?select=${COLS}&order=province,name`);
  } catch (e) {
    console.warn("tc_schools lookup skipped:", e.message);
    return { school: null, migrationPending: true };
  }
  schools = (schools || []).filter((s) => s.active !== false);
  if (schoolId) {
    const school = schools.find((s) => s.id === schoolId);
    if (!school) return { error: "school_not_found",
      message: "That flight school isn't available — pick the school this review was submitted under." };
    return { school, schools };
  }
  // Default: the provider's affiliated school.
  if (booking.provider_id) {
    try {
      const [pp] = await db(
        `provider_profiles?id=eq.${booking.provider_id}&select=tc_school_id`);
      const affiliated = pp?.tc_school_id &&
        schools.find((s) => s.id === pp.tc_school_id);
      if (affiliated) return { school: affiliated, schools };
    } catch (e) { console.warn("provider school lookup skipped:", e.message); }
  }
  return { school: null, schools };
}
