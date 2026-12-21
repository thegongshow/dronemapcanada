// Hire a Pilot save/photo simulations. Fetch mocked; no live calls.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role";
process.env.SITE_URL = "https://www.dronemapcanada.ca";
let handler, calls = [];
global.fetch = async (url, opts = {}) => {
  const call = { url: String(url), method: opts.method || "GET",
    body: opts.body, headers: opts.headers || {} };
  calls.push(call);
  const out = await handler(call);
  const status = out?.status || 200, body = out?.body ?? [];
  return { ok: status >= 200 && status < 300, status,
    json: async () => body,
    text: async () => typeof body === "string" ? body : JSON.stringify(body) };
};
const { handlePilots } = await import("../api/_pilots.js");
const res = () => ({ statusCode: 200, payload: null,
  status(c) { this.statusCode = c; return this; },
  json(p) { this.payload = p; return this; } });
const user = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", email: "pilot@example.ca" };
const pilotId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const jpeg = "data:image/jpeg;base64," +
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");
const baseBody = { action: "pilot_save", display_name: "Robin Bloch",
  city: "Kelowna", province: "BC", service_areas: [{ city: "Kelowna", province: "BC" }],
  services: [{ category_key: "thermal", title: "Thermal Operations",
    price_unit: "quote", price_cents: null, active: true }] };
const json = (c) => c.body && typeof c.body === "string" ? JSON.parse(c.body) : c.body;
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`); };

function mock({ existing = null, cleanupFail = false } = {}) {
  calls = [];
  handler = async (call) => {
    if (call.url.includes("/storage/v1/bucket")) return { body: {} };
    if (call.url.includes("/storage/v1/object/pilot-photos/"))
      return { body: {} };
    if (call.url.includes("pilot_profiles?user_id=")) return { body: existing ? [existing] : [] };
    if (call.url.includes("pilot_profiles?slug=")) return { body: [] };
    if (call.url.includes("provider_profiles?verified=")) return { body: [] };
    if (call.url.includes("profiles?id=in.")) return { body: [] };
    if (call.url.includes("pilot_profiles?on_conflict=user_id") ||
        call.url.includes(`pilot_profiles?id=eq.${pilotId}`))
      return { body: [{ id: pilotId, user_id: user.id, slug: "robin-bloch-kelowna",
        ...json(call) }] };
    if (call.url.includes("pilot_services?pilot_id=") && call.method === "GET")
      return { body: existing ? [{ id: "old-service" }] : [] };
    if (call.url.endsWith("/pilot_services") && call.method === "POST")
      return { body: json(call).map((s, i) => ({ id: `new-${i}`, ...s })) };
    if (call.url.includes("pilot_services?id=in.") && call.method === "DELETE")
      return cleanupFail ? { status: 500, body: { message: "cleanup boom" } } : { body: [] };
    if (call.url.includes("pilot_services?pilot_id=in."))
      return { body: [{ id: "new-0", pilot_id: pilotId, category_key: "thermal",
        title: "Thermal Operations", price_unit: "quote", is_active: true }] };
    if (call.url.includes("/profiles?id=eq.")) return { body: [{ role: "provider" }] };
    if (call.url.includes("/provinces?")) return { body: [] };
    return { body: [] };
  };
}

// Create with uploaded photo (no URL field anywhere).
mock();
let r = res();
await handlePilots({ body: { ...baseBody, photo_data_url: jpeg,
  photo_url: "https://evil.example/x.jpg" } }, r, user);
check("pilot create with photo succeeds", () => assert.equal(r.statusCode, 200));
check("uploaded photo saved, URL input ignored", () => {
  assert.match(r.payload.pilot.photoUrl, /pilot-photos\/.*avatar-/);
  assert.equal(r.payload.pilot.services.length, 1);
});

// Replace/remove existing photo; cleanup failure still reports saved.
const existing = { id: pilotId, user_id: user.id, slug: "robin-bloch-kelowna",
  display_name: "Robin Bloch", city: "Kelowna", province: "BC",
  photo_url: "https://example.supabase.co/storage/v1/object/public/pilot-photos/" +
    user.id + "/avatar-old.jpg", verified: true, suspended: false };
mock({ existing, cleanupFail: true });
r = res();
await handlePilots({ body: { ...baseBody, photo_remove: true } }, r, user);
check("photo remove + cleanup failure still saved", () => {
  assert.equal(r.statusCode, 200);
  assert.equal(r.payload.pilot.photoUrl, "");
  assert.equal(r.payload.warning, "old_services_cleanup_pending");
});

// Invalid image rejected before any profile write.
mock();
r = res();
await handlePilots({ body: { ...baseBody,
  photo_data_url: "data:image/jpeg;base64," + Buffer.from("nope").toString("base64") } }, r, user);
check("invalid photo rejected", () => {
  assert.equal(r.statusCode, 400);
  assert.equal(calls.some((c) => c.url.includes("on_conflict")), false);
});

// Static editor checks: upload only, no URL field, deferred disable.
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
check("editor upload-only with preview/remove/FR", () => {
  assert.equal(html.includes('id="ppPhoto"'), false);
  assert.equal(html.includes("Photo URL"), false);
  assert.match(html, /id="ppPhotoFile" accept="image\/jpeg,image\/png,image\/webp"/);
  assert.match(html, /ppPhotoPreview/);
  assert.match(html, /Photo de profil du pilote/);
  assert.match(html, /Build 2026-12-20cq/);
});
console.log(`${passed} pilot save checks passed`);
