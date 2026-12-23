// Hire a Pilot stock picker + hamburger drag / Save order.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role";
let inserted = null, patches = [];
global.fetch = async (url, opts = {}) => {
  const u = String(url), method = opts.method || "GET";
  const json = opts.body && typeof opts.body === "string" ? JSON.parse(opts.body) : opts.body;
  let body = [];
  if (u.includes("pilot_profiles?user_id=")) body = [{ id: "pilot-1", user_id: "user-1", slug: "a-b", display_name: "A", city: "B", province: "BC", verified: true }];
  else if (u.includes("pilot_services?pilot_id=eq.pilot-1") && method === "GET") body = [{ id: "svc-a", sort_order: 0 }, { id: "svc-b", sort_order: 1 }];
  else if (u.includes("pilot_services?id=eq.") && method === "PATCH") { patches.push([u, json]); body = [{ id: u.match(/id=eq\.([^&]+)/)[1], sort_order: json.sort_order }]; }
  else if (u.includes("pilot_services?pilot_id=in.")) body = inserted ? inserted.map((x,i)=>({id:`new-${i}`,pilot_id:"pilot-1",...x})) : [{ id: "svc-b", pilot_id: "pilot-1", category_key: "events", title: "Events", sort_order: 0, is_active: true }, { id: "svc-a", pilot_id: "pilot-1", category_key: "thermal", title: "Thermal", sort_order: 1, is_active: true }];
  else if (u.includes("provider_profiles?verified=")) body = [];
  else if (u.endsWith("/pilot_services") && method === "POST") { inserted = json; body = json.map((s, i) => ({ id: `new-${i}`, ...s })); }
  else if (u.includes("pilot_profiles?id=eq.")) body = [{ id: "pilot-1", user_id: "user-1", slug: "a-b", display_name: "A", city: "B", province: "BC", verified: true }];
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
};
const { handlePilots, PILOT_STOCK_PHOTOS } = await import("../api/_pilots.js");
const res = () => ({ statusCode: 200, payload: null, status(c) { this.statusCode = c; return this; }, json(p) { this.payload = p; return this; } });
const user = { id: "user-1", email: "pilot@example.ca" };
let passed = 0; const check = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };

check("four stock options for every category", () => {
  assert.equal(Object.keys(PILOT_STOCK_PHOTOS).length, 11);
  for (const ids of Object.values(PILOT_STOCK_PHOTOS)) assert.equal(ids.length, 4);
});
let r = res();
await handlePilots({ body: { action: "pilot_save", display_name: "A", city: "B", province: "BC",
  services: [{ category_key: "thermal", title: "Thermal Operations", price_unit: "quote", stock_photo_id: 7859787, photo_url: "https://evil.example/x.jpg" }] } }, r, user);
check("allowlisted stock saves canonical Pexels URL, arbitrary URL ignored", () => {
  assert.equal(r.statusCode, 200);
  assert.match(inserted[0].photo_url, /^https:\/\/images\.pexels\.com\/photos\/7859787\//);
  assert.equal(inserted[0].photo_url.includes("evil"), false);
  assert.equal(r.payload.pilot.services[0].photoSource, "stock");
  assert.equal(r.payload.pilot.services[0].stockPhotoId, 7859787);
});
r = res();
await handlePilots({ body: { action: "pilot_save", display_name: "A", city: "B", province: "BC",
  services: [{ category_key: "thermal", title: "Thermal Operations", price_unit: "quote", stock_photo_id: 7098056 }] } }, r, user);
check("stock from another category rejected", () => {
  assert.equal(r.statusCode, 400); assert.equal(r.payload.error, "invalid_stock_photo");
});
r = res();
await handlePilots({ body: { action: "pilot_service_order", service_ids: ["svc-b", "svc-a"] } }, r, user);
check("owner Save order persists sort_order", () => {
  assert.equal(r.statusCode, 200); assert.equal(patches.length, 2);
  assert.deepEqual(patches.map((x) => x[1].sort_order), [0, 1]);
});
r = res();
await handlePilots({ body: { action: "pilot_service_order", service_ids: ["svc-b", "someone-else"] } }, r, user);
check("foreign service id rejected", () => assert.equal(r.statusCode, 400));
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
check("compact hamburger drag, picker, Save order, FR, mobile grid", () => {
  for (const needle of ["pilot-svc-grip", "M4 7h16M4 12h16M4 17h16", "ppSaveOrder", "ps-stock-grid", "Stock photo", "Your photo", "Photo de banque d’images", "poignée hamburger", "pilot_service_order", "Build 2026-12-23e", "ppReorder", "reorder-mode", "pilot-svc-body", "ps-summary-thumb", "ps-summary-title", "pilot-drag-placeholder", "Done reordering", "Réordonner les services"])
    assert.ok(html.includes(needle), needle);
  assert.match(html, /@media\(max-width:560px\)\{\.ps-stock-grid\{grid-template-columns:repeat\(2/);
});
console.log(`${passed} pilot stock/order checks passed`);
