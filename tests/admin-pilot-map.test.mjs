import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
let n = 0; const check = (name, fn) => { fn(); n++; console.log("ok -", name); };
check("pilots is a valid admin tab, not map fallback", () =>
  assert.match(html, /"providers","pilots","messages"/));
check("admin Hire a Pilot renders pilot map shell", () => {
  assert.match(html, /id="adminPilotCount"/);
  assert.match(html, /aria-label="Map of drone pilots across Canada"/);
});
check("admin map uses pilot lookup, single-city areas, pilot popup", () => {
  assert.match(html, /lookup:id=>pilots\.find/);
  assert.match(html, /areas:p=>pilotAreas\(p\),popupHTML:pilotPopupHTML/);
});
check("admin list preserved below map", () =>
  assert.match(html, /id="pilotAdminBody"/));
check("build marker cj", () =>
  assert.equal((html.match(/Build 2026-12-20cr/g) || []).length, 2));
console.log(n + " admin pilot map checks passed");
