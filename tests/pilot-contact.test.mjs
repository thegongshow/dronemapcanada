// Hire a Pilot direct-contact simulations. Fetch mocked; no live calls.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role";
process.env.SITE_URL = "https://www.dronemapcanada.ca";
process.env.RESEND_API_KEY = "test-resend";
delete process.env.TURNSTILE_SITE_KEY;
delete process.env.TURNSTILE_SECRET_KEY;

let calls = [], recentCount = 0;
global.fetch = async (url, opts = {}) => {
  const call = { url: String(url), method: opts.method || "GET",
    body: opts.body, headers: opts.headers || {} };
  calls.push(call);
  let body = [];
  if (call.url.includes("api.resend.com")) body = { id: "email-1" };
  else if (call.url.includes("pilot_profiles?slug="))
    body = [{ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      user_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      slug: "robin-bloch-kelowna", display_name: "Robin Bloch",
      city: "Kelowna", province: "BC", verified: true, suspended: false,
      accept_inquiries: true }];
  else if (call.url.includes("provider_profiles?verified=")) body = [];
  else if (call.url.includes("profiles?id=in.")) body = [];
  else if (call.url.includes("pilot_inquiries?requester_email="))
    body = Array.from({ length: recentCount }, (_, i) => ({ id: String(i) }));
  else if (call.url.endsWith("/pilot_inquiries") && call.method === "POST") {
    const sent = JSON.parse(call.body);
    body = [{ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", ...sent }];
  } else if (call.url.includes("profiles?id=eq."))
    body = [{ email: "pilot@example.ca", display_name: "Robin Bloch" }];
  return { ok: true, status: 200, json: async () => body,
    text: async () => JSON.stringify(body) };
};
const { handlePilots } = await import("../api/_pilots.js");
const res = () => ({ statusCode: 200, payload: null,
  status(c) { this.statusCode = c; return this; },
  json(p) { this.payload = p; return this; } });
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`); };
const guestBody = { action: "pilot_inquiry", slug: "robin-bloch-kelowna",
  requester_name: "Casey Customer", requester_email: "casey@example.ca",
  requester_phone: "250-555-0100", service_title: "Thermal Operations",
  category_key: "thermal", location: "Kelowna, BC",
  preferred_date: "2026-12-28", budget: "$500",
  message: "Please inspect our building envelope.",
  form_started_at: Date.now() - 5000 };

// Guest direct message: stored with every detail, pilot + admin emailed,
// pilot email replies directly to the customer.
calls = []; recentCount = 0;
let r = res();
await handlePilots({ body: guestBody, headers: {} }, r, null);
check("guest direct message succeeds", () => assert.equal(r.statusCode, 200));
check("inquiry stored with contact and job details", () => {
  const post = calls.find((c) => c.url.endsWith("/pilot_inquiries"));
  const body = JSON.parse(post.body);
  assert.equal(body.requester_name, "Casey Customer");
  assert.equal(body.requester_phone, "250-555-0100");
  assert.equal(body.location, "Kelowna, BC");
  assert.equal(body.budget, "$500");
  assert.match(body.message, /building envelope/);
});
check("pilot and admin emailed from hello with customer reply-to", () => {
  const emails = calls.filter((c) => c.url.includes("api.resend.com"))
    .map((c) => JSON.parse(c.body));
  assert.equal(emails.length, 2);
  assert.match(emails[0].from, /hello@dronemapcanada\.ca/);
  assert.equal(emails[0].to[0], "pilot@example.ca");
  assert.equal(emails[0].reply_to, "casey@example.ca");
  assert.equal(emails[1].to[0], "admin@dronemapcanada.ca");
  assert.match(emails[0].subject, /direct message/i);
  assert.match(emails[0].text, /Français/);
});

// Signed-in customer: no timing/Turnstile token required, identity prefilled
// server-side when fields are blank.
calls = [];
r = res();
await handlePilots({ body: { action: "pilot_inquiry",
  slug: "robin-bloch-kelowna", message: "Signed-in hello",
  service_title: "General inquiry" }, headers: {} }, r,
  { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    email: "member@example.ca", name: "Member Customer" });
check("signed-in direct message succeeds without captcha timing", () => {
  assert.equal(r.statusCode, 200);
  const post = calls.find((c) => c.url.endsWith("/pilot_inquiries"));
  const body = JSON.parse(post.body);
  assert.equal(body.requester_email, "member@example.ca");
  assert.equal(body.requester_user_id,
    "dddddddd-dddd-4ddd-8ddd-dddddddddddd");
});

// Honeypot silently drops; instant guest submit is rejected; hourly cap holds.
calls = [];
r = res();
await handlePilots({ body: { ...guestBody, website: "spam.example" },
  headers: {} }, r, null);
check("honeypot silently drops without storing", () => {
  assert.equal(r.statusCode, 200);
  assert.equal(calls.some((c) => c.url.endsWith("/pilot_inquiries")), false);
});
r = res();
await handlePilots({ body: { ...guestBody, form_started_at: Date.now() },
  headers: {} }, r, null);
check("instant guest submit rejected", () => assert.equal(r.statusCode, 400));
calls = []; recentCount = 5;
r = res();
await handlePilots({ body: guestBody, headers: {} }, r, null);
check("hourly per-email cap enforced", () => assert.equal(r.statusCode, 429));

// Static UI: equal card actions, popup/profile contact, full form,
// guest Turnstile action, pilot inbox guidance, FR, build marker.
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
check("direct contact UI everywhere, symmetrical and bilingual", () => {
  assert.match(html, /pilot-card-actions/);
  assert.match(html, /#contact">Contact pilot/);
  assert.match(html, /data-pilot-contact>Contact pilot/);
  assert.match(html, /Message pilot directly/);
  assert.match(html, /id="qPhone"[^>]+autocomplete="tel"/);
  assert.match(html, /id="qBudget"/);
  assert.match(html, /action:"pilot_contact"/);
  assert.match(html, /Messages &amp; quote requests/);
  assert.match(html, /Reply directly by email or phone/);
  assert.match(html, /Contacter le pilote/);
  assert.match(html, /Manage my profile/);
  assert.match(html, /Gérer mon profil/);
  assert.match(html, /data-pilot-manage-slot/);
  assert.match(html, /isMyPilot\(p\)/);
  assert.doesNotMatch(html, /Reviews for pilot work are coming later/);
  assert.match(html, /Build 2026-12-20cr/);
});
console.log(`${passed} pilot contact checks passed`);
