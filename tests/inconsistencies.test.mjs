import assert from "node:assert/strict";
import fs from "node:fs";

process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "dummy";
const { fetchConnectStatus } = await import("../api/_connect.js");

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log("ok -", name); };
const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
const onboarding = fs.readFileSync(
  new URL("../api/_onboarding.js", import.meta.url), "utf8");

await check("hero counts published reviewers/provinces, not all verified", () => {
  assert.match(html, /Build 2026-12-21g/);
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

console.log(`\n${passed} inconsistency checks passed`);
