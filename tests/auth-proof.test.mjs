// Auth-proof fixes (Build 2026-12-21j): pilot invite role end to
// end, invite residue removal, FR signed-in register, FR titles /
// OR / placeholder / errors / dates, dirty invite form, Google
// One Tap invite warning.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inviteEmail } from "../api/_email.js";
const root = new URL("..", import.meta.url).pathname;
const read = (f) => readFileSync(root + f, "utf8");
const html = read("index.html");
let n = 0;
const check = (name, fn) => { fn(); n++; console.log("ok -", name); };

check("pilot invite email/list/landing/onboarding agree", () => {
  const m = inviteEmail({ name: "Sam", role: "pilot",
    url: "https://www.dronemapcanada.ca/register?invite_token=t" });
  assert.match(m.subject, /pilot invite/);
  assert.match(m.html, /free Hire a Pilot profile/);
  assert.match(m.html, /rôle : <strong>pilote<\/strong>/);
  assert.match(html, /<option value="candidate">Customer<\/option>\s*<option value="pilot">Pilot offering services<\/option>/);
  assert.doesNotMatch(html, /Pilot \/ candidate/);
  assert.match(html, /pilot:"Pilot offering services"/);
  assert.match(html, /inviteRole==="pilot"\?"pilot offering services":"customer"/);
  assert.match(html, /const pilotIntent=!reviewerIntent&&\(joinRole==="pilot"\|\|inviteRole==="pilot"\)/);
  assert.match(read("api/accept-invite.js"), /role === "pilot" \? "hire-a-pilot\/profile"/);
  assert.match(read("api/claim-invite.js"), /\["provider", "pilot", "candidate"\]/);
  assert.match(read("api/_invites.js"), /row\.role === "pilot"/);
  assert.match(read("supabase/migrations/2026-12-21-pilot-invites.sql"),
    /'candidate','pilot','provider'/);
  // Non-provider success points at Invites & referrals, not Onboarding.
  assert.match(html, /role==="provider"\?"Onboarding":"Invites & referrals"/);
});
check("invite residue removable, accepted-live-account protected", () => {
  const acct = read("api/_account.js"), refs = read("api/_referrals.js");
  assert.match(acct, /claimed\/accepted, and historical audit-only residue/);
  assert.doesNotMatch(acct, /claimed_at=is\.null&select=id,role,province/);
  assert.match(refs, /removable: !accountByEmail\.has\(g\.email\)/);
  assert.match(refs, /r\.status === "accepted" && r\.account_exists/);
  assert.match(html, /isPlatformAdminUser\(\)&&r\.removable/);
});
check("FR signed-in register keeps join context", () => {
  assert.match(html, /parts\[0\]==="register"&&currentUser\(\)/);
  assert.match(html, /join==="reviewer"\)\{navigateTo\("\/onboarding"\)/);
  assert.match(html, /join==="pilot"\)\{navigateTo\("\/hire-a-pilot\/profile"\)/);
  assert.doesNotMatch(html,
    /parts\[0\]==="login"\|\|parts\[0\]==="register"\)&&currentUser/);
});
check("FR titles exact, OR/placeholder/errors/dates localized", () => {
  assert.doesNotMatch(html, /Object\.keys\(FR\)\.sort\(\(a,b\)=>b\.length-a\.length\)\.forEach\(k=>\{t=t\.split\(k\)/);
  assert.match(html, /"OR":"OU"/);
  assert.match(html, /"you@example\.com":"vous@exemple\.com"/);
  assert.match(html, /translateString\(String\(msg\)\)/);
  assert.match(html, /new Date\(h\.at\)\.toLocaleDateString\(LANG==="fr"\?"fr-CA":"en-CA"\)/);
  assert.doesNotMatch(html, /String\(h\.at\)\.slice\(0,10\)/);
});
check("dirty invite form clears, Google invite warning, no One Tap", () => {
  assert.match(html, /markSaved\("invite"\)/);
  assert.match(html, /Using Google\? Continue only with the invited email/);
  assert.match(html, /auto_select:false,use_fedcm_for_prompt:false/);
  assert.doesNotMatch(html, /accounts\.id\.prompt\(/);
});
console.log(`auth-proof: ${n} checks passed`);
