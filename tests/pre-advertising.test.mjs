// Runnable simulations for pre-advertising hardening.
// No real/test Stripe, Supabase, Cloudflare, or Resend calls: fetch is
// mocked below. Run: node tests/pre-advertising.test.mjs
import assert from "node:assert/strict";

process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role";
process.env.SUPABASE_ANON_KEY = "test-anon";
process.env.STRIPE_SECRET_KEY = "sk_test_simulation_only";
process.env.RESEND_API_KEY = "re_simulation_only";
process.env.SITE_URL = "https://www.dronemapcanada.ca";
process.env.CASL_POSTAL_ADDRESS = "PO Box 123, Kelowna, BC V1Y 0A1";

let handler = null;
let calls = [];
global.fetch = async (url, opts = {}) => {
  const call = {
    url: String(url),
    method: opts.method || "GET",
    body: opts.body,
    headers: opts.headers || {},
  };
  calls.push(call);
  const out = await handler(call);
  const status = out?.status || 200;
  const body = out?.body ?? [];
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => typeof body === "string" ? body : JSON.stringify(body),
  };
};

const { handlePrivacy } = await import("../api/_privacy.js");
const { adminResolveDispute } = await import("../api/_bookings.js");
const { guestBotCheck } = await import("../api/_bot.js");
const { sendEmail, welcomeProviderEmail, verifyUnsubscribeToken,
  unsubscribeToken } = await import("../api/_email.js");

const res = () => ({
  statusCode: 200, payload: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.payload = payload; return this; },
});
const req = (body, headers = {}) => ({ method: "POST", body, headers });
const jsonBody = (call) => call.body ? JSON.parse(call.body) : null;
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`); };

const providerId = "11111111-1111-4111-8111-111111111111";
const otherProviderId = "22222222-2222-4222-8222-222222222222";
const serviceId = "33333333-3333-4333-8333-333333333333";
const bookingId = "44444444-4444-4444-8444-444444444444";
const owner = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", email: "owner@example.ca" };
const providerRow = {
  id: providerId, user_id: owner.id, display_name: "Owner", city: "Kelowna",
  province: "BC", verified: true, suspended: false, credentials: [],
  availability: [], roc_a_examiner: false,
};

// Privacy: owner can update own profile; another provider is denied.
handler = async (call) => {
  if (call.url.includes(`/provider_profiles?id=eq.${providerId}`) && call.method === "GET")
    return { body: [providerRow] };
  if (call.url.includes(`/provider_profiles?id=eq.${otherProviderId}`) && call.method === "GET")
    return { body: [{ ...providerRow, id: otherProviderId, user_id: "someone-else" }] };
  if (call.method === "PATCH") return { body: [] };
  return { body: [] };
};
let r = res();
await handlePrivacy(req({ action: "priv_provider_update", provider_id: providerId,
  patch: { display_name: "Owner Updated", verified: false, tax_number: "nope" } }), r, owner);
check("privacy owner update succeeds", () => assert.equal(r.statusCode, 200));
check("privacy update strips privileged fields", () => {
  const patch = calls.find((c) => c.method === "PATCH");
  assert.equal(jsonBody(patch).display_name, "Owner Updated");
  assert.equal("verified" in jsonBody(patch), false);
  assert.equal("tax_number" in jsonBody(patch), false);
  assert.deepEqual(jsonBody(patch).credentials,
    ["Transport Canada Flight Reviewer",
     "Advanced Operations with Flight Reviewer Rating"]);
});
calls = []; r = res();
await handlePrivacy(req({ action: "priv_provider_update", provider_id: otherProviderId,
  patch: { display_name: "Hijack" } }), r, owner);
check("privacy other-provider update denied", () => assert.equal(r.statusCode, 403));

// Privacy: service save forces owner/provider/verified state server-side.
calls = [];
handler = async (call) => {
  if (call.url.includes("/provider_profiles?") && call.method === "GET")
    return { body: [providerRow] };
  if (call.url.includes("/services?provider_id=") && call.method === "GET")
    return { body: [] };
  if (call.url.endsWith("/services") && call.method === "POST")
    return { body: [{ id: serviceId, ...jsonBody(call) }] };
  return { body: [] };
};
r = res();
await handlePrivacy(req({ action: "priv_service_save", provider_id: providerId,
  offering_key: "adv-review", price_cents: 25000, duration_min: 90,
  price_unit: "flat", description: "Review", includes: ["Flight review"] }), r, owner);
check("privacy service save succeeds", () => assert.equal(r.statusCode, 200));
check("privacy service save canonicalizes offering", () => {
  assert.equal(r.payload.service.title, "Advanced Flight Review");
  assert.equal(r.payload.service.provider_user_id, owner.id);
  assert.equal(r.payload.service.is_active, true);
});

// Dispute simulation helper.
async function dispute({ booking, payout, body, stripeFail = null }) {
  calls = [];
  handler = async (call) => {
    if (call.url.includes("/auth/v1/user"))
      return { body: { id: "admin-id", email: "admin@dronemapcanada.ca" } };
    if (call.url.includes("/profiles?")) return { body: [{ role: "platform_admin" }] };
    if (call.url.includes(`/bookings?id=eq.${bookingId}`) && call.method === "GET")
      return { body: [booking] };
    if (call.url.includes("/payouts?booking_id=")) return { body: payout ? [payout] : [] };
    if (call.url.includes("api.stripe.com")) {
      if (stripeFail && call.url.includes(stripeFail))
        return { status: 402, body: { error: { message: "simulated stripe failure" } } };
      if (call.url.includes("/payment_intents/"))
        return { body: { id: "pi_simulated",
          latest_charge: { id: "ch_simulated", amount_refunded: 0 } } };
      if (call.url.includes("/reversals") && call.method === "GET")
        return { body: { data: [] } };
      return { body: { id: call.url.includes("/refunds") ? "re_simulated" : "trr_simulated",
        status: "succeeded" } };
    }
    if (call.url.includes("api.resend.com")) return { body: { id: "email_simulated" } };
    if (call.method === "PATCH" && call.url.includes("/bookings?"))
      return { body: [booking] };
    if (call.method === "PATCH" && call.url.includes("/payouts?"))
      return { body: [payout || { id: "payout-1" }] };
    return { body: [] };
  };
  const out = res();
  await adminResolveDispute(req({ booking_id: bookingId, ...body },
    { authorization: "Bearer simulated" }), out);
  return out;
}
const disputed = {
  id: bookingId, status: "disputed", total_cents: 50850, province: "ON",
  candidate_email: "candidate@example.ca", provider_user_id: owner.id,
  stripe_payment_intent_id: "pi_simulated", completion_date: "2026-12-20",
  completion_result: "pass", service_title: "Advanced Flight Review",
  provider_name: "Owner", scheduled_date: "2026-12-20",
};
r = await dispute({
  booking: disputed,
  payout: { id: "payout-1", provider_transfer_id: "tr_provider",
    admin_transfer_id: "tr_province", provider_cents: 35595, admin_cents: 12713 },
  body: { resolution: "refund" },
});
check("dispute full refund succeeds", () => assert.equal(r.statusCode, 200));
check("dispute reverses transfers before refund", () => {
  const stripeCalls = calls.filter((c) => c.url.includes("api.stripe.com") &&
    c.method === "POST" &&
    (c.url.includes("/reversals") || c.url.endsWith("/refunds")));
  assert.match(stripeCalls[0].url, /transfers\/tr_provider\/reversals/);
  assert.match(stripeCalls[1].url, /transfers\/tr_province\/reversals/);
  assert.match(stripeCalls[2].url, /\/refunds$/);
  assert.equal(r.payload.status, "cancelled");
});
r = await dispute({
  booking: disputed,
  payout: { id: "payout-1", provider_transfer_id: "tr_provider", provider_cents: 35595 },
  body: { resolution: "refund", refund_cents: 10000 },
});
check("dispute partial after release refused", () => {
  assert.equal(r.statusCode, 400);
  assert.equal(r.payload.error, "partial_after_release");
  assert.equal(calls.some((c) => c.url.includes("/reversals") || c.url.endsWith("/refunds")), false);
});
r = await dispute({
  booking: { ...disputed, completion_date: null, completion_result: null },
  payout: { id: "payout-1", status: "pending" },
  body: { resolution: "refund", refund_cents: 10000 },
});
check("dispute partial before completion returns to scheduled", () => {
  assert.equal(r.statusCode, 200);
  assert.equal(r.payload.status, "scheduled");
  const payoutPatch = calls.find((c) => c.method === "PATCH" &&
    c.url.includes("/payouts?"));
  const body = jsonBody(payoutPatch);
  assert.equal(body.status, "partially_refunded");
  assert.equal(body.gross_cents, 40850);
  assert.equal(body.provider_cents + body.admin_cents + body.platform_cents, 40850);
});
r = await dispute({
  booking: disputed, payout: null, body: { resolution: "release" },
});
check("dispute release returns completed booking to completed", () => {
  assert.equal(r.statusCode, 200);
  assert.equal(r.payload.status, "completed");
});

// Turnstile: pair required, hostname/action validated, outage fail-open.
process.env.TURNSTILE_SITE_KEY = "site";
delete process.env.TURNSTILE_SECRET_KEY;
handler = async () => ({ body: [] });
let bot = await guestBotCheck(req({ turnstile_token: "x", form_started_at: Date.now() - 5000 }, {}), {});
check("turnstile half-configured fails closed", () => assert.equal(bot?.status, 400));
process.env.TURNSTILE_SECRET_KEY = "secret";
handler = async () => ({ body: { success: true, hostname: "evil.example",
  action: "guest_checkout" } });
bot = await guestBotCheck(req({ turnstile_token: "x", form_started_at: Date.now() - 5000 }, {}), {});
check("turnstile wrong hostname rejected", () => assert.equal(bot?.status, 400));
handler = async () => ({ body: { success: true,
  hostname: "www.dronemapcanada.ca", action: "guest_checkout" } });
bot = await guestBotCheck(req({ turnstile_token: "x", form_started_at: Date.now() - 5000 }, {}), {});
check("turnstile valid token passes", () => assert.equal(bot, null));
handler = async () => ({ status: 503, body: {} });
bot = await guestBotCheck(req({ turnstile_token: "x", form_started_at: Date.now() - 5000 }, {}), {});
check("turnstile Cloudflare outage fails open with other checks", () =>
  assert.equal(bot, null));

// CASL: suppression skips invite mail; signed token verifies; footer
// carries the configured postal address and no preset availability.
handler = async (call) => {
  if (call.url.includes("/email_suppressions?")) return { body: [{ email: "a@example.ca" }] };
  return { body: { id: "email_simulated" } };
};
const suppressed = await sendEmail({ to: "a@example.ca", subject: "Invite",
  html: "<html><body>Hi</body></html>", text: "Hi", listUnsubscribe: true });
check("CASL suppressed invite skipped", () =>
  assert.equal(suppressed.skipped, "suppressed"));
check("CASL unsubscribe token verifies", () =>
  assert.equal(verifyUnsubscribeToken("a@example.ca",
    unsubscribeToken("a@example.ca")), true));
const welcome = welcomeProviderEmail({ name: "Robin", city: "Kelowna", province: "BC" });
check("email footer postal address + no preset availability", () => {
  assert.match(welcome.html, /PO Box 123, Kelowna, BC V1Y 0A1/);
  assert.doesNotMatch(welcome.html, /preset Monday|7 a\.m\.–7 p\.m\./);
});

// Amazing steps 3-10: analytics privacy + static public surfaces.
const { sanitizeAnalyticsEvent } = await import("../api/_analytics.js");
check("analytics strips PII and rejects unknown events", () => {
  assert.deepEqual(sanitizeAnalyticsEvent({event:"service_view",route:"service",province:"bc",category:"Flight Review!",language:"fr",email:"x@y.ca",ip:"1.2.3.4"}),
    {event:"service_view",route_bucket:"service",province:"BC",category:"flightreview",language:"fr"});
  assert.equal(sanitizeAnalyticsEvent({event:"email_click"}), null);
});
const fs = await import("node:fs");
const index = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
const share = fs.readFileSync(new URL("../og-share.svg", import.meta.url), "utf8");
check("landing partnerships share and request-only copy present", () => {
  assert.match(index, /viewPlaceLanding/);
  assert.match(index, /viewPartnerships/);
  assert.match(index, /Request reschedule/);
  assert.match(index, /no refund is promised/i);
  assert.match(index, /og:image" content="https:\/\/www\.dronemapcanada\.ca\/og-share\.png\?v=20261220cs"/);
  assert.match(index, /twitter:image" content="https:\/\/www\.dronemapcanada\.ca\/og-share\.png\?v=20261220cs"/);
  assert.match(index, /og:image:type" content="image\/png"/);
  assert.doesNotMatch(index, /og-share\.svg/);
  assert.match(share, /width="1200" height="630"/);
});

console.log(`\n${passed} simulation checks passed`);
