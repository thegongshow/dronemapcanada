// Transport Canada self-declared flight schools (folded into
// /api/claim-provider — Vercel Hobby caps functions at 12).
// PRIVATE: school names, locations, managers, notes and affiliations
// are platform-admin only. They are never sent to candidates,
// provincial admins, or the public catalogue. A provider may be
// assigned MULTIPLE schools (provider_schools join table; legacy
// provider_profiles.tc_school_id kept as the first/primary for
// fallback before the multi-school migration). At flight-review
// completion the provider (or admin on their behalf) must choose
// among that provider's assigned schools only — no moonlighting
// under a school they were not assigned. A review in one province
// may be submitted
// under a school in another province (cross-province is allowed).
// Actions (auth: Supabase JWT):
//  { action:"list_schools" }            platform admin only
//  { action:"admin_school_save", id?, name, province, manager_email?,
//    notify_email?, active?, notes? }                   platform admin only
//  { action:"admin_school_delete", id }  platform admin only; actually
//                                        deletes (detaches affiliations,
//                                        keeps booking name snapshots)
//  { action:"provider_school_update", provider_id, tc_school_ids[] }
//                                        platform admin only (multiple)
//  { action:"my_schools" }  signed-in provider: own assigned schools
//                                        only (id/name/province/active)
// Everything degrades gracefully before the tc_schools migration runs:
// list returns [] with migration_pending, writes explain the migration.
import { db } from "./_lib.js";
import { logAudit } from "./_audit.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVINCES = ["BC","AB","SK","MB","ON","QC","NB","NS","PE","NL","YT","NT","NU"];
const COLS = "id,name,province,manager_email,notify_email,manager_user_id,active,is_province_default,notes,created_at,updated_at";
const LEGACY_COLS = "id,name,province,manager_email,manager_user_id,active,notes,created_at,updated_at";
// Fetch schools, tolerating a tc_schools table created before the
// notify_email column existed (migration not yet re-run).
async function fetchSchools(query = "") {
  try { return await db(`tc_schools?${query}select=${COLS}`); }
  catch (e) {
    if (!/notify_email|is_province_default|column|schema cache/i.test(e.message || "")) throw e;
    return db(`tc_schools?${query}select=${LEGACY_COLS}`);
  }
}
// Company notification emails for a school: notify_email may hold a
// comma-separated list (e.g. Precision RPAS gets both Robin's address
// and info@precisionrpas.ca). Falls back to / merges in the seeded
// company addresses for the known schools so completion notices work
// even before the column/migration lands and existing rows pick up
// newly added seeded addresses.
export function parseNotifyEmails(value) {
  return [...new Set(String(value || "")
    .split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))];
}
export function schoolNotifyEmails(school) {
  if (!school) return [];
  const seed = SEED_SCHOOLS.find((x) => isSeedSchool(school, x));
  return parseNotifyEmails(
    [school.notify_email, seed?.notify_email].filter(Boolean).join(","));
}
export function schoolNotifyEmail(school) {
  return schoolNotifyEmails(school)[0] || null;
}
const MIGRATION_MSG =
  "The flight-schools table isn't set up yet — run the tc_schools migration in Supabase, then try again.";
const MULTI_MIGRATION_MSG =
  "Multiple flight schools per provider needs the 2026-12-16-provider-schools.sql migration in Supabase — run it, then try again.";
const isMissingTable = (e) =>
  /provider_schools|does not exist|schema cache|relation/i.test(e?.message || "");
// Assigned school ids for a provider: join table when migrated,
// merged with the legacy single tc_school_id (fallback / primary).
export async function assignedSchoolIds(provider) {
  const ids = [];
  if (provider?.id) {
    try {
      const rows = await db(
        `provider_schools?provider_id=eq.${provider.id}&select=tc_school_id`);
      for (const r of rows || []) if (r.tc_school_id) ids.push(r.tc_school_id);
    } catch (e) { if (!isMissingTable(e)) console.warn("provider_schools lookup skipped:", e.message); }
  }
  if (provider?.tc_school_id && !ids.includes(provider.tc_school_id))
    ids.unshift(provider.tc_school_id);
  return [...new Set(ids)];
}

// Seeded schools Robin provided 2026-12-16. Location/people live in
// the private notes field (platform-admin only). Manager defaults to
// the province desk mailbox. Seeding is idempotent and never
// overwrites an admin's later edits or affiliation changes.
const SEED_SCHOOLS = [
  { name: "Precision RPAS Thermal Ltd", province: "BC",
    manager_email: "bc@dronemapcanada.ca",
    notify_email: "robin.bloch@precisionrpas.ca, info@precisionrpas.ca",
    notes: "Pitt Meadows, BC — Robin Bloch, Director of Operations; Curtis Harrison, CEO", is_province_default: true,
    provider_name: "Robin Bloch", match: "precision rpas" },
  { name: "Stren Aviation Services", province: "ON",
    manager_email: "on@dronemapcanada.ca",
    notify_email: "strenaviationservices@gmail.com",
    notes: "Vaughan, Ontario — Scott Stren, Chief Pilot", is_province_default: true,
    provider_name: "Scott Stren", match: "stren aviation" },
];

// Normalize a school name for identity matching: case, punctuation
// and corporate suffixes don't make a different school. Renaming
// "Precision RPAS Thermal Ltd" to "Precision RPAS Thermal" (or any
// edit keeping the core name) must EDIT that record — the seeder
// must never resurrect the original seeded name as a duplicate.
export function normalizeSchoolName(name) {
  return String(name || "").toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(ltd|limited|inc|incorporated|corp|corporation|llc|co|company)\b/g, " ")
    .replace(/\s+/g, " ").trim();
}
function isSeedSchool(school, seed) {
  if (!school || school.province !== seed.province) return false;
  const n = normalizeSchoolName(school.name);
  if (n === normalizeSchoolName(seed.name)) return true;
  if (seed.match && n.includes(seed.match)) return true;
  // Renamed beyond recognition: same desk manager + a seeded company
  // notify address still identifies the seeded school.
  const notify = parseNotifyEmails(school.notify_email);
  const seedNotify = parseNotifyEmails(seed.notify_email);
  return String(school.manager_email || "").toLowerCase() ===
      seed.manager_email &&
    notify.some((e) => seedNotify.includes(e));
}
// Merge duplicate rows of the same seeded school (created when a
// rename fooled the old exact-name seeder) into one keeper: the
// admin-edited name wins over the resurrected seed name. Affiliations
// and completion history are repointed, then duplicates deleted.
async function mergeSeedDuplicates(matches, seed) {
  if (matches.length < 2) return matches[0] || null;
  const exact = normalizeSchoolName(seed.name);
  const keeper = [...matches].sort((a, b) =>
    (normalizeSchoolName(a.name) === exact ? 1 : 0) -
    (normalizeSchoolName(b.name) === exact ? 1 : 0) ||
    String(b.updated_at || "").localeCompare(String(a.updated_at || "")))[0];
  for (const dup of matches) {
    if (dup.id === keeper.id) continue;
    const joins = await db(
      `provider_schools?tc_school_id=eq.${dup.id}&select=provider_id`)
      .catch(() => []);
    for (const j of joins || [])
      await db("provider_schools", { method: "POST",
        prefer: "resolution=ignore-duplicates",
        body: { provider_id: j.provider_id, tc_school_id: keeper.id } })
        .catch(() => {});
    await db(`provider_schools?tc_school_id=eq.${dup.id}`,
      { method: "DELETE" }).catch(() => {});
    await db(`provider_profiles?tc_school_id=eq.${dup.id}`, {
      method: "PATCH",
      body: { tc_school_id: keeper.id, tc_school_name: keeper.name } })
      .catch(() => {});
    await db(`bookings?completion_school_id=eq.${dup.id}`, {
      method: "PATCH",
      body: { completion_school_id: keeper.id,
        completion_school_name: keeper.name } }).catch(() => {});
    await db(`tc_schools?id=eq.${dup.id}`, { method: "DELETE" })
      .catch(() => {});
    console.warn("merged duplicate flight school", dup.name, "into", keeper.name);
  }
  return keeper;
}
let seedCheckedAt = 0;
export async function ensureSeedSchools() {
  if (Date.now() - seedCheckedAt < 5 * 60 * 1000) return;
  seedCheckedAt = Date.now();
  // Seeding is one-time: only insert seeded schools into an EMPTY
  // table. Once schools exist, a renamed or deleted seeded school
  // must never be resurrected as a duplicate.
  const all = await fetchSchools("").catch(() => null);
  const tableEmpty = Array.isArray(all) && all.length === 0;
  for (const seed of SEED_SCHOOLS) {
    const existing = await fetchSchools(`province=eq.${seed.province}&`);
    let school = await mergeSeedDuplicates(
      (existing || []).filter((s) => isSeedSchool(s, seed)), seed);
    if (!school && !tableEmpty) {
      continue;
    } else if (!school) {
      const seedRow = { name: seed.name, province: seed.province,
        manager_email: seed.manager_email, notify_email: seed.notify_email,
        notes: seed.notes, active: true,
        is_province_default: seed.is_province_default === true };
      let saved;
      try {
        saved = await db("tc_schools", { method: "POST",
          prefer: "return=representation", body: seedRow });
      } catch (e) {
        if (!/notify_email|column|schema cache/i.test(e.message || "")) throw e;
        const { notify_email: _n, is_province_default: _d, ...legacyRow } = seedRow;
        saved = await db("tc_schools", { method: "POST",
          prefer: "return=representation", body: legacyRow });
      }
      school = Array.isArray(saved) ? saved[0] : saved;
    } else {
      const fill = {};
      if (!school.manager_email) fill.manager_email = seed.manager_email;
      if (!school.notes) fill.notes = seed.notes;
      // Merge in any seeded notify addresses the row doesn't have yet
      // (e.g. info@precisionrpas.ca added after the row was created).
      const mergedNotify = parseNotifyEmails(
        [school.notify_email, seed.notify_email].filter(Boolean).join(","))
        .join(", ");
      if (mergedNotify && mergedNotify !== (school.notify_email || ""))
        fill.notify_email = mergedNotify;
      if (Object.keys(fill).length)
        await db(`tc_schools?id=eq.${school.id}`,
          { method: "PATCH", body: fill }).catch(() => {});
    }
    if (school?.id && seed.provider_name) {
      const providers = await db(
        "provider_profiles?select=id,display_name,province,tc_school_id")
        .catch(() => []);
      const provider = (providers || []).find((p) =>
        String(p.display_name || "").toLowerCase() ===
          seed.provider_name.toLowerCase() &&
        String(p.province || "").toUpperCase() === seed.province);
      if (provider && !provider.tc_school_id)
        await db(`provider_profiles?id=eq.${provider.id}`, {
          method: "PATCH",
          body: { tc_school_id: school.id, tc_school_name: school.name },
        }).catch(() => {});
      if (provider)
        await db("provider_schools", { method: "POST",
          prefer: "resolution=ignore-duplicates",
          body: { provider_id: provider.id, tc_school_id: school.id } })
          .catch(() => {});
    }
  }
}

async function roleOf(userId) {
  const [p] = await db(`profiles?id=eq.${userId}&select=role,email,province_admin_code`)
    .catch(() => []);
  return p || {};
}

export async function listSchools(req, res, user) {
  const me = await roleOf(user.id);
  const isAdmin = me.role === "platform_admin";
  if (!isAdmin)
    return res.status(403).json({ error: "platform_admin_only" });
  let schools;
  try { await ensureSeedSchools(); }
  catch (e) { console.warn("tc_schools seed skipped:", e.message); }
  try {
    schools = await fetchSchools("order=province,name&");
  } catch (e) {
    console.warn("tc_schools list skipped:", e.message);
    return res.status(200).json({ schools: [], migration_pending: true });
  }
  schools = schools || [];
  // Affiliated provider counts + names for the admin view.
  if (schools.length) {
    const providers = await db(
      "provider_profiles?select=id,display_name,city,province,tc_school_id")
      .catch(() => []);
    const joins = await db(
      "provider_schools?select=provider_id,tc_school_id").catch(() => []);
    const assigned = new Map();
    for (const p of providers || [])
      if (p.tc_school_id) assigned.set(p.id, new Set([p.tc_school_id]));
    for (const j of joins || []) {
      if (!assigned.has(j.provider_id)) assigned.set(j.provider_id, new Set());
      assigned.get(j.provider_id).add(j.tc_school_id);
    }
    for (const s of schools) {
      const mine = (providers || []).filter(
        (p) => assigned.get(p.id)?.has(s.id));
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
  const notifyEmails = parseNotifyEmails(b.notify_email);
  const notifyEmail = notifyEmails.join(", ").slice(0, 500);
  if (name.length < 2)
    return res.status(400).json({ error: "school_name_required",
      message: "Enter the flight school's name." });
  if (!PROVINCES.includes(province))
    return res.status(400).json({ error: "school_province_required",
      message: "Choose the school's province or territory." });
  if (managerEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(managerEmail))
    return res.status(400).json({ error: "manager_email_invalid",
      message: "Enter a valid manager email, or leave it blank." });
  if (notifyEmails.some((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)))
    return res.status(400).json({ error: "notify_email_invalid",
      message: "Enter valid company notification emails (comma-separated), or leave blank." });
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
    notify_email: notifyEmail || null,
    manager_user_id: managerUserId,
    active: b.active !== false,
    // Province default school: as provincial administrators are
    // appointed, their school becomes that province's default.
    // Only an active school can be the default.
    is_province_default: b.active !== false && b.is_province_default === true,
    notes: String(b.notes || "").trim().slice(0, 500) || null,
    updated_at: new Date().toISOString(),
  };
  // An edit must update the same record, never duplicate it: if the
  // form lost its id (stale page) but a school with this name already
  // exists in the province, update that row instead of inserting.
  let editId = (b.id && UUID.test(b.id)) ? b.id : null;
  if (!editId) {
    const existing = await fetchSchools(`province=eq.${province}&`)
      .catch(() => []);
    const match = (existing || []).find((x) =>
      normalizeSchoolName(x.name) === normalizeSchoolName(name));
    if (match) editId = match.id;
  }
  try {
    let saved;
    const write = async (body) => editId
      ? db(`tc_schools?id=eq.${editId}`, {
          method: "PATCH", prefer: "return=representation", body })
      : db("tc_schools", {
          method: "POST", prefer: "return=representation", body });
    // At most one default per province: clear the previous default
    // in this province before saving the new one.
    if (row.is_province_default) {
      const others = await fetchSchools(
        `province=eq.${province}&is_province_default=eq.true&`).catch(() => []);
      for (const o of others || [])
        if (o.id !== editId)
          await db(`tc_schools?id=eq.${o.id}`, { method: "PATCH",
            body: { is_province_default: false } }).catch(() => {});
    }
    try { saved = await write(row); }
    catch (e) {
      // notify_email / is_province_default column not migrated yet:
      // save the rest (default applies once migration runs).
      if (!/notify_email|is_province_default|column|schema cache/i.test(e.message || "")) throw e;
      const { notify_email: _n, is_province_default: _d, ...legacyRow } = row;
      saved = await write(legacyRow);
    }
    if (editId) {
      if (!saved?.length)
        return res.status(404).json({ error: "school_not_found" });
      // Keep denormalized affiliation names in step with a rename.
      await db(`provider_profiles?tc_school_id=eq.${editId}`, {
        method: "PATCH", body: { tc_school_name: name } }).catch(() => {});
    }
    await logAudit({user,action:"admin_school_save",target:name});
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
    const [school] = await fetchSchools(`id=eq.${id}&`);
    if (!school) return res.status(404).json({ error: "school_not_found" });
    // Delete means delete (e.g. removing a duplicate). Detach first so
    // foreign keys don't block it: affiliations are removed, provider
    // legacy pointers cleared, and completed bookings keep their
    // school NAME snapshot with the id cleared.
    await db(`provider_schools?tc_school_id=eq.${id}`,
      { method: "DELETE" }).catch(() => {});
    await db(`provider_profiles?tc_school_id=eq.${id}`, {
      method: "PATCH", body: { tc_school_id: null, tc_school_name: null } })
      .catch(() => {});
    await db(`bookings?completion_school_id=eq.${id}`, {
      method: "PATCH", body: { completion_school_id: null } })
      .catch(() => {});
    await db(`tc_schools?id=eq.${id}`, { method: "DELETE" });
    await logAudit({user,action:"admin_school_delete",target:school.name||id});
    return res.status(200).json({ ok: true, deleted: true,
      message: "Flight school deleted." });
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
  if (me.role !== "platform_admin")
    return res.status(403).json({ error: "platform_admin_only" });
  const pid = UUID.test(req.body?.provider_id || "")
    ? req.body.provider_id : null;
  let prov;
  try {
    [prov] = pid
      ? await db(`provider_profiles?id=eq.${pid}&select=id,user_id,province,tc_school_id`)
      : await db(`provider_profiles?user_id=eq.${user.id}&select=id,user_id,province,tc_school_id`);
  } catch (e) {
    return res.status(503).json({ error: "schools_migration_pending",
      message: MIGRATION_MSG });
  }
  if (!prov) return res.status(404).json({ error: "provider_not_found" });
  // Accept tc_school_ids[] (multiple) or legacy single tc_school_id.
  const rawIds = Array.isArray(req.body?.tc_school_ids)
    ? req.body.tc_school_ids
    : (req.body?.tc_school_id ? [req.body.tc_school_id] : []);
  const ids = [...new Set(rawIds.filter(Boolean))];
  if (ids.some((id) => !UUID.test(id)))
    return res.status(400).json({ error: "school_invalid" });
  let schools = [];
  if (ids.length) {
    try { schools = await fetchSchools("order=province,name&"); }
    catch (e) {
      return res.status(503).json({ error: "schools_migration_pending",
        message: MIGRATION_MSG });
    }
    schools = ids.map((id) =>
      (schools || []).find((s) => s.id === id && s.active !== false));
    if (schools.some((s) => !s))
      return res.status(400).json({ error: "school_not_found",
        message: "One of those flight schools isn't available — pick again." });
    // Cross-province affiliation is allowed: no province check here.
  }
  // Join table first when assigning multiple; before its migration a
  // single assignment still works via the legacy column (fallback).
  let joinSaved = false;
  try {
    await db(`provider_schools?provider_id=eq.${prov.id}`, { method: "DELETE" });
    if (schools.length)
      await db("provider_schools", { method: "POST",
        body: schools.map((s) => ({ provider_id: prov.id, tc_school_id: s.id })) });
    joinSaved = true;
  } catch (e) {
    if (!isMissingTable(e)) throw e;
    if (schools.length > 1)
      return res.status(503).json({ error: "provider_schools_migration_pending",
        message: MULTI_MIGRATION_MSG });
  }
  try {
    await db(`provider_profiles?id=eq.${prov.id}`, { method: "PATCH",
      body: { tc_school_id: schools[0]?.id || null,
        tc_school_name: schools[0]?.name || null } });
  } catch (e) {
    if (/tc_school|column|schema cache/i.test(e.message || ""))
      return res.status(503).json({ error: "schools_migration_pending",
        message: MIGRATION_MSG });
    throw e;
  }
  await logAudit({user,province:prov.province,action:"assign_provider_schools",target:prov.id,details:schools.map(x=>x.name).join("; ")||"none"});
  return res.status(200).json({ ok: true, provider_id: prov.id,
    tc_school_ids: schools.map((s) => s.id),
    tc_school_names: schools.map((s) => s.name),
    tc_school_id: schools[0]?.id || null,
    tc_school_name: schools[0]?.name || null,
    multi_saved: joinSaved });
}

// A signed-in provider's own assigned schools (id/name/province only),
// so completion can offer a choice among assigned schools and nothing
// else. No manager/notify/notes ever leave the server here.
export async function mySchools(req, res, user) {
  let prov;
  try {
    [prov] = await db(
      `provider_profiles?user_id=eq.${user.id}&select=id,tc_school_id`);
  } catch (e) { return res.status(200).json({ schools: [] }); }
  if (!prov) return res.status(200).json({ schools: [] });
  const ids = await assignedSchoolIds(prov);
  if (!ids.length) return res.status(200).json({ schools: [] });
  let schools = [];
  try {
    await ensureSeedSchools().catch(() => {});
    schools = await fetchSchools("order=province,name&");
  } catch (e) { return res.status(200).json({ schools: [] }); }
  // Include assigned-but-inactive schools so the reviewer can see the
  // affiliation and that it cannot currently be submitted under.
  // Completion choices filter to active schools client- and server-side.
  return res.status(200).json({ schools: (schools || [])
    .filter((s) => ids.includes(s.id))
    .map((s) => ({ id: s.id, name: s.name, province: s.province,
      active: s.active !== false,
      is_province_default: s.is_province_default === true })) });
}

// Resolve the school a flight-review completion is submitted under.
// The chosen school must be one of the provider's admin-assigned
// active schools (no moonlighting) — for the provider and for an
// admin submitting on their behalf alike. Simple determination:
// exactly one active affiliated school is used automatically; with
// several and no explicit choice, the school matching the booking
// province is used (BC -> Precision RPAS, ON -> Stren); an explicit
// reviewer choice always wins, so cross-province submission stays
// allowed. No active affiliated school blocks completion (support
// message). A missing schools table (migration pending) never
// blocks completion.
export async function resolveCompletionSchool({ booking, schoolId }) {
  let schools = null;
  try {
    await ensureSeedSchools().catch(() => {});
    schools = await fetchSchools("order=province,name&");
  } catch (e) {
    console.warn("tc_schools lookup skipped:", e.message);
    return { school: null, migrationPending: true };
  }
  schools = (schools || []).filter((s) => s.active !== false);
  let assigned = [];
  if (booking.provider_id) {
    try {
      const [pp] = await db(
        `provider_profiles?id=eq.${booking.provider_id}&select=id,tc_school_id`);
      const ids = pp ? await assignedSchoolIds(pp) : [];
      assigned = schools.filter((s) => ids.includes(s.id));
    } catch (e) { console.warn("provider school lookup skipped:", e.message); }
  }
  if (schoolId) {
    const school = assigned.find((s) => s.id === schoolId);
    if (!school) return { error: "school_not_assigned", schools, assigned,
      message: "Pick one of the flight schools assigned to this reviewer." };
    return { school, schools, assigned };
  }
  if (assigned.length === 1) return { school: assigned[0], schools, assigned };
  if (assigned.length > 1) {
    // Admin-configured province default wins; otherwise any
    // affiliated school in the booking province.
    const provinceMatch = assigned.find((s) =>
      s.is_province_default === true &&
      String(s.province || "").toUpperCase() ===
        String(booking.province || "").toUpperCase()) ||
      assigned.find((s) =>
        String(s.province || "").toUpperCase() ===
          String(booking.province || "").toUpperCase());
    if (provinceMatch) return { school: provinceMatch, schools, assigned };
    return { error: "school_choice_required", schools, assigned,
      message: "Pick the flight school this review was submitted under." };
  }
  return { error: "school_required", schools, assigned,
    message: "This reviewer has no active flight school assigned yet — please contact Drone Map Canada support before completing." };
}
