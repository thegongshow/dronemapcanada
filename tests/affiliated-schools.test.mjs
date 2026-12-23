import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const bookings = readFileSync(new URL("../api/_bookings.js", import.meta.url), "utf8");
const schools = readFileSync(new URL("../api/_schools.js", import.meta.url), "utf8");
const complete = readFileSync(new URL("../api/complete-booking.js", import.meta.url), "utf8");
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };
ok(html.includes("Flight schools you're affiliated with"), "prominent heading");
ok(html.includes('affiliatedSchoolsPanelHTML("overviewSchoolsPanel")'), "overview panel");
ok(html.includes('affiliatedSchoolsPanelHTML("pfSchoolsPanel")'), "profile panel");
ok(html.includes('affiliatedSchoolsPanelHTML("accountSchoolsPanel")'), "account panel");
ok(html.includes("No flight school is assigned to you yet."), "empty state");
ok(html.includes("data-refresh-my-schools"), "refresh reflects admin toggles");
ok(html.includes("Écoles de pilotage auxquelles vous êtes affilié"), "FR heading");
ok(html.includes("Actualiser les affiliations"), "FR refresh");
ok(html.includes('.filter(x=>x.active!==false)'), "completion active only");
ok(schools.includes("active: s.active !== false"), "my_schools active flag");
ok(!schools.includes("manager_email: s.manager_email"), "no manager leak in my_schools map");
ok(bookings.includes("provinceCodes.includes(b.province)"), "desk scoped school name");
ok(bookings.includes("assignedReviewer ||"), "assigned reviewer school name");
ok(html.includes('recordsPanel(bookings,{id:"provinceRecords",showProvider:true,privateSchool:true})'), "desk records school");
ok(html.includes('recordsPanel(DB.bookings,{id:"platformRecords",showProvider:true,privateContact:true,privateSchool:true})'), "admin records school");
ok(html.includes("Flight school submitted under"), "admin/desk label");
ok((html.match(/Build 2026-12-23f/g) || []).length === 2, "build marker");

// Simple school determination (Build 2026-12-23f)
ok(html.includes("defaultCompletionSchool"), "default school helper");
ok(html.includes("assignedSchoolOptionsHTML(assignedSchools,b.province)"), "options use booking province");
ok(html.includes("Your only active affiliated flight school is selected automatically."), "one-school auto copy");
ok(html.includes("Confirm it is the affiliated school for your own province"), "province preselect + change copy");
ok(html.includes("Votre seule école de pilotage affiliée active"), "FR one-school copy");
ok(html.includes("est présélectionnée"), "FR preselect copy");
ok(html.includes("No active flight school is assigned to this reviewer yet"), "no-active support copy");
ok(html.includes("an active affiliated flight school — please contact Drone Map Canada support"), "no-active blocks submit");
ok(schools.includes("assigned.length === 1"), "server one-school auto");
ok(schools.includes("String(booking.province"), "server province match");
ok(schools.includes('error: "school_required"'), "server no-active blocks");
ok(complete.includes("if (schoolError) return bad"), "completion blocks on school error");
{ // exercise the client helper logic directly
  const m = html.match(/const defaultCompletionSchool=([\s\S]*?);\nconst assignedSchoolOptionsHTML/);
  ok(!!m, "helper extractable");
  const fn = eval(m[1]);
  const bc = { id: "bc", province: "BC" }, on = { id: "on", province: "ON" };
  ok(fn([bc], "ON") === bc, "one school auto regardless of province");
  ok(fn([bc, on], "BC") === bc, "BC booking preselects BC school");
  ok(fn([bc, on], "ON") === on, "ON booking preselects ON school");
  ok(fn([bc, on], "QC") === null, "no province match leaves choice");
  ok(fn([], "BC") === null, "none active leaves blocked state");
  const bcAlt = { id: "bc2", province: "BC" };
  const bcDef = { id: "bcdef", province: "BC", is_province_default: true };
  ok(fn([bcAlt, bcDef], "BC") === bcDef, "province default wins over other same-province");
  ok(fn([bcAlt, bcDef], "ON") === null, "other province default not preselected");
}

ok(html.includes("Default flight school for this province"), "admin default checkbox");
ok(html.includes("Province default"), "admin default badge");
ok(html.includes("École de pilotage par défaut pour cette province"), "FR default checkbox");
ok(schools.includes("is_province_default"), "server default flag");
ok(schools.includes("At most one default per province"), "one default per province");

ok(html.includes("This flight review will be submitted under"), "completion banner");
ok(html.includes('id="cfSchoolName"'), "completion selected school name");
ok(html.includes("cfSchoolSel.addEventListener"), "banner updates on change");
ok(html.includes("Flight review submitted under"), "booking card submitted-under");
ok(html.includes("Cette revue de vol sera soumise sous"), "FR completion banner");
ok(html.includes("Revue de vol soumise sous"), "FR booking card");
console.log(`affiliated-schools: ${n} checks passed`);

// Own-province submission guidance (Build 2026-12-23f)
ok(html.includes("Submit under your own province's school"), "own-province heading");
ok(html.includes("Do not submit under a school in another province"), "own-province rule");
ok(html.includes("Ontario providers submit under Stren Aviation Services (Ontario)"), "Ontario example");
ok(html.includes("British Columbia providers submit under Precision RPAS Thermal Ltd. (British Columbia)"), "BC example");
ok((html.match(/ownProvinceSchoolNoticeHTML\(/g) || []).length >= 3, "notice in panel + completion");
ok(html.includes("Soumettez sous l’école de votre propre province"), "FR own-province heading");
ok(html.includes("les fournisseurs de l’Ontario soumettent sous Stren Aviation Services"), "FR Ontario example");
ok(!html.includes("A review in one province may be submitted under a school in another province"), "no contradictory admin copy");
console.log(`affiliated-schools: ${n} checks passed`);
