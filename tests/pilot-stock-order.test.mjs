// Hire a Pilot own-photo only (stock picker removed 2026-12-23)
// + hamburger drag / Save order.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role";
let inserted = null, patches = [], calls = [], priorServices = [
  { id: "svc-a", sort_order: 0 }, { id: "svc-b", sort_order: 1 }];
global.fetch = async (url, opts = {}) => {
  const u = String(url), method = opts.method || "GET"; calls.push([method, u]);
  const json = opts.body && typeof opts.body === "string" ? JSON.parse(opts.body) : opts.body;
  let body = [];
  if (u.includes("pilot_profiles?user_id=")) body = [{ id: "pilot-1", user_id: "user-1", slug: "a-b", display_name: "A", city: "B", province: "BC", verified: true }];
  else if (u.includes("pilot_services?pilot_id=eq.pilot-1") && method === "GET") body = priorServices;
  else if (u.includes("pilot_services?id=eq.") && method === "PATCH") { patches.push([u, json]); body = [{ id: u.match(/id=eq\.([^&]+)/)[1], sort_order: json.sort_order }]; }
  else if (u.includes("pilot_services?pilot_id=in.")) body = inserted ? inserted.map((x,i)=>({id:`new-${i}`,pilot_id:"pilot-1",...x})) : [{ id: "svc-b", pilot_id: "pilot-1", category_key: "events", title: "Events", sort_order: 0, is_active: true }, { id: "svc-a", pilot_id: "pilot-1", category_key: "thermal", title: "Thermal", sort_order: 1, is_active: true }];
  else if (u.includes("provider_profiles?verified=")) body = [];
  else if (u.endsWith("/pilot_services") && method === "POST") { inserted = json; body = json.map((s, i) => ({ id: `new-${i}`, ...s })); }
  else if (u.includes("pilot_profiles?id=eq.")) body = [{ id: "pilot-1", user_id: "user-1", slug: "a-b", display_name: "A", city: "B", province: "BC", verified: true }];
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
};
const { handlePilots } = await import("../api/_pilots.js");
const res = () => ({ statusCode: 200, payload: null, status(c) { this.statusCode = c; return this; }, json(p) { this.payload = p; return this; } });
const user = { id: "user-1", email: "pilot@example.ca" };
let passed = 0; const check = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };
// A stale client still sending a stock id (or an arbitrary photo URL)
// must not get a stock photo saved: own uploaded photos only.
let r = res();
await handlePilots({ body: { action: "pilot_save", display_name: "A", city: "B", province: "BC",
  services: [{ category_key: "thermal", title: "Thermal Operations", price_unit: "quote", stock_photo_id: 7859787, photo_url: "https://evil.example/x.jpg" }] } }, r, user);
check("stock id and arbitrary URL ignored, no photo saved", () => {
  assert.equal(r.statusCode, 200);
  assert.equal(inserted[0].photo_url, null);
  assert.equal(r.payload.pilot.services[0].photoUrl, "");
  assert.equal(r.payload.pilot.services[0].photoSource, "none");
  assert.equal("stockPhotoId" in r.payload.pilot.services[0], false);
});

// A service that previously chose a stock photo: hidden on read and
// cleared on the next save, without breaking the save.
priorServices = [{ id: "svc-a", category_key: "thermal", title: "Thermal Operations",
  sort_order: 0, is_active: true,
  photo_url: "https://images.pexels.com/photos/7859787/pexels-photo-7859787.jpeg" }];
inserted = null;
r = res();
await handlePilots({ body: { action: "pilot_save", display_name: "A", city: "B", province: "BC",
  services: [{ id: "svc-a", category_key: "thermal", title: "Thermal Operations", price_unit: "quote" }] } }, r, user);
check("legacy stock photo hidden and cleared on save", () => {
  assert.equal(r.statusCode, 200);
  assert.equal(inserted[0].photo_url, null);
  assert.equal(r.payload.pilot.services[0].photoUrl, "");
  assert.equal(r.payload.pilot.services[0].photoSource, "none");
});

// An existing own uploaded photo is preserved untouched.
const ownUrl = "https://example.supabase.co/storage/v1/object/public/pilot-photos/user-1/service-1.jpg";
priorServices = [{ id: "svc-a", category_key: "thermal", title: "Thermal Operations",
  sort_order: 0, is_active: true, photo_url: ownUrl }];
inserted = null;
r = res();
await handlePilots({ body: { action: "pilot_save", display_name: "A", city: "B", province: "BC",
  services: [{ id: "svc-a", category_key: "thermal", title: "Thermal Operations", price_unit: "quote" }] } }, r, user);
check("existing own photo preserved", () => {
  assert.equal(r.statusCode, 200);
  assert.equal(inserted[0].photo_url, ownUrl);
  assert.equal(r.payload.pilot.services[0].photoUrl, ownUrl);
  assert.equal(r.payload.pilot.services[0].photoSource, "own");
});

priorServices = [{ id: "svc-a", sort_order: 0 }, { id: "svc-b", sort_order: 1 }];
r = res();
await handlePilots({ body: { action: "pilot_service_order", service_ids: ["svc-b", "svc-a"] } }, r, user);
check("owner Save order persists sort_order", () => {
  assert.equal(r.statusCode, 200); assert.equal(patches.length, 2);
  assert.deepEqual(patches.map((x) => x[1].sort_order), [0, 1]);
});
r = res();
await handlePilots({ body: { action: "pilot_service_order", service_ids: ["svc-b", "someone-else"] } }, r, user);
check("foreign service id rejected", () => assert.equal(r.statusCode, 400));

// Deleting every service: zero-service save succeeds, old rows are
// deleted, and no empty insert is attempted.
priorServices = [{ id: "svc-a", category_key: "thermal", title: "Thermal Operations",
  sort_order: 0, is_active: true, photo_url: ownUrl }];
inserted = []; calls = [];
r = res();
await handlePilots({ body: { action: "pilot_save", display_name: "A", city: "B", province: "BC",
  services: [] } }, r, user);
check("save with zero services deletes all and succeeds", () => {
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.payload.pilot.services, []);
  assert.equal(calls.some(([m, u]) => m === "POST" && u.endsWith("/pilot_services")), false);
  assert.ok(calls.some(([m, u]) => m === "DELETE" && u.includes("pilot_services?id=in.(svc-a)")));
});
// Creating a brand-new profile with zero services also succeeds.
priorServices = []; inserted = []; calls = [];
r = res();
await handlePilots({ body: { action: "pilot_save", display_name: "A", city: "B", province: "BC",
  services: [] } }, r, user);
check("create with zero services succeeds", () => {
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.payload.pilot.services, []);
});
// Save order with no services is a no-op success, not an error.
r = res();
await handlePilots({ body: { action: "pilot_service_order", service_ids: [] } }, r, user);
check("empty Save order succeeds when no services remain", () =>
  assert.equal(r.statusCode, 200));
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
check("compact hamburger drag, own photo only, Save order, FR", () => {
  for (const needle of ["pilot-svc-grip", "M4 7h16M4 12h16M4 17h16", "ppSaveOrder", "Your photo", "Upload your own photo for this service.", "Téléversez votre propre photo pour ce service.", "poignée hamburger", "pilot_service_order", "Build 2026-12-23g", "ppReorder", "reorder-mode", "pilot-svc-body", "ps-summary-thumb", "ps-summary-title", "pilot-drag-placeholder", "Done reordering", "Réordonner les services", "ps-photo-file", "ps-photo-remove", "pilotServicesEmpty", "No services listed yet", "Add services (optional)", "Aucun service inscrit pour le moment", "Vous pouvez enregistrer votre profil sans service"])
    assert.ok(html.includes(needle), needle);
  for (const gone of ["ps-stock-grid", "ps-stock-option", "Stock photo", "stock_photo_id", "PILOT_STOCK_PHOTOS", "pilotStockOptionsHTML", "banque d’images", "Keep at least one service", "Add at least one service with a title", "service_required"])
    assert.equal(html.includes(gone), false, gone);
});
console.log(`${passed} pilot own-photo/order checks passed`);
