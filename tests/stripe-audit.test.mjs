// Stripe thorough audit simulations (Build 2026-12-21d).
// NO real or test-mode Stripe/Supabase/Resend calls and no money moves:
// global fetch is mocked and every identifier below is fabricated.
// Covers checkout (tax / no-tax / rental), webhook confirm/expire/fail,
// receipt PDF + calendar ICS, completion -> 70/25/5 release, and
// dispute / refund / chargeback paths. Checks labelled KNOWN GAP assert
// the CURRENT (undesired) behaviour so a fix visibly breaks the check
// and forces this file + the audit report to be updated.
// Run: node tests/stripe-audit.test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";

process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role";
process.env.SUPABASE_ANON_KEY = "test-anon";
process.env.STRIPE_SECRET_KEY = "sk_test_simulation_only";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_simulation_only";
process.env.STRIPE_WEBHOOK_SECRET_CONNECT = "connect-simulation-secret";
delete process.env.STRIPE_WEBHOOK_SECRET_V2;
process.env.RESEND_API_KEY = "re_simulation_only";
process.env.SITE_URL = "https://www.dronemapcanada.ca";
delete process.env.TURNSTILE_SITE_KEY;
delete process.env.TURNSTILE_SECRET_KEY;

let handler = null;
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

const { splitBooking, splitBaseCents, estimatedStripeFeeCents } =
  await import("../api/_fees.js");
const { rentalChargeCents, rentalEligibleService } =
  await import("../api/_rentals.js");
const { bookingReceiptEmail, bookingIcs } = await import("../api/_email.js");
const checkout = (await import("../api/create-checkout.js")).default;
const webhook = (await import("../api/stripe-webhook.js")).default;
const { confirmPaidBooking } = await import("../api/_confirm.js");
const completeBooking = (await import("../api/complete-booking.js")).default;
const { validateCompletion } = await import("../api/complete-booking.js");
const { releaseOne } = await import("../api/_release.js");
const { adminResolveDispute } = await import("../api/_bookings.js");

const res = () => ({ statusCode: 200, payload: null,
  status(c) { this.statusCode = c; return this; },
  json(p) { this.payload = p; return this; },
  setHeader() {}, send(p) { this.payload = p; return this; } });
const jsonBody = (c) => c?.body ? JSON.parse(c.body) : null;
const form = (c) => new URLSearchParams(c.body);
let passed = 0, gaps = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`); };
const gap = (name, fn) => { fn(); gaps++; console.log(`KNOWN GAP - ${name}`); };

const bookingId = "44444444-4444-4444-8444-444444444444";
const providerId = "11111111-1111-4111-8111-111111111111";
const serviceId = "33333333-3333-4333-8333-333333333333";
const providerUser = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const adminUser = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const candidateUser = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

// ---------- Pure split math: tax / no-tax / rental / legacy / refund ----------
check("split 70/25/5 on service+rental+GST+PST total, sums exactly", () => {
  // $450 service + $75 rental = $525; GST 5% $26.25; PST 7% $36.75.
  const b = { subtotal_cents: 52500, tax_cents: 6300, total_cents: 58800,
    platform_fee_cents: 0 };
  const s = splitBooking(b);
  assert.equal(splitBaseCents(b), 58800);
  assert.deepEqual([s.providerCents, s.provinceCents, s.platformCents],
    [41160, 14700, 2940]);
  assert.equal(s.providerCents + s.provinceCents + s.platformCents, 58800);
});
check("split no-tax odd cents rounds and still sums exactly", () => {
  const s = splitBooking({ subtotal_cents: 25001, tax_cents: 0,
    total_cents: 25001, platform_fee_cents: 0 });
  assert.deepEqual([s.providerCents, s.provinceCents, s.platformCents],
    [17501, 6250, 1250]);
  assert.equal(s.providerCents + s.provinceCents + s.platformCents, 25001);
});
check("split tiny total: provider gets the cent, shares sum", () => {
  const s = splitBooking({ subtotal_cents: 1, tax_cents: 0, total_cents: 1,
    platform_fee_cents: 0 });
  assert.equal(s.providerCents + s.provinceCents + s.platformCents, 1);
});
check("legacy customer-fee booking keeps 70/30 + retained fee", () => {
  const s = splitBooking({ subtotal_cents: 10000, tax_cents: 500,
    total_cents: 11000, platform_fee_cents: 500 });
  assert.deepEqual([s.providerCents, s.provinceCents, s.platformCents],
    [7350, 3150, 500]);
});
check("partial refund reduces split base before 70/25/5", () => {
  const s = splitBooking({ subtotal_cents: 52500, tax_cents: 6300,
    total_cents: 58800, platform_fee_cents: 0, dispute_refund_cents: 8800 });
  assert.equal(s.grossCents, 50000);
  assert.deepEqual([s.providerCents, s.provinceCents, s.platformCents],
    [35000, 12500, 2500]);
});
check("platform 5% covers est. Stripe fee only above ~$14.29", () => {
  assert.ok(estimatedStripeFeeCents(1000) > 50);   // $10: fee 59c > 5% 50c
  assert.ok(estimatedStripeFeeCents(58800) < 2940);
});
check("rental hourly bills ceil hours; flat bills once; ROC-A ineligible", () => {
  assert.equal(rentalChargeCents(
    { enabled: true, priceCents: 5000, unit: "hour" }, 90), 10000);
  assert.equal(rentalChargeCents(
    { enabled: true, priceCents: 5000, unit: "flat_booking" }, 90), 5000);
  assert.equal(rentalEligibleService(
    { service_type: "roc_a_exam", offering_key: "roc-a" }), false);
  assert.equal(rentalEligibleService(
    { service_type: "flight_review", offering_key: "adv-review" }), true);
});

// ---------- Receipt PDF + calendar ICS (pure) ----------
const receiptBooking = { id: bookingId, candidate_name: "Casey Candidate",
  candidate_email: "casey@example.ca", candidate_phone: "250-555-0100",
  service_title: "Advanced Flight Review", provider_name: "Owner Reviewer",
  supplier_name: "Owner Reviewer Ltd", supplier_tax_number: "123456789RT0001",
  supplier_city: "Kelowna", supplier_province: "BC", city: "Kelowna",
  province: "BC", scheduled_date: "2027-01-15", scheduled_time: "10:00:00",
  duration_min: 90, subtotal_cents: 52500, tax_cents: 6300,
  tax_breakdown: [{ label: "GST", rate: 5, cents: 2625 },
                  { label: "PST", rate: 7, cents: 3675 }],
  platform_fee_cents: 0, total_cents: 58800,
  drone_rental_selected: true, drone_rental_type: "DJI Mini 4 Pro",
  drone_rental_price_cents: 7500, drone_rental_unit: "flat_booking",
  location_name: "Field A", location_address: "1 Example Rd",
  location_city: "Kelowna", location_province: "BC",
  location_notes: "Park by the gate", notes: "private candidate note" };
check("receipt email carries PDF + ICS, supplier tax no., rental, total", () => {
  const mail = bookingReceiptEmail({ booking: receiptBooking });
  assert.equal(mail.attachments.length, 2);
  const pdf = Buffer.from(mail.attachments[0].content, "base64");
  assert.match(pdf.subarray(0, 8).toString(), /^%PDF-1\.4/);
  const pdfText = pdf.toString("latin1");
  assert.match(pdfText, /123456789RT0001/);
  assert.match(pdfText, /\$588\.00 CAD/);
  assert.match(mail.html, /GST \(5%\)/);
  assert.match(mail.html, /In-person drone rental/);
});
check("ICS floating local time, 90-min duration, no candidate PII", () => {
  const ics = Buffer.from(bookingIcs(receiptBooking).content, "base64")
    .toString("utf8");
  assert.match(ics, /DTSTART:20270115T100000\r\n/); // no Z: local wall time
  assert.match(ics, /DTEND:20270115T113000\r\n/);
  assert.match(ics, /LOCATION:Field A/);
  assert.doesNotMatch(ics, /250-555-0100|private candidate note/);
  const provIcs = Buffer.from(
    bookingIcs(receiptBooking, { providerView: true }).content, "base64")
    .toString("utf8");
  assert.match(provIcs, /250-555-0100/);
});
check("receipt PDF wraps long values + invoice date/payment/tax note", () => {
  const mail = bookingReceiptEmail({ booking: { ...receiptBooking,
    location_notes: "x".repeat(80),
    payment_method_label: "Visa ending 4242" } });
  const pdfText = Buffer.from(mail.attachments[0].content, "base64")
    .toString("latin1");
  assert.ok((pdfText.match(/x/g) || []).length >= 80);
  assert.match(pdfText, /Invoice date/);
  assert.match(pdfText, /Visa ending 4242/);
  assert.match(pdfText, /Tax note/);
});

// ---------- Checkout handler ----------
const future = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
const baseService = { id: serviceId, provider_id: providerId,
  provider_user_id: providerUser, provider_name: "Owner Reviewer",
  title: "Advanced Flight Review", city: "Kelowna", province: "BC",
  price_cents: 45000, duration_min: 90, is_active: true,
  service_type: "flight_review", offering_key: "adv-review" };
const baseProv = { display_name: "Owner Reviewer", city: "Kelowna",
  province: "BC", legal_name: "Owner Reviewer Ltd", charge_taxes: true,
  tax_number: "123456789RT0001",
  tax_rates: [{ label: "GST", rate: 5 }, { label: "PST", rate: 7 }],
  availability: [0, 1, 2, 3, 4, 5, 6].map((day) =>
    ({ day, start: "07:00", end: "19:00" })),
  verified: true, suspended: false, drone_rental_enabled: true,
  drone_rental_type: "DJI Mini 4 Pro", drone_rental_price_cents: 5000,
  drone_rental_unit: "hour", drone_rental_notes: "" };

async function runCheckout({ service = baseService, prov = baseProv,
  conflicts = [], body = {}, stripeStatus = 200 } = {}) {
  calls = [];
  handler = async (call) => {
    if (call.url.includes("/bookings?candidate_email=")) return { body: [] };
    if (call.url.includes("/services?id=eq.")) return { body: [service] };
    if (call.url.includes("/provider_payout_accounts?")) return { body: [] };
    if (call.url.includes("/bookings?provider_id=")) return { body: conflicts };
    if (call.url.includes("/provider_profiles?id=eq."))
      return { body: prov ? [prov] : [] };
    if (call.url.includes("/provider_locations?")) return { body: [] };
    if (call.url.endsWith("/rest/v1/bookings") && call.method === "POST")
      return { body: [{ id: bookingId, ...jsonBody(call) }] };
    if (call.url.includes("api.stripe.com/v1/checkout/sessions"))
      return stripeStatus === 200
        ? { body: { id: "cs_test_sim", url: "https://checkout.stripe.example/sim" } }
        : { status: stripeStatus,
            body: { error: { message: "simulated decline of session create" } } };
    return { body: [] };
  };
  const out = res();
  await checkout({ method: "POST", headers: { "x-forwarded-for": "203.0.113.9" },
    body: { service_id: serviceId, scheduled_date: future,
      scheduled_time: "10:00", guest_name: "Casey Candidate",
      guest_email: "casey@example.ca", candidate_phone: "250-555-0100",
      form_started_at: Date.now() - 5000, ...body } }, out);
  return out;
}
let r = await runCheckout({ body: { drone_rental: true,
  drone_rental_terms_ack: true } });
check("checkout tax+rental: booking + Stripe line items total $616.00", () => {
  assert.equal(r.statusCode, 200);
  const insert = jsonBody(calls.find((c) =>
    c.url.endsWith("/rest/v1/bookings") && c.method === "POST"));
  assert.equal(insert.status, "pending_payment");
  assert.equal(insert.subtotal_cents, 55000); // 45000 + 2 billed hrs x 5000
  assert.equal(insert.tax_cents, 6600);       // GST 2750 + PST 3850
  assert.equal(insert.total_cents, 61600);
  assert.equal(insert.platform_fee_cents, 0);
  assert.equal(insert.supplier_tax_number, "123456789RT0001");
  assert.equal(insert.drone_rental_billed_hours, 2);
  const f = form(calls.find((c) => c.url.includes("checkout/sessions")));
  const amounts = [0, 1, 2, 3].map((i) =>
    Number(f.get(`line_items[${i}][price_data][unit_amount]`)));
  assert.deepEqual(amounts, [45000, 10000, 2750, 3850]);
  assert.equal(amounts.reduce((a, b) => a + b, 0), insert.total_cents);
  assert.equal(f.get("payment_intent_data[transfer_group]"),
    `booking_${bookingId}`);
  assert.equal(f.get("metadata[split]"), "provider_70_province_25_platform_5");
  assert.equal(f.get("customer_email"), "casey@example.ca");
  assert.equal(f.get("excluded_payment_method_types[0]"), "wechat_pay");
  assert.equal(f.has("payment_method_types[0]"), false); // wallets via Dashboard
  const expires = Number(f.get("expires_at"));
  assert.ok(expires > Date.now() / 1000 + 3000 &&
            expires < Date.now() / 1000 + 4200);
});
r = await runCheckout({ prov: { ...baseProv, charge_taxes: false } });
check("checkout no-tax: single line item, no supplier tax number shown", () => {
  assert.equal(r.statusCode, 200);
  const insert = jsonBody(calls.find((c) =>
    c.url.endsWith("/rest/v1/bookings") && c.method === "POST"));
  assert.equal(insert.tax_cents, 0);
  assert.equal(insert.total_cents, 45000);
  assert.equal(insert.supplier_tax_number, null);
  const f = form(calls.find((c) => c.url.includes("checkout/sessions")));
  assert.equal(f.has("line_items[1][price_data][unit_amount]"), false);
});
r = await runCheckout({ service: { ...baseService,
  service_type: "roc_a_exam", offering_key: "roc-a", title: "ROC-A Exam" },
  body: { drone_rental: true, drone_rental_terms_ack: true } });
check("checkout rental refused for ROC-A exam", () => {
  assert.equal(r.statusCode, 400);
  assert.equal(r.payload.error, "drone_rental_not_available");
  assert.equal(calls.some((c) => c.url.includes("api.stripe.com")), false);
});
r = await runCheckout({ body: { drone_rental: true } });
check("checkout rental refused without damage-terms acknowledgement", () => {
  assert.equal(r.statusCode, 400);
  assert.equal(r.payload.error, "drone_rental_terms_required");
});
r = await runCheckout({ conflicts: [{ id: "other", status: "scheduled",
  scheduled_time: "10:30:00", duration_min: 60,
  created_at: new Date().toISOString() }] });
check("checkout overlapping scheduled slot refused, no Stripe call", () => {
  assert.equal(r.statusCode, 409);
  assert.equal(r.payload.error, "slot_taken");
  assert.equal(calls.some((c) => c.url.includes("api.stripe.com")), false);
});
r = await runCheckout({ prov: { ...baseProv, suspended: true } });
check("checkout suspended provider refused", () =>
  assert.equal(r.statusCode, 409));
r = await runCheckout({ stripeStatus: 402 });
check("checkout Stripe create failure cancels pending booking", () => {
  assert.equal(r.statusCode, 500);
  const patch = calls.find((c) => c.method === "PATCH" &&
    c.url.includes("/bookings?"));
  assert.equal(jsonBody(patch).status, "cancelled");
});

// ---------- Webhook ----------
function signedEvent(event, secret = process.env.STRIPE_WEBHOOK_SECRET) {
  const payload = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", secret)
    .update(`${t}.${payload}`).digest("hex");
  return { method: "POST",
    headers: { "stripe-signature": `t=${t},v1=${sig}` },
    async *[Symbol.asyncIterator]() { yield Buffer.from(payload); } };
}
const paidBooking = { ...receiptBooking, status: "scheduled",
  candidate_id: candidateUser, provider_user_id: providerUser,
  stripe_payment_intent_id: "pi_sim", paid_at: new Date().toISOString() };
async function runWebhook(event, mock, secret) {
  calls = [];
  handler = mock;
  const out = res();
  await webhook(signedEvent(event, secret), out);
  return out;
}
const completedEvent = { id: "evt_sim_1", type: "checkout.session.completed",
  livemode: false, data: { object: { id: "cs_test_sim",
    payment_status: "paid", payment_intent: "pi_sim", amount_total: 58800,
    currency: "cad", metadata: { booking_id: bookingId } } } };
let dedupeSeen = new Set();
const webhookMock = async (call) => {
  if (call.url.endsWith("/rest/v1/payment_events")) {
    const id = jsonBody(call).id;
    if (dedupeSeen.has(id)) return { body: [] };
    dedupeSeen.add(id); return { body: [{ id }] };
  }
  if (call.url.includes("/bookings?id=eq.") && call.method === "GET" &&
      call.url.includes("select=id,total_cents"))
    return { body: [{ id: bookingId, total_cents: 58800 }] };
  if (call.method === "PATCH" && call.url.includes("/bookings?"))
    return { body: [paidBooking] };
  if (call.url.includes("/services?id=eq.")) return { body: [{ bookings_count: 0 }] };
  if (call.url.includes("/profiles?id=eq."))
    return { body: [{ email: "owner@example.ca" }] };
  if (call.url.includes("api.resend.com")) return { body: { id: "em_sim" } };
  return { body: [] };
};
r = await runWebhook(completedEvent, webhookMock);
check("webhook paid checkout schedules booking + sends 3 emails w/ PDF+ICS", () => {
  assert.equal(r.statusCode, 200);
  const mails = calls.filter((c) => c.url.includes("api.resend.com"))
    .map(jsonBody);
  assert.equal(mails.length, 3); // candidate receipt, provider, admin
  const receipt = mails.find((m) => m.to[0] === "casey@example.ca");
  assert.deepEqual(receipt.attachments.map((a) => a.filename),
    ["Drone-Map-Canada-receipt.pdf", "Drone-Map-Canada-booking.ics"]);
});
r = await runWebhook(completedEvent, webhookMock);
check("webhook duplicate event id acked without re-sending email", () => {
  assert.equal(r.payload.duplicate, true);
  assert.equal(calls.some((c) => c.url.includes("api.resend.com")), false);
});
dedupeSeen = new Set();
r = await runWebhook({ ...completedEvent, id: "evt_sim_live", livemode: true },
  webhookMock);
check("webhook livemode mismatch (test key, live event) ignored", () =>
  assert.equal(r.payload.ignored, "livemode_mismatch"));
{
  const out = res();
  handler = webhookMock; calls = [];
  await webhook({ method: "POST",
    headers: { "stripe-signature": "t=1,v1=deadbeef" },
    async *[Symbol.asyncIterator]() { yield Buffer.from("{}"); } }, out);
  check("webhook bad signature rejected 400", () =>
    assert.equal(out.statusCode, 400));
}
for (const [type, id] of [["checkout.session.expired", "evt_exp"],
                          ["checkout.session.async_payment_failed", "evt_fail"]]) {
  dedupeSeen = new Set();
  r = await runWebhook({ id, type, livemode: false, data: { object: {
    id: "cs_test_sim", metadata: { booking_id: bookingId } } } }, webhookMock);
  check(`webhook ${type} cancels pending booking`, () => {
    assert.equal(r.statusCode, 200);
    const patch = calls.find((c) => c.method === "PATCH" &&
      c.url.includes("/bookings?"));
    assert.equal(jsonBody(patch).status, "cancelled");
  });
}
// Amount / currency guard on the shared confirm path.
handler = async (call) => call.url.includes("select=id,total_cents")
  ? { body: [{ id: bookingId, total_cents: 58800 }] } : { body: [] };
calls = [];
assert.equal(await confirmPaidBooking({ bookingId, sessionId: "cs_x",
  paymentIntent: "pi_sim", amountTotal: 100, currency: "cad" }), null);
assert.equal(await confirmPaidBooking({ bookingId, sessionId: "cs_x",
  paymentIntent: "pi_sim", amountTotal: 58800, currency: "usd" }), null);
check("confirm refuses amount mismatch and non-CAD", () =>
  assert.equal(calls.some((c) => c.method === "PATCH"), false));

// Chargeback + refund webhook transitions.
function chargeMock(booking, payout) {
  return async (call) => {
    if (call.url.endsWith("/rest/v1/payment_events"))
      return { body: [{ id: jsonBody(call).id }] };
    if (call.url.includes("/bookings?stripe_payment_intent_id="))
      return { body: [booking] };
    if (call.url.includes("/payouts?booking_id=") && call.method === "GET")
      return { body: payout ? [payout] : [] };
    if (call.url.includes("api.resend.com")) return { body: { id: "em_sim" } };
    if (call.url.includes("api.stripe.com") && call.url.includes("/reversals"))
      return call.method === "GET" ? { body: { data: [] } }
        : { body: { id: "trr_sim" } };
    if (call.url.includes("api.stripe.com"))
      return { body: { id: "re_sim", status: "succeeded" } };
    if (call.method === "PATCH") return { body: [booking || payout || {}] };
    return { body: [] };
  };
}
const completedBk = { ...paidBooking, status: "completed",
  completion_date: "2027-01-15", completion_result: "pass",
  completion_start_time: "10:00", completion_end_time: "11:30",
  tc_reference_number: "TC-SIM-1" };
r = await runWebhook({ id: "evt_dp1", type: "charge.dispute.created",
  livemode: false, data: { object: { id: "dp_sim", payment_intent: "pi_sim",
    reason: "fraudulent", amount: 58800 } } },
  chargeMock(completedBk, { id: "payout-1", status: "paid" }));
check("webhook chargeback created: completed -> disputed + admin alert", () => {
  const patch = calls.find((c) => c.method === "PATCH" &&
    c.url.includes("/bookings?"));
  assert.equal(jsonBody(patch).status, "disputed");
  assert.equal(jsonBody(patch).dispute_reason, "stripe_chargeback");
  assert.ok(calls.some((c) => c.url.includes("api.resend.com")));
});
r = await runWebhook({ id: "evt_dp2", type: "charge.dispute.closed",
  livemode: false, data: { object: { id: "dp_sim", payment_intent: "pi_sim",
    status: "won" } } },
  chargeMock({ ...completedBk, status: "disputed" }, null));
check("webhook chargeback won: booking restored to completed", () => {
  const patch = calls.find((c) => c.method === "PATCH" &&
    c.url.includes("/bookings?"));
  assert.equal(jsonBody(patch).status, "completed");
});
r = await runWebhook({ id: "evt_dp3", type: "charge.dispute.closed",
  livemode: false, data: { object: { id: "dp_sim", payment_intent: "pi_sim",
    status: "lost" } } },
  chargeMock({ ...completedBk, status: "disputed" },
    { id: "payout-1", status: "paid" }));
check("webhook chargeback lost: booking cancelled, payout refunded", () => {
  const patches = calls.filter((c) => c.method === "PATCH").map(jsonBody);
  assert.ok(patches.some((p) => p.status === "cancelled"));
  assert.ok(patches.some((p) => p.status === "refunded"));
});
r = await runWebhook({ id: "evt_dp4", type: "charge.dispute.closed",
  livemode: false, data: { object: { id: "dp_sim", payment_intent: "pi_sim",
    status: "warning_closed" } } },
  chargeMock({ ...completedBk, status: "disputed" },
    { id: "payout-1", status: "paid" }));
check("warning_closed inquiry restores booking, never cancels", () => {
  const patches = calls.filter((c) => c.method === "PATCH").map(jsonBody);
  assert.ok(patches.some((p) => p.status === "completed"));
  assert.ok(!patches.some((p) => p.status === "cancelled"));
});
r = await runWebhook({ id: "evt_rf1", type: "charge.refunded",
  livemode: false, data: { object: { id: "ch_sim", payment_intent: "pi_sim",
    amount: 58800, amount_refunded: 8800 } } },
  chargeMock({ ...paidBooking, status: "scheduled" },
    { id: "payout-1", status: "pending" }));
check("webhook partial refund: cumulative recorded, payout split reduced", () => {
  const bk = jsonBody(calls.find((c) => c.method === "PATCH" &&
    c.url.includes("/bookings?")));
  assert.equal(bk.dispute_refund_cents, 8800);
  assert.equal(bk.status, "scheduled");
  const po = jsonBody(calls.find((c) => c.method === "PATCH" &&
    c.url.includes("/payouts?")));
  assert.equal(po.status, "partially_refunded");
  assert.equal(po.provider_cents + po.admin_cents + po.platform_cents, 50000);
});
r = await runWebhook({ id: "evt_rf2", type: "charge.refunded",
  livemode: false, data: { object: { id: "ch_sim", payment_intent: "pi_sim",
    amount: 58800, amount_refunded: 58800 } } },
  chargeMock(completedBk, { id: "payout-1", status: "paid",
    provider_transfer_id: "tr_sim", provider_cents: 41160,
    admin_cents: 14700 }));
check("webhook full refund after completion cancels + auto-reverses", () => {
  const bk = jsonBody(calls.find((c) => c.method === "PATCH" &&
    c.url.includes("/bookings?")));
  assert.equal(bk.status, "cancelled");
  assert.equal(bk.dispute_resolution, "stripe_full_refund");
  assert.ok(calls.some((c) => c.method === "POST" &&
    c.url.includes("/transfers/tr_sim/reversals")));
});
// Dedupe-before-processing: a handler failure poisons Stripe's retry.
{
  const seen = new Map();
  const flaky = async (call) => {
    if (call.url.includes("/rest/v1/payment_events")) {
      if (call.method === "POST") {
        const id = jsonBody(call).id;
        if (seen.has(id)) return { body: [] };
        seen.set(id, { id, status: "processing", attempts: 1 });
        return { body: [{ id }] };
      }
      const id = decodeURIComponent(
        call.url.match(/id=eq\.([^&]+)/)?.[1] || "");
      if (call.method === "PATCH") {
        const row = seen.get(id);
        if (row) Object.assign(row, jsonBody(call));
        return { body: row ? [row] : [] };
      }
      return { body: seen.has(id) ? [seen.get(id)] : [] };
    }
    return { status: 500, body: { message: "db down" } };
  };
  const first = await runWebhook({ ...completedEvent, id: "evt_flaky" }, flaky);
  const retry = await runWebhook({ ...completedEvent, id: "evt_flaky" }, flaky);
  check("webhook handler 500 then Stripe retry is reprocessed", () => {
    assert.equal(first.statusCode, 500);
    assert.equal(retry.statusCode, 500); // DB still down, not acked duplicate
    assert.notEqual(retry.payload.duplicate, true);
  });
}

// ---------- Completion -> immediate 70/25/5 release ----------
check("completion validation: future date, end<=start, TC fields", () => {
  const badDate = validateCompletion({ completion_date: "2999-01-01",
    start_time: "10:00", end_time: "09:00", result: "pass" },
    { requiresTc: true });
  assert.ok(badDate.fields.completion_date);
  assert.ok(badDate.fields.end_time);
  assert.ok(badDate.fields.tc_reference_number);
  const ok = validateCompletion({ completion_date: "2026-12-20",
    start_time: "10:00", end_time: "11:30", result: "fail" },
    { requiresTc: false });
  assert.deepEqual(ok.fields, {});
});
const scheduledBk = { ...paidBooking, status: "scheduled",
  scheduled_date: "2026-12-20", service_title: "Advanced Prep Session" };
function releaseMock({ booking, accounts, capability = "active",
  provinceAdmin = true }) {
  return async (call) => {
    if (call.url.includes("/auth/v1/user"))
      return { body: { id: providerUser, email: "owner@example.ca" } };
    if (call.url.includes("/profiles?id=eq.") && call.url.includes("role"))
      return { body: [{ role: "provider", display_name: "Owner",
        email: "owner@example.ca" }] };
    if (call.url.includes("/services?id=eq."))
      return { body: [{ service_type: "prep_session",
        offering_key: "adv-prep", title: "Advanced Prep Session" }] };
    if (call.url.includes("/bookings?id=eq.") && call.method === "GET")
      return { body: [booking.current] };
    if (call.method === "PATCH" && call.url.includes("/bookings?")) {
      const body = jsonBody(call);
      if (body.status === "completed")
        booking.current = { ...booking.current, ...body };
      return { body: [booking.current] };
    }
    if (call.url.includes("/payouts?booking_id=") && call.method === "GET")
      return { body: booking.payout ? [booking.payout] : [] };
    if (call.url.includes("/provinces?code=eq."))
      return { body: provinceAdmin
        ? [{ admin_user_id: adminUser, admin_name: "BC Desk" }] : [] };
    if (call.url.endsWith("/rest/v1/payouts") && call.method === "POST") {
      booking.payout = { id: "payout-1", ...jsonBody(call) };
      return { body: [booking.payout] };
    }
    if (call.url.includes("/provider_payout_accounts?user_id=eq.")) {
      const uid = decodeURIComponent(call.url.split("user_id=eq.")[1]
        .split("&")[0]);
      return { body: accounts[uid] ? [accounts[uid]] : [] };
    }
    if (call.url.includes("api.stripe.com/v2/core/accounts/"))
      return { body: { configuration: { recipient: { capabilities: {
        stripe_balance: { stripe_transfers: { status: capability } } } } } } };
    if (call.url.includes("api.stripe.com/v1/payment_intents/"))
      return { body: { id: "pi_sim", latest_charge: "ch_sim" } };
    if (call.url.endsWith("api.stripe.com/v1/transfers"))
      return { body: { id: `tr_sim_${calls.filter((c) =>
        c.url.endsWith("/transfers")).length}` } };
    if (call.url.includes("/profiles?id=eq."))
      return { body: [{ email: "owner@example.ca" }] };
    if (call.url.includes("api.resend.com")) return { body: { id: "em_sim" } };
    return { body: [] };
  };
}
const bothAccounts = {
  [providerUser]: { user_id: providerUser, stripe_account_id: "acct_prov_sim",
    stripe_onboarding_complete: true },
  [adminUser]: { user_id: adminUser, stripe_account_id: "acct_admin_sim",
    stripe_onboarding_complete: true } };
{
  const state = { current: { ...scheduledBk }, payout: null };
  calls = []; handler = releaseMock({ booking: state, accounts: bothAccounts });
  r = res();
  await completeBooking({ method: "POST",
    headers: { authorization: "Bearer sim" },
    body: { action: "complete", booking_id: bookingId, attested: true,
      completion_date: "2026-12-20", start_time: "10:00", end_time: "11:30",
      result: "pass" } }, r);
  check("completion releases 70% provider + 25% province, source charge", () => {
    assert.equal(r.statusCode, 200);
    assert.equal(r.payload.payout_release.released, true);
    const transfers = calls.filter((c) =>
      c.url.endsWith("api.stripe.com/v1/transfers"));
    assert.equal(transfers.length, 2);
    const [prov, adm] = transfers.map((c) => form(c));
    assert.equal(prov.get("amount"), "41160");
    assert.equal(prov.get("destination"), "acct_prov_sim");
    assert.equal(prov.get("source_transaction"), "ch_sim");
    assert.equal(prov.get("transfer_group"), `booking_${bookingId}`);
    assert.equal(adm.get("amount"), "14700");
    assert.equal(adm.get("destination"), "acct_admin_sim");
    assert.match(transfers[0].headers["Idempotency-Key"], /payout_payout-1_provider_/);
    const finalPatch = calls.filter((c) => c.method === "PATCH" &&
      c.url.includes("/payouts?id=eq.")).map(jsonBody)
      .find((b) => b.status === "paid");
    assert.equal(finalPatch.platform_cents, 2940); // 5% stays on platform
  });
}
{
  const state = { current: { ...completedBk, service_title: "Advanced Prep" },
    payout: { id: "payout-1", booking_id: bookingId, status: "pending",
      provider_user_id: providerUser, admin_user_id: adminUser } };
  calls = [];
  handler = releaseMock({ booking: state, accounts: bothAccounts,
    capability: "inactive" });
  const out = await releaseOne({ ...state.payout }, providerUser);
  check("release refused while provider Connect capability inactive", () => {
    assert.equal(out.skipped, "provider_not_onboarded");
    assert.equal(calls.some((c) => c.url.endsWith("/transfers")), false);
  });
}
{
  const state = { current: { ...completedBk }, payout: null };
  calls = []; handler = releaseMock({ booking: state, accounts: bothAccounts,
    provinceAdmin: false });
  const out = await releaseOne({ id: "payout-1", booking_id: bookingId,
    status: "pending", provider_user_id: providerUser,
    admin_user_id: null }, providerUser);
  check("no province admin: provider paid, 25% held pending (not stranded)", () => {
    assert.equal(out.provider_released, true);
    assert.equal(out.admin_share, "held_treasury");
    assert.equal(out.released, false);
  });
}
{
  const state = { current: { ...completedBk, status: "disputed" },
    payout: null };
  calls = []; handler = releaseMock({ booking: state, accounts: bothAccounts });
  const out = await releaseOne({ id: "payout-1", booking_id: bookingId,
    status: "pending", provider_user_id: providerUser }, providerUser);
  check("disputed booking cannot release payout", () =>
    assert.equal(out.skipped, "booking_not_completed"));
}
{
  const state = { current: { ...completedBk, candidate_id: providerUser },
    payout: null };
  calls = []; handler = releaseMock({ booking: state, accounts: bothAccounts });
  const out = await releaseOne({ id: "payout-1", booking_id: bookingId,
    status: "pending", provider_user_id: providerUser }, providerUser);
  check("self-booking cannot release payout", () =>
    assert.equal(out.skipped, "self_booking_no_payout"));
}
check("daily cron retries partially_refunded + email outbox", () => {
  const src = fs.readFileSync(new URL("../api/release-payout.js",
    import.meta.url), "utf8");
  assert.match(src, /partially_refunded/);
  assert.match(src, /processEmailOutbox/);
});

// ---------- Candidate dispute + admin resolution failure paths ----------
{
  const state = { current: { ...completedBk, candidate_id: candidateUser },
    payout: { id: "payout-1", status: "paid" } };
  calls = [];
  handler = async (call) => {
    if (call.url.includes("/auth/v1/user"))
      return { body: { id: candidateUser, email: "casey@example.ca" } };
    if (call.url.includes("/bookings?id=eq.") && call.method === "GET")
      return { body: [state.current] };
    if (call.url.includes("/payouts?booking_id="))
      return { body: [state.payout] };
    if (call.method === "PATCH" && call.url.includes("/bookings?"))
      return { body: [{ ...state.current, ...jsonBody(call) }] };
    if (call.url.includes("/profiles?id=eq."))
      return { body: [{ email: "owner@example.ca" }] };
    if (call.url.includes("api.resend.com")) return { body: { id: "em_sim" } };
    return { body: [] };
  };
  r = res();
  await completeBooking({ method: "POST",
    headers: { authorization: "Bearer sim" },
    body: { action: "dispute", booking_id: bookingId,
      reason: "Reviewer did not show" } }, r);
  check("candidate can dispute completed/paid booking, admin+provider alerted", () => {
    assert.equal(r.statusCode, 200);
    assert.ok(calls.filter((c) => c.url.includes("api.resend.com")).length >= 3);
  });
  check("re-dispute clears dispute_resolution for 2nd resolution", () => {
    const patch = jsonBody(calls.find((c) => c.method === "PATCH" &&
      c.url.includes("/bookings?")));
    assert.equal(patch.dispute_resolution, null);
  });
}
async function runResolve({ booking, payout, body, stripeFail = null,
  piLatestCharge = "ch_sim" }) {
  calls = [];
  handler = async (call) => {
    if (call.url.includes("/auth/v1/user"))
      return { body: { id: "admin-id", email: "admin@dronemapcanada.ca" } };
    if (call.url.includes("/profiles?")) return { body: [{ role: "platform_admin" }] };
    if (call.url.includes(`/bookings?id=eq.${bookingId}`) && call.method === "GET")
      return { body: [booking] };
    if (call.url.includes("/payouts?booking_id="))
      return { body: payout ? [payout] : [] };
    if (call.url.includes("api.stripe.com/v1/payment_intents/"))
      return { body: { id: "pi_sim", latest_charge: piLatestCharge } };
    if (call.url.includes("api.stripe.com/v1/charges/"))
      return { body: { id: "ch_sim", amount_refunded: 8800 } };
    if (call.url.includes("/reversals") && call.method === "GET")
      return { body: { data: [] } };
    if (call.url.includes("api.stripe.com")) {
      if (stripeFail && call.url.includes(stripeFail))
        return { status: 402, body: { error: { message: "simulated failure" } } };
      return { body: { id: call.url.includes("/refunds") ? "re_sim" : "trr_sim", status: "succeeded" } };
    }
    if (call.url.includes("api.resend.com")) return { body: { id: "em_sim" } };
    if (call.method === "PATCH" && call.url.includes("/bookings?")) {
      // Emulate PostgREST filters the claim logic depends on.
      if (call.url.includes("dispute_resolution=is.null") &&
          booking.dispute_resolution) return { body: [] };
      return { body: [booking] };
    }
    if (call.method === "PATCH") return { body: [booking] };
    return { body: [] };
  };
  const out = res();
  await adminResolveDispute({ method: "POST",
    headers: { authorization: "Bearer sim" },
    body: { booking_id: bookingId, ...body } }, out);
  return out;
}
const disputedBk = { ...completedBk, status: "disputed",
  dispute_reason: "Reviewer did not show", dispute_resolution: null,
  dispute_refund_cents: 0 };
r = await runResolve({ booking: { ...disputedBk, dispute_resolution: "refund" },
  payout: null, body: { resolution: "release" } });
check("admin can resolve re-disputed booking (stale value claimed)", () => {
  assert.equal(r.statusCode, 200);
});
r = await runResolve({ booking: disputedBk,
  payout: { id: "payout-1", provider_transfer_id: "tr_p",
    admin_transfer_id: "tr_a", provider_cents: 41160, admin_cents: 14700 },
  body: { resolution: "refund" }, stripeFail: "/refunds" });
check("refund failure after reversals: 500, claim cleared for retry", () => {
  assert.equal(r.statusCode, 500);
  assert.equal(calls.filter((c) => c.method === "POST" && c.url.includes("/reversals")).length, 2);
  const clear = calls.filter((c) => c.method === "PATCH" &&
    c.url.includes("/bookings?")).map(jsonBody)
    .some((b) => b.dispute_resolution === null);
  assert.equal(clear, true);
});
r = await runResolve({ booking: disputedBk, payout: null,
  body: { resolution: "refund" },
  piLatestCharge: "ch_sim" }); // Stripe returns an ID string, not an object
check("prior-refund lookup fetches string latest_charge", () => {
  assert.equal(r.statusCode, 200);
  const refund = form(calls.find((c) => c.url.endsWith("/v1/refunds")));
  assert.equal(refund.get("amount"), "50000"); // 58800 - 8800 already refunded
});
r = await runResolve({ booking: { ...disputedBk,
    dispute_reason: "stripe_chargeback" },
  payout: null, body: { resolution: "refund" } });
check("admin refund/release blocked for Stripe chargeback bookings", () => {
  assert.equal(r.statusCode, 409);
  assert.equal(r.payload.error, "stripe_dispute_manual");
});


// ---- Hardening scenarios ----
r = await runWebhook({ id: "evt_dp5", type: "charge.dispute.closed",
  livemode: false, data: { object: { id: "dp_sim", payment_intent: "pi_sim",
    status: "lost" } } },
  chargeMock({ ...completedBk, status: "disputed" },
    { id: "payout-1", status: "paid", provider_transfer_id: "tr_p",
      admin_transfer_id: "tr_a", provider_cents: 41160, admin_cents: 14700 }));
check("dispute lost auto-reverses both transfers + zeroes payout", () => {
  assert.ok(calls.some((c) => c.method === "POST" &&
    c.url.includes("/transfers/tr_p/reversals")));
  assert.ok(calls.some((c) => c.method === "POST" &&
    c.url.includes("/transfers/tr_a/reversals")));
  const patches = calls.filter((c) => c.method === "PATCH").map(jsonBody);
  assert.ok(patches.some((p) => p.status === "refunded" &&
    p.provider_cents === 0));
});
r = await runWebhook({ id: "evt_dp6", type: "charge.dispute.closed",
  livemode: false, data: { object: { id: "dp_sim", payment_intent: "pi_sim",
    status: "charge_refunded" } } },
  chargeMock({ ...completedBk, status: "disputed" },
    { id: "payout-1", status: "paid", provider_transfer_id: "tr_p",
      provider_cents: 41160, admin_cents: 14700 }));
check("charge_refunded dispute closes refunded with reversal", () => {
  const patches = calls.filter((c) => c.method === "PATCH").map(jsonBody);
  assert.ok(patches.some((p) => p.dispute_resolution === "stripe_dispute_charge_refunded"));
  assert.ok(calls.some((c) => c.method === "POST" &&
    c.url.includes("/reversals")));
});
r = await runWebhook({ id: "evt_rf9", type: "refund.updated",
  livemode: false, data: { object: { id: "re_sim", payment_intent: "pi_sim",
    status: "failed" } } },
  chargeMock({ ...paidBooking, status: "scheduled" }, null));
check("failed refund flags booking for admin retry", () => {
  const patches = calls.filter((c) => c.method === "PATCH").map(jsonBody);
  assert.ok(patches.some((p) => p.status === "disputed" &&
    p.dispute_reason === "stripe_refund_failed"));
});
r = await runWebhook({ id: "evt_unmatched", type: "checkout.session.completed",
  livemode: false, data: { object: { id: "cs_sim", payment_status: "paid",
    payment_intent: "pi_sim", amount_total: 58800, currency: "cad",
    metadata: { booking_id: bookingId } } } },
  chargeMock(null, null));
check("paid-but-unmatched checkout auto-refunds", () => {
  assert.equal(r.statusCode, 200);
  assert.ok(calls.some((c) => c.method === "POST" &&
    c.url.endsWith("/v1/refunds")));
});
// Connect destination: its own signing secret verifies, and
// account.updated derives completion from the authoritative v2
// stripe_transfers capability, not the v1 snapshot fields.
{
  const connectMock = (capStatus) => async (call) => {
    if (call.url.endsWith("/rest/v1/payment_events"))
      return { body: [{ id: jsonBody(call).id }] };
    if (call.url.includes("api.stripe.com/v2/core/accounts/"))
      return { body: { id: "acct_sim_connect",
        configuration: { recipient: { capabilities: {
          stripe_balance: { stripe_transfers: { status: capStatus } } } } } } };
    if (call.method === "PATCH" &&
        call.url.includes("/provider_payout_accounts?"))
      return { body: [{ user_id: providerUser }] };
    return { body: [] };
  };
  const accountEvent = (id, snapshot) => ({ id, type: "account.updated",
    livemode: false, account: "acct_sim_connect",
    data: { object: { id: "acct_sim_connect", ...snapshot } } });
  r = await runWebhook(accountEvent("evt_acct_pending",
    { payouts_enabled: true, details_submitted: true }),
    connectMock("pending"),
    process.env.STRIPE_WEBHOOK_SECRET_CONNECT);
  check("connect-secret account.updated: capability pending stays incomplete", () => {
    assert.equal(r.statusCode, 200);
    const patch = calls.find((c) => c.method === "PATCH" &&
      c.url.includes("/provider_payout_accounts?"));
    assert.ok(patch.url.includes("stripe_account_id=eq.acct_sim_connect"));
    assert.equal(jsonBody(patch).stripe_onboarding_complete, false);
  });
  r = await runWebhook(accountEvent("evt_acct_active",
    { payouts_enabled: false, details_submitted: false }),
    connectMock("active"),
    process.env.STRIPE_WEBHOOK_SECRET_CONNECT);
  check("connect-secret account.updated: capability active completes onboarding", () => {
    assert.equal(r.statusCode, 200);
    const patch = calls.find((c) => c.method === "PATCH" &&
      c.url.includes("/provider_payout_accounts?"));
    assert.equal(jsonBody(patch).stripe_onboarding_complete, true);
  });
  r = await runWebhook(accountEvent("evt_acct_bad_secret",
    { payouts_enabled: true, details_submitted: true }),
    connectMock("active"), "not-the-connect-secret");
  check("account.updated signed with unknown secret rejected 400", () => {
    assert.equal(r.statusCode, 400);
    assert.equal(calls.some((c) => c.method === "PATCH"), false);
  });
}
check("checkout metadata caps + slot conflict + migration objects", () => {
  const co = fs.readFileSync(new URL("../api/create-checkout.js",
    import.meta.url), "utf8");
  const mig = fs.readFileSync(new URL(
    "../supabase/migrations/2026-12-21-stripe-hardening.sql",
    import.meta.url), "utf8");
  const wh = fs.readFileSync(new URL("../api/stripe-webhook.js",
    import.meta.url), "utf8");
  assert.match(co, /service_title: String\(service\.title/);
  assert.match(co, /slot_taken/);
  assert.match(mig, /email_outbox/);
  assert.match(mig, /bookings_no_overlap/);
  assert.match(wh, /refund\.updated/);
  assert.match(wh, /early_fraud_warning/);
  assert.match(wh, /payout\.failed/);
  assert.match(wh, /STRIPE_WEBHOOK_SECRET_CONNECT/);
  assert.match(wh, /event\.account \|\| obj\.id/);
});

console.log(`\n${passed} stripe-audit checks passed, ${gaps} known gaps documented`);
