import assert from "node:assert/strict";
import fs from "node:fs";

process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "dummy";
const { fetchConnectStatus } = await import("../api/_connect.js");
const { missingFor, certificateComplete } = await import("../api/_onboarding.js");
const claim = fs.readFileSync(new URL("../api/claim-provider.js", import.meta.url), "utf8");

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log("ok -", name); };
const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
const onboarding = fs.readFileSync(
  new URL("../api/_onboarding.js", import.meta.url), "utf8");

await check("hero counts published reviewers/provinces, not all verified", () => {
  assert.match(html, /Build 2026-12-21n/);
  assert.match(html,
    /publishedGroups=providerGroups\(applyFilters\(new URLSearchParams\(\)\)\)/);
  assert.match(html, /\$\{publishedReviewerCount\}<\/b><span>Verified reviewers/);
  assert.match(html, /\$\{publishedProvinceCount\}<\/b><span>Provinces with reviewers/);
  assert.doesNotMatch(html,
    /PROVIDERS\.filter\(isPublicProvider\)\.length\}.*Verified reviewers/);
  // Published = verified/non-suspended provider with an available
  // service, via applyFilters/providerGroups (12 listed, not 16 verified).
  assert.match(html, /s\.available&&isPublicProvider\(p\)/);
});

await check("checklist and Admin onboarding refresh Stripe capability", () => {
  assert.match(onboarding, /import \{ refreshOnboardingStatus \}/);
  assert.match(onboarding, /Refresh Stripe capability before deriving missing steps/);
  assert.match(onboarding, /Checklist must agree with payout panel\/Admin/);
  assert.match(onboarding,
    /acct = acctRow\?\.stripe_account_id[\s\S]*refreshOnboardingStatus\(acctRow\)/);
  assert.match(onboarding, /scottUserIds/);
});

const stripeReply = (body) => {
  globalThis.fetch = async () => ({
    ok: true, status: 200, json: async () => body,
    text: async () => JSON.stringify(body),
  });
};

await check("missing Stripe capability is unknown, not incomplete", async () => {
  stripeReply({ configuration: { recipient: { capabilities: {} } } });
  assert.equal(await fetchConnectStatus("acct_test"), null);
});

await check("active capability completes, pending does not", async () => {
  const body = (status) => ({ configuration: { recipient: { capabilities: {
    stripe_balance: { stripe_transfers: { status } } } } } });
  stripeReply(body("active"));
  assert.deepEqual(
    (({ complete, capabilityStatus }) => ({ complete, capabilityStatus }))(
      await fetchConnectStatus("acct_test")),
    { complete: true, capabilityStatus: "active" });
  stripeReply(body("pending"));
  assert.equal((await fetchConnectStatus("acct_test")).complete, false);
});


await check("no duplicate Stripe linked line in payout panel", () => {
  const panel = html.slice(html.indexOf("async function loadPayoutStatus"),
    html.indexOf("function wirePayoutSetup"));
  assert.equal((panel.match(/Stripe linked successfully/g) || []).length, 2);
  // status line + return toast only; no badge repeating the status
  assert.doesNotMatch(panel, /badge good">\u2713 Stripe linked/);
});

await check("Overview counts verified providers Stripe not linked", () => {
  assert.match(html, /Verified providers Stripe not linked/);
  assert.match(html, /verified_providers_stripe_not_linked/);
  assert.match(claim, /verified_providers_stripe_not_linked: providerRows\.filter/);
  assert.doesNotMatch(html, /provinces_assigned\|\|0\)\-\(stripeSummary\.provinces_linked/);
});

await check("map pin count only renderable pins, small towns known", () => {
  assert.match(html, /providerAreas\(p\)\s*\.filter\(a=>validCanadaCoords\(a\.lat,a\.lng\)\)/);
  for (const k of ["baysville|ON","hanmer|ON","honey harbour|ON","ivy lea|ON",
    "machar|ON","palgrave|ON","rockport|ON","scotland|ON","clarington|ON",
    "antigonish|NS","bedford|NS","wolfville|NS","lunenburg|NS","pictou|NS"])
    assert.ok(html.includes(`"${k}"`), k);
});

await check("verified provider certificate step complete (Raghav)", () => {
  assert.equal(certificateComplete({ verified: true }), true);
  assert.equal(certificateComplete({ verified: false,
    pilot_certificate_number: "PC-1", pilot_certificate_path: "x.pdf" }), true);
  assert.equal(certificateComplete({ verified: false,
    pilot_certificate_number: "PC-1" }), false);
  const base = { has_profile: true, claimed: true, verified: true,
    suspended: false, services_total: 4, services_active: 4,
    availability_set: true, stripe_complete: true, charge_taxes: false };
  assert.deepEqual(missingFor(base), []);
  assert.ok(missingFor({ ...base, verified: false }).includes("certificate"));
  assert.match(onboarding, /done: certificateComplete\(provider\)/);
});


await check("L'Ardoise NS pin renders, province count renderable-only", () => {
  // Rodrick's L'Ardoise, NS service area had no known coords, so NS
  // counted in hero/admin provinces with no pin rendered.
  for (const k of ["l ardoise|NS", "lardoise|NS"])
    assert.ok(html.includes(`"${k}":[45.6134,-60.7614]`), k);
  assert.ok(claim.includes('"l ardoise|NS": [45.6134, -60.7614]'));
  assert.ok(claim.includes('"lardoise|NS": [45.6134, -60.7614]'));
  // normCityName("L'Ardoise") must hit the known-city key.
  const norm = (v) => String(v || "").normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/\b(st|saint|ste)\b/g, "saint")
    .replace(/[^a-z0-9]+/g, " ").trim();
  assert.equal(norm("L'Ardoise") + "|NS", "l ardoise|NS");
  assert.equal(norm("LArdoise") + "|NS", "lardoise|NS");
  // Hero province count uses renderable pins only, same rule as
  // adminMapPins, so hero/admin province counts cannot disagree.
  assert.match(html,
    /publishedProvinceCount=new Set\(publishedGroups\.flatMap\(g=>[\s\S]*?\.filter\(a=>validCanadaCoords\(a\.lat,a\.lng\)\)[\s\S]*?\.map\(a=>a\.province\)/);
});

console.log(`\n${passed} inconsistency checks passed`);
