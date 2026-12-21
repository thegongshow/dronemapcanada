// Tidy Hire a Pilot directory card layout.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`); };

const card = html.slice(html.indexOf("const pilotServiceRowsHTML"),
  html.indexOf("function pilotPopupHTML"));

check("fixed thumbnail column, placeholder keeps alignment", () => {
  assert.match(html, /\.pilot-card-service\{display:grid;grid-template-columns:56px minmax\(0,1fr\)/);
  assert.match(html, /\.pilot-card-service \.pilot-service-thumb\{width:56px;height:44px/);
  assert.match(card, /pilot-service-thumb-empty/);
});
check("title two-line ellipsis, price on its own line", () => {
  assert.match(html, /\.pilot-card-service-title\{[^}]*-webkit-line-clamp:2[^}]*overflow:hidden/);
  assert.match(card, /pilot-card-service-title" title=/);
  assert.match(card, /pilot-card-service-price/);
});
check("no duplicate summary / Request quote row", () => {
  assert.equal(card.includes("provider-list-summary"), false);
  assert.equal(card.includes("cheapest"), false);
  assert.equal((card.match(/pilotPriceLabel\(s\)/g) || []).length, 1);
});
check("compact head, buttons pinned aligned at card foot", () => {
  assert.match(html, /\.pilot-list-card \.provider-list-head\{min-height:0/);
  assert.match(html, /\.pilot-list-card \.card-foot\{margin-top:auto/);
  assert.match(card, /pilot-card-actions/);
  assert.match(html, /Build 2026-12-20cu/);
});
check("compact pilot map popup, no horizontal scrollbar", () => {
  const popup = html.slice(html.indexOf("function pilotPopupHTML"), html.indexOf("function viewHirePilot"));
  assert.match(popup, /provider-card pilot-popup-card/);
  assert.match(html, /\.provider-card\.pilot-popup-card\{width:min\(288px,calc\(100vw - 44px\)\);max-width:288px;max-height:none;overflow:hidden/);
  assert.match(html, /\.pilot-popup-card \.provider-card-actions\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(html, /\.pilot-popup-card \.provider-card-actions a\{min-width:0;[^}]*white-space:normal/);
});


check("directory actions shrink and wrap inside card", () => {
  assert.match(html, /\.pilot-card-actions\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(html, /\.pilot-card-actions a\{[^}]*min-width:0;max-width:100%[^}]*white-space:normal;overflow-wrap:anywhere/);
});
check("map popup shows compact service rows", () => {
  const popup = html.slice(html.indexOf("function pilotPopupHTML"), html.indexOf("function viewHirePilot"));
  assert.match(popup, /pilotServiceRowsHTML\(services,3\)/);
  assert.match(html, /\.pilot-popup-card \.pilot-card-service\{grid-template-columns:44px minmax\(0,1fr\)/);
  assert.match(card, /pilot-service-thumb/);
  assert.match(card, /pilotPriceLabel\(s\)/);
});
check("archive/delete own views everywhere", () => {
  assert.match(html, /data-msg-view/);
  assert.match(html, /box=archived/);
  assert.match(html, /data-inq-view/);
  assert.match(html, /Delete this conversation\?/);
  assert.match(html, /"Archive":"Archiver"/);
});
check("message avatars sender recipient fallback", () => {
  assert.match(html, /msg-line/);
  assert.match(html, /sender_avatar_url/);
  assert.match(html, /profile photo/);
  assert.match(html, /photo de profil/);
});
console.log(`${passed} pilot-card checks passed`);
