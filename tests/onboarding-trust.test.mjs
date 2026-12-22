import assert from "node:assert/strict";
import fs from "node:fs";
import { reminderRecipients } from "../api/_onboarding.js";
import { onboardingReminderEmail } from "../api/_email.js";

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log("ok -", name); };
const row = (email, owner, missing, extra = {}) => ({
  email, name: email.split("@")[0], owner, missing, ...extra });

check("reminders only user-action, deduped, grouped, Scott excluded", () => {
  const out = reminderRecipients([
    row("a@example.ca", "user_action", ["verify", "stripe", "certificate"]),
    row("A@example.ca", "user_action", ["stripe"]),
    row("b@example.ca", "invite_not_joined", ["profile"]),
    row("c@example.ca", "awaiting_admin", ["verify"]),
    row("d@example.ca", "user_action", ["suspended", "stripe"],
      { suspended: true }),
    row("sstren@gmail.com", "user_action", ["stripe"],
      { name: "Scott Stren" }),
    row("e@example.ca", "user_action", ["availability", "services"]),
  ]);
  assert.deepEqual(out.map((r) => r.email),
    ["a@example.ca", "e@example.ca"]);
  assert.equal(out[0].primary_missing, "certificate");
  assert.deepEqual(out[0].missing, ["certificate", "stripe"]);
  assert.equal(out[0].next_path, "/provider?tab=profile&focus=cert");
  assert.equal(out[1].primary_missing, "services");
});

check("reminder email explains trust, resume, support, unsubscribe", () => {
  const mail = onboardingReminderEmail({ name: "Alex",
    missing: ["certificate", "stripe"],
    path: "/provider?tab=profile&focus=cert" });
  assert.equal(mail.listUnsubscribe, true);
  for (const text of [mail.html, mail.text]) {
    assert.match(text, /never sees or stores your full bank details/);
    assert.match(text, /never public/);
    assert.match(text, /hello@dronemapcanada\.ca/);
    assert.match(text, /un jour ouvrable/);
    assert.match(text, /coordonnées bancaires complètes/);
  }
  assert.match(mail.html, /progress is saved/);
  assert.match(mail.html, /progression est enregistrée/);
});

check("UI has trust copy, progress, mobile cert, bulk reminder, FR", () => {
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /Build 2026-12-21u/);
  assert.match(html, /Drone Map Canada never sees or stores your full bank details/);
  assert.match(html, /Certificate PDF from Files or scan/);
  assert.match(html, /aria-label="Onboarding progress"/);
  assert.match(html, /data-onboard-remind-all/);
  assert.match(html, /onboarding_reminders_bulk/);
  assert.match(html, /Envoyer des rappels ciblés/);
  assert.match(html, /coordonnées bancaires complètes/);
});

check("bulk endpoint is scoped, idempotent, audited", () => {
  const api = fs.readFileSync(new URL("../api/send-email.js", import.meta.url), "utf8");
  assert.match(api, /onboardingScope\(user\)/);
  assert.match(api, /reminderRecipients\(incomplete\)/);
  assert.match(api, /onboarding-reminder:\$\{day\}:/);
  assert.match(api, /onboarding_reminder_email/);
  assert.match(api, /groups\[row\.primary_missing\]/);
});

console.log(`\n${passed} onboarding-trust checks passed`);
