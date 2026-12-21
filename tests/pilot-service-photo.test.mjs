// Hire a Pilot service photos, reviewer-network separation, one pin.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role";
process.env.SITE_URL = "https://www.dronemapcanada.ca";
let calls = [], insertedServices = null, profilePayload = null;
global.fetch = async (url, opts = {}) => {
  const call = { url: String(url), method: opts.method || "GET", body: opts.body };
  calls.push(call);
  const json = call.body && typeof call.body === "string"
    ? JSON.parse(call.body) : call.body;
  let body = [];
  if (call.url.includes("/storage/")) body = {};
  else if (call.url.includes("pilot_profiles?user_id=")) body = [];
  else if (call.url.includes("pilot_profiles?slug=")) body = [];
  else if (call.url.includes("provider_profiles?verified=")) body = [{
    id: "prov", user_id: "other", display_name: "Robin Bloch",
    city: "Vernon", province: "BC", lat: 50.27, lng: -119.27,
    service_areas: [{ city: "Vernon", province: "BC" }],
    suspended: false, invited_email: "pilot@example.ca" }];
  else if (call.url.includes("profiles?id=in.")) body = [{
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    email: "pilot@example.ca", display_name: "Robin Bloch", role: "provider" }];
  else if (call.url.includes("pilot_profiles?on_conflict")) {
    profilePayload = json;
    body = [{ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      user_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      slug: "robin-bloch-kelowna", ...json }];
  } else if (call.url.endsWith("/pilot_services") && call.method === "POST") {
    insertedServices = json;
    body = json.map((s, i) => ({ id: `svc-${i}`, ...s }));
  } else if (call.url.includes("pilot_services?pilot_id=in."))
    body = insertedServices.map((s, i) => ({ id: `svc-${i}`,
      pilot_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", ...s }));
  else if (call.url.includes("/profiles?id=eq.")) body = [{ role: "provider" }];
  return { ok: true, status: 200, json: async () => body,
    text: async () => JSON.stringify(body) };
};
const { handlePilots, isForbiddenPilotService } =
  await import("../api/_pilots.js");
const res = () => ({ statusCode: 200, payload: null,
  status(c) { this.statusCode = c; return this; },
  json(p) { this.payload = p; return this; } });
const user = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  email: "pilot@example.ca" };
const jpeg = "data:image/jpeg;base64," +
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`); };

check("flight review/training titles forbidden", () => {
  for (const title of ["Advanced Flight Review", "Drone Training",
    "ROC-A Exam", "Level 1 Prep Training", "Formation de pilote"])
    assert.equal(isForbiddenPilotService({ title }), true, title);
  assert.equal(isForbiddenPilotService({ title: "Thermal Operations" }), false);
});

let r = res();
await handlePilots({ body: { action: "pilot_save",
  display_name: "Robin Bloch", city: "Kelowna", province: "BC",
  service_areas: [{ city: "Vernon", province: "BC" }],
  services: [{ category_key: "thermal", title: "Thermal Operations",
    price_unit: "quote", active: true, photo_data_url: jpeg,
    photo_url: "https://evil.example/service.jpg" }] } }, r, user);
check("service photo upload saves and displays", () => {
  assert.equal(r.statusCode, 200);
  assert.match(insertedServices[0].photo_url, /pilot-photos\/.*service-/);
  assert.equal(insertedServices[0].photo_url.includes("evil"), false);
  assert.match(r.payload.pilot.services[0].photoUrl, /service-/);
});
check("only service-city pin data saved/returned", () => {
  assert.deepEqual(profilePayload.service_areas, []);
  assert.deepEqual(r.payload.pilot.serviceAreas, []);
  assert.equal(r.payload.pilot.city, "Kelowna");
});

r = res();
await handlePilots({ body: { action: "pilot_save",
  display_name: "Robin Bloch", city: "Kelowna", province: "BC",
  services: [{ category_key: "other", title: "Advanced Flight Review",
    price_unit: "quote", active: true }] } }, r, user);
check("reviewer-network service rejected on save", () => {
  assert.equal(r.statusCode, 400);
  assert.equal(r.payload.error, "reviewer_service_not_allowed");
});

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
check("editor/cards/profile service photo + one pin UI", () => {
  assert.match(html, /ps-photo-file/);
  assert.match(html, /Choose service photo/);
  assert.match(html, /pilot-service-thumb/);
  assert.match(html, /svc-photo/);
  assert.match(html, /City you provide services in/);
  assert.equal(html.includes('id="ppAreas"'), false);
  assert.match(html, /Build 2026-12-20cs/);
});
const migration = readFileSync(new URL(
  "../supabase/migrations/2026-12-20-pilot-service-photos-single-city.sql",
  import.meta.url), "utf8");
check("migration adds photo, hides forbidden, clears extra pins", () => {
  assert.match(migration, /add column if not exists photo_url/);
  assert.match(migration, /set is_active = false/);
  assert.match(migration, /service_areas = '\[\]'::jsonb/);
});
console.log(`${passed} pilot service-photo checks passed`);
