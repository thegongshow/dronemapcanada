// Simulated verification for locations, messaging, availability,
// referrals, delete-account, role self-heal, projections/privacy and
// storage policy. No real Supabase/Stripe/Resend calls: fetch mocked.
// Run: node tests/verification.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";

process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role";
process.env.SUPABASE_ANON_KEY = "test-anon";
process.env.STRIPE_SECRET_KEY = "sk_test_simulation_only";
process.env.RESEND_API_KEY = "re_simulation_only";
process.env.SITE_URL = "https://www.dronemapcanada.ca";

let handler = async () => ({ body: [] });
let calls = [];
global.fetch = async (url, opts = {}) => {
  const call = { url: String(url), method: opts.method || "GET",
    body: opts.body, headers: opts.headers || {} };
  calls.push(call);
  const out = await handler(call);
  const status = out?.status || 200;
  const body = out?.body ?? [];
  return { ok: status >= 200 && status < 300, status,
    json: async () => body,
    text: async () => typeof body === "string" ? body : JSON.stringify(body) };
};
const res = () => ({ statusCode: 200, payload: null,
  status(c) { this.statusCode = c; return this; },
  json(p) { this.payload = p; return this; } });
const req = (body, headers = {}) => ({ method: "POST", body, headers });
const jb = (c) => c.body ? JSON.parse(c.body) : null;
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`); };
const reset = (h) => { calls = []; handler = h; };

const { handleLocations, publicLocation } = await import("../api/_locations.js");
const { handleMessages } = await import("../api/_messages.js");
const { validAvailability, saveAvailability, confirmAvailability } =
  await import("../api/_onboarding.js");
const { handleReferrals } = await import("../api/_referrals.js");
const { deleteAccount, adminRemoveAccount } = await import("../api/_account.js");
const { selfHealProviderRole } = await import("../api/_invites.js");
const claimProvider = (await import("../api/claim-provider.js")).default;

const me = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", email: "me@example.ca" };
const other = { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", email: "other@example.ca" };
const provId = "11111111-1111-4111-8111-111111111111";
const locId = "22222222-2222-4222-8222-222222222222";
const convId = "33333333-3333-4333-8333-333333333333";
const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");

// ---------- Locations: coordinate save + public projection ----------
check("publicLocation area rounds pin and hides address/notes", () => {
  const p = publicLocation({ id: locId, provider_id: provId, name: "Field",
    city: "Kelowna", province: "BC", address: "1 Secret Rd", notes: "gate",
    lat: 49.888046, lng: -119.496, public_precision: "area" });
  assert.equal(p.address, ""); assert.equal(p.notes, undefined);
  assert.equal(p.lat, 49.89); assert.equal(p.lng, -119.5);
  const e = publicLocation({ ...p, address: "1 Secret Rd",
    lat: 49.888046, lng: -119.496, public_precision: "exact" });
  assert.equal(e.address, "1 Secret Rd"); assert.equal(e.lat, 49.888046);
});
{
  const saved = { id: locId, provider_id: provId, name: "Kelowna field",
    city: "Kelowna", province: "BC", address: "", lat: 49.888046,
    lng: -119.496, public_precision: "area", is_default: true };
  reset(async (c) => {
    if (c.url.includes("/provider_profiles?id=eq.")) return { body: [{
      id: provId, user_id: me.id, display_name: "Me", city: "Kelowna",
      province: "BC", invited_email: null }] };
    if (c.url.includes("/provider_locations?provider_id=") &&
        c.url.includes("select=id,name")) return { body: [] };
    if (c.url.endsWith("/provider_locations") && c.method === "POST")
      return { body: [{ ...saved, ...jb(c), id: locId, is_default: false }] };
    if (c.method === "PATCH" && c.url.includes("is_default=eq.true"))
      return { body: [] };
    if (c.method === "PATCH") return { body: [saved] };
    if (c.url.includes("/provider_locations?provider_id=")) return { body: [saved] };
    return { body: [] };
  });
  const r = res();
  await handleLocations(req({ action: "loc_save", provider_id: provId,
    name: "Kelowna field", city: "Kelowna", province: "BC",
    lat: "49.888046", lng: "-119.496000", is_default: true }), r, me);
  check("loc_save coordinate pair persists and read-back lists it", () => {
    assert.equal(r.statusCode, 200);
    assert.equal(r.payload.location.id, locId);
    assert.equal(r.payload.location.lat, 49.888046);
    const post = calls.find((c) => c.method === "POST" &&
      c.url.endsWith("/provider_locations"));
    assert.equal(jb(post).lat, 49.888046); assert.equal(jb(post).lng, -119.496);
  });
  const r2 = res();
  await handleLocations(req({ action: "loc_save", provider_id: provId,
    name: "Nowhere", lat: "10", lng: "-119" }), r2, me);
  check("loc_save rejects coordinates outside Canada", () =>
    assert.equal(r2.statusCode, 400));
  reset(async (c) => {
    if (c.url.includes("/provider_profiles?id=eq.")) return { body: [{
      id: provId, user_id: other.id, display_name: "Other", city: "Kelowna",
      province: "BC", invited_email: null }] };
    if (c.url.includes("/profiles?id=eq.")) return { body: [{ role: "provider" }] };
    if (c.url.includes("/provinces?admin_user_id=")) return { body: [] };
    return { body: [] };
  });
  const r3 = res();
  await handleLocations(req({ action: "loc_save", provider_id: provId,
    name: "Hijack", lat: 49.8, lng: -119.4 }), r3, me);
  check("loc_save other provider denied", () => assert.equal(r3.statusCode, 404));
  // Suspended/unverified provider locations are not public.
  reset(async (c) => {
    if (c.url.includes("/provider_profiles?id=eq.")) return { body: [{
      id: provId, verified: false, suspended: true }] };
    if (c.url.includes("/provider_locations?")) return { body: [{
      id: locId, provider_id: provId, name: "Field", city: "Kelowna",
      province: "BC", address: "1 Secret Rd", lat: 49.888046,
      lng: -119.496, public_precision: "exact" }] };
    return { body: [] };
  });
  const r4 = res();
  await handleLocations(req({ action: "loc_public", provider_id: provId }), r4, null);
  check("loc_public hides suspended/unverified provider exact pin", () => {
    assert.equal(r4.statusCode, 200);
    assert.deepEqual(r4.payload.locations, []);
  });
}
check("pasted coordinate parser: pair, link, labelled, DMS", () => {
  const start = html.indexOf("function parsePastedCoordinates");
  const end = html.indexOf("/* Preserve an in-progress Locations draft");
  const src = html.slice(start, end);
  const parse = new Function(`${src}; return parsePastedCoordinates;`)();
  assert.deepEqual(parse("49.888046, -119.496000"),
    { lat: 49.888046, lng: -119.496, canada: true });
  assert.equal(parse("https://maps.example/@49.888,-119.496,12z").lat, 49.888);
  assert.equal(parse("Latitude: 49.888, Longitude: -119.496").lng, -119.496);
  const dms = parse(`49°53'17"N 119°29'46"W`);
  assert.ok(Math.abs(dms.lat - 49.888) < 0.001 && dms.lng < -119.49);
  assert.equal(parse("not coordinates"), null);
});

// ---------- Messaging: archive/delete own view, avatars, bell ----------
const msgProfile = (c) => {
  if (c.url.includes(`/profiles?id=eq.${me.id}`)) return { body: [{
    id: me.id, email: me.email, display_name: "Me", role: "provider",
    province_admin_code: null }] };
  return null;
};
{
  reset(async (c) => msgProfile(c) || (
    c.url.includes("/message_conversations?id=eq.") ? { body: [{
      id: convId, kind: "provider", provider_user_id: other.id,
      created_by: me.id, province: "BC" }] }
    : c.url.includes("/message_participants?conversation_id=") &&
        c.method === "GET" ? { body: [
          { user_id: me.id, role_label: "provider" },
          { user_id: other.id, role_label: "provider" }] }
    : c.method === "PATCH" ? { body: [{ user_id: me.id }] }
    : { body: [] }));
  for (const [action, key] of [["msg_archive", "archived"],
                               ["msg_delete", "deleted"]]) {
    calls = [];
    const r = res();
    await handleMessages(req({ action, conversation_id: convId }), r, me);
    check(`${action} patches only own participant row`, () => {
      assert.equal(r.statusCode, 200); assert.equal(r.payload[key], true);
      const patch = calls.find((c) => c.method === "PATCH");
      assert.ok(patch.url.includes(`user_id=eq.${me.id}`));
      assert.ok(!patch.url.includes(other.id));
    });
  }
  // A 0-row patch must not report success.
  reset(async (c) => msgProfile(c) || (
    c.url.includes("/message_conversations?id=eq.") ? { body: [{
      id: convId, kind: "provider", provider_user_id: other.id,
      created_by: me.id, province: "BC" }] }
    : c.url.includes("/message_participants?conversation_id=") &&
        c.method === "GET" ? { body: [{ user_id: me.id }, { user_id: other.id }] }
    : c.method === "PATCH" ? { body: [] }
    : { body: [] }));
  const r = res();
  await handleMessages(req({ action: "msg_archive", conversation_id: convId }), r, me);
  check("msg_archive 0-row patch is an error, not saved", () =>
    assert.notEqual(r.statusCode, 200));
}
{
  const conv = { id: convId, kind: "provider", provider_user_id: other.id,
    created_by: me.id, province: "BC", last_message_at: "2026-12-20T10:00:00Z" };
  const parts = [
    { conversation_id: convId, user_id: me.id, last_read_at: null,
      archived_at: "2026-12-20T11:00:00Z", deleted_at: null },
    { conversation_id: convId, user_id: other.id, last_read_at: null,
      archived_at: null, deleted_at: null }];
  reset(async (c) => msgProfile(c) || (
    c.url.includes("/message_conversations?kind=eq.admin") ? { body: [] }
    : c.url.includes("/message_participants?user_id=") ? { body: [{ conversation_id: convId }] }
    : c.url.includes("/message_conversations?id=in.") ? { body: [conv] }
    : c.url.includes("/messages?conversation_id=in.") ? { body: [{
        id: "m1", conversation_id: convId, sender_id: other.id,
        sender_role: "provider", body: "hi", created_at: conv.last_message_at }] }
    : c.url.includes("/message_participants?conversation_id=in.") ? { body: parts }
    : c.url.includes("/provider_profiles?select=user_id") ? { body: [{
        user_id: me.id, display_name: "Me", avatar_url: "https://x/me.jpg" }] }
    : c.url.includes("/pilot_profiles?select=user_id") ? { body: [{
        user_id: other.id, display_name: "Other", photo_url: "https://x/other.jpg" }] }
    : c.url.includes("/profiles?select=id,email") ? { body: [
        { id: me.id, email: me.email, display_name: "Me", role: "provider" },
        { id: other.id, email: other.email, display_name: "Other", role: "provider" }] }
    : { body: [] }));
  const inbox = res();
  await handleMessages(req({ action: "msg_list", box: "inbox" }), inbox, me);
  const arch = res();
  await handleMessages(req({ action: "msg_list", box: "archived" }), arch, me);
  check("archived thread leaves inbox, stays in Archived, avatar fallback", () => {
    assert.equal(inbox.payload.conversations.length, 0);
    assert.equal(arch.payload.conversations.length, 1);
    assert.equal(arch.payload.conversations[0].avatar_url, "https://x/other.jpg");
    assert.equal(arch.payload.conversations[0].own_avatar_url, "https://x/me.jpg");
    assert.equal(arch.payload.conversations[0].provider_email, null);
  });
}
check("gold bell lit only from server unread count", () => {
  assert.match(html, /button\.msg-bell\.has-unread\{color:#f2c14e/);
  assert.match(html, /bell\.classList\.toggle\("has-unread",n>0\)/);
  assert.match(html, /notifications_unread!=null\?r\.notifications_unread:r\.unread/);
});

// ---------- Availability save ----------
check("validAvailability rejects dupes, bad times, end<=start", () => {
  assert.equal(validAvailability([{ day: 1, start: "09:00", end: "17:00" },
    { day: 1, start: "09:00", end: "17:00" }]), null);
  assert.equal(validAvailability([{ day: 0, start: "17:00", end: "09:00" }]), null);
  assert.equal(validAvailability([{ day: 6, start: "24:00", end: "25:00" }]), null);
  assert.equal(validAvailability([0,1,2,3,4,5,6].map((day) =>
    ({ day, start: "07:00", end: "19:00" }))).length, 7);
});
{
  const availHandler = (intentFails) => async (c) => {
    if (c.url.includes("/provider_profiles?user_id=") && c.method === "GET")
      return { body: [{ id: provId, province: "BC", availability: [] }] };
    if (c.method === "PATCH" && c.url.includes("/provider_profiles?"))
      return { body: [{ id: provId, availability: jb(c).availability }] };
    if (c.url.includes("/provider_onboarding?user_id=") && c.method === "GET")
      return { body: [{ user_id: me.id }] };
    if (c.url.includes("/provider_onboarding") && c.method !== "GET")
      return intentFails
        ? { status: 400, body: { message: "column availability_confirmed_at does not exist" } }
        : { body: [] };
    if (c.url.includes("/profiles?id=eq.")) return { body: [{ role: "provider" }] };
    if (c.url.includes("/services?provider_id=")) return { body: [] };
    if (c.url.includes("/provider_payout_accounts")) return { body: [] };
    if (c.url.includes("/role_invites")) return { body: [] };
    return { body: [] };
  };
  reset(availHandler(false));
  const saved = await saveAvailability(me, [{ day: 2, start: "09:00", end: "12:00" }]);
  check("saveAvailability persists + confirms", () => {
    assert.equal(saved.ok, true); assert.equal(saved.availability[0].day, 2);
  });
  reset(availHandler(false));
  const cleared = await saveAvailability(me, []);
  check("saveAvailability empty clears confirmation", () => {
    assert.equal(cleared.ok, true);
    const patch = calls.find((c) => c.method === "PATCH" &&
      c.url.includes("/provider_onboarding"));
    assert.ok(patch && jb(patch).availability_confirmed_at === null);
  });
  reset(availHandler(true));
  const degraded = await saveAvailability(me,
    [{ day: 3, start: "09:00", end: "12:00" }]);
  check("saveAvailability saved hours survive onboarding-table failure", () =>
    assert.equal(degraded.ok, true));
  reset(availHandler(false));
  const confirmEmpty = await confirmAvailability(me);
  check("confirmAvailability refuses when no days are set", () =>
    assert.equal(confirmEmpty.ok, false));
}

// ---------- Referral removal + tombstone + routing ----------
{
  const inviteId = "44444444-4444-4444-8444-444444444444";
  reset(async (c) => {
    if (c.url.includes("/role_invites?id=eq.") && c.method === "GET")
      return { body: [{ id: inviteId, email: "friend@example.ca",
        province: "BC", claimed_at: null }] };
    if (c.method === "DELETE") return { body: [{ id: inviteId }] };
    return { body: [] };
  });
  const r = res();
  await handleReferrals(req({ action: "referral_remove", id: inviteId }), r, me);
  check("referral_remove deletes own pending + audit tombstone", () => {
    assert.equal(r.statusCode, 200);
    assert.ok(calls.some((c) => c.method === "DELETE" &&
      c.url.includes(`invited_by=eq.${me.id}`)));
    assert.ok(calls.some((c) => c.url.includes("/admin_audit_log") &&
      jb(c)?.action === "referral_remove"));
  });
  // Routing: the action must reach handleReferrals via claim-provider.
  reset(async (c) => {
    if (c.url.includes("/auth/v1/user")) return { body: { ...me,
      email_confirmed_at: "2026-12-20T00:00:00Z" } };
    if (c.url.includes("/role_invites?id=eq.") && c.method === "GET")
      return { body: [{ id: inviteId, email: "friend@example.ca",
        province: "BC", claimed_at: null }] };
    if (c.method === "DELETE") return { body: [{ id: inviteId }] };
    return { body: [] };
  });
  const routed = res();
  await claimProvider(req({ action: "referral_remove", id: inviteId },
    { authorization: "Bearer sim" }), routed);
  check("claim-provider routes referral_remove", () => {
    assert.equal(routed.statusCode, 200);
    assert.equal(routed.payload.removed, "friend@example.ca");
  });
  // Tombstone: audit invite + later removal, no invite row -> hidden.
  reset(async (c) => {
    if (c.url.includes(`/profiles?id=eq.${me.id}`))
      return { body: [{ role: "platform_admin", province_admin_code: null }] };
    if (c.url.includes("/role_invites?select=")) return { body: [] };
    if (c.url.includes("/admin_audit_log?")) return { body: [
      { created_at: "2026-12-19T00:00:00Z", actor_email: me.email,
        actor_role: "provider", province: "BC",
        action: "referral_invite_provider", target: "gone@example.ca",
        details: "Gone" },
      { created_at: "2026-12-20T00:00:00Z", actor_email: me.email,
        actor_role: "provider", province: "BC", action: "referral_remove",
        target: "gone@example.ca", details: "removed" }] };
    return { body: [] };
  });
  const list = res();
  await handleReferrals(req({ action: "admin_invites_list" }), list, me);
  check("removed referral does not resurrect in admin invites list", () => {
    assert.equal(list.statusCode, 200);
    assert.ok(!list.payload.invites.some((x) => x.email === "gone@example.ca"));
  });
}

// ---------- Delete account ----------
{
  const base = (over) => async (c) => {
    if (c.url.includes("/profiles?id=eq.")) return { body: [{ role: "candidate" }] };
    if (c.url.includes("/provinces?or=")) return { body: [] };
    if (c.url.includes("/bookings?or=")) return { body: over.bookings || [] };
    if (c.url.includes("/provider_profiles?user_id="))
      return { body: over.provider ? [{ id: provId }] : [] };
    if (c.url.includes("/payouts?")) return { body: [] };
    if (c.url.includes("/auth/v1/admin/users/")) return { body: {} };
    if (c.method === "DELETE" && c.url.includes("/provider_profiles?"))
      return over.providerDeleteFails
        ? { status: 409, body: { message: "foreign key violation" } }
        : { body: [] };
    return { body: [] };
  };
  reset(base({}));
  let r = res();
  await deleteAccount(req({ confirm_email: "wrong@example.ca" }), r, me);
  check("deleteAccount confirm-email mismatch refused", () =>
    assert.equal(r.statusCode, 400));
  reset(base({ bookings: [{ id: "b1", status: "scheduled" }] }));
  r = res();
  await deleteAccount(req({ confirm_email: me.email }), r, me);
  check("deleteAccount active booking blocked", () =>
    assert.equal(r.statusCode, 409));
  reset(base({}));
  r = res();
  await deleteAccount(req({ confirm_email: me.email }), r, me);
  check("deleteAccount candidate deletes auth user", () => {
    assert.equal(r.statusCode, 200); assert.equal(r.payload.deleted, true);
    assert.ok(calls.some((c) => c.method === "DELETE" &&
      c.url.includes(`/auth/v1/admin/users/${me.id}`)));
  });
  reset(base({ provider: true, providerDeleteFails: true }));
  r = res();
  await deleteAccount(req({ confirm_email: me.email }), r, me);
  check("deleteAccount anonymized provider drops locations + certificate", () => {
    assert.equal(r.statusCode, 200);
    assert.ok(calls.some((c) => c.method === "DELETE" &&
      c.url.includes(`/provider_locations?provider_id=eq.${provId}`)));
    assert.ok(calls.some((c) => c.method === "PATCH" &&
      c.url.includes("/provider_profiles?") &&
      jb(c)?.pilot_certificate_path === null));
  });
}

// ---------- Randall self-heal: claimed provider invite, still candidate ----------
{
  reset(async (c) => {
    if (c.url.includes("/provider_profiles?user_id=")) return { body: [] };
    if (c.url.includes("/provider_onboarding?user_id=")) return { body: [] };
    if (c.url.includes("/role_invites?")) return { body: [{
      id: "i1", email: me.email, role: "provider",
      claimed_at: "2026-12-20T00:00:00Z", claimed_by: me.id }] };
    return { body: [] };
  });
  const healed = await selfHealProviderRole(me.id, "candidate", me.email);
  check("self-heal promotes candidate with claimed provider invite", () => {
    assert.equal(healed, true);
    assert.ok(calls.some((c) => c.method === "PATCH" &&
      c.url.includes(`/profiles?id=eq.${me.id}`) && jb(c)?.role === "provider"));
  });
  reset(async () => ({ body: [] }));
  assert.equal(await selfHealProviderRole(me.id, "candidate", me.email), false);
  check("self-heal leaves plain candidate alone", () => assert.ok(true));
  reset(async () => ({ body: [] }));
  assert.equal(await selfHealProviderRole(me.id, "province_admin", me.email), false);
  check("self-heal never touches admin roles", () => assert.ok(true));
}

// ---------- Role matrix projections / privacy ----------
{
  reset(async (c) => {
    if (c.url.includes("/provider_profiles?select=")) return { body: [
      { id: provId, display_name: "Visible", verified: true, suspended: false },
      { id: locId, display_name: "Hidden", verified: true, suspended: true }] };
    if (c.url.includes("/services?select=")) return { body: [
      { id: "s1", provider_id: provId, is_active: true },
      { id: "s2", provider_id: locId, is_active: true }] };
    return { body: [] };
  });
  const r = res();
  await claimProvider(req({ action: "public_catalog" }), r);
  check("public_catalog signed-out: verified only, no private columns asked", () => {
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.payload.providers.map((p) => p.display_name), ["Visible"]);
    assert.equal(r.payload.services.length, 1);
    const q = calls.find((c) => c.url.includes("/provider_profiles?select=")).url;
    for (const col of ["tax_number", "invited_email", "legal_name",
                       "pilot_certificate_number", "user_id"])
      assert.ok(!q.includes(col), col);
  });
  check("browser makes no direct table/RPC/storage calls", () => {
    assert.ok(!/sb\.from\(|sb\.rpc\(|storage\.from\(/.test(html));
  });
}

// ---------- Storage policy code/migrations ----------
{
  const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
  const cert = read("../supabase/migrations/2026-12-15-provider-certificates.sql");
  const photos = read("../supabase/migrations/2026-12-15-provider-photos.sql");
  const photoApi = read("../api/provider-photo.js");
  const privacyV3 = read("../supabase/migrations/2026-12-20-privacy-grants-hardening-v3.sql");
  check("storage: certificates private, photos own-folder, v3 revokes clients", () => {
    assert.match(cert, /'provider-certificates', 'provider-certificates', false/);
    assert.match(cert, /No storage\.objects policies/);
    assert.match(photos, /provider photos own folder write/);
    assert.match(photos, /pp\.id::text = \(storage\.foldername\(name\)\)\[1\]/);
    assert.match(photoApi, /expiresIn: 300/);
    assert.match(photoApi, /okMagic/);
    assert.match(privacyV3, /revoke all on public\.%I from anon, authenticated/);
  });
}

// ---------- Onboarding completeness / owner classification ----------
{
  const { missingFor, nextStepPath, onboardingOwner } =
    await import("../api/_onboarding.js");
  const base = { has_profile: true, claimed: true,
    certificate_complete: true, verified: true, suspended: false,
    services_total: 1, services_active: 1, availability_set: true,
    stripe_complete: true, charge_taxes: false };
  check("onboarding complete requires availability", () => {
    assert.deepEqual(missingFor(base), []);
    assert.deepEqual(missingFor({ ...base, availability_set: false }),
      ["availability"]);
    assert.equal(nextStepPath({ ...base, availability_set: false,
      missing: ["availability"] }), "/provider?tab=availability");
  });
  check("onboarding owner separates admin/user/invite delay", () => {
    assert.equal(onboardingOwner({ kind: "profile",
      missing: ["verify"] }), "awaiting_admin");
    assert.equal(onboardingOwner({ kind: "profile",
      missing: ["verify", "stripe"] }), "user_action");
    assert.equal(onboardingOwner({ kind: "invite",
      missing: ["profile"] }), "invite_not_joined");
  });
}

console.log(`\n${passed} verification checks passed`);
