// Social media presence: Facebook Page only, no invented accounts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const html = read("index.html");
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`); };
const FB = "https://www.facebook.com/DroneMapCanada";

check("Organization JSON-LD sameAs lists the Facebook Page", () => {
  const ld = html.slice(html.indexOf('application/ld+json'), html.indexOf("</script>", html.indexOf('application/ld+json')));
  const graph = JSON.parse(ld.slice(ld.indexOf(">") + 1))["@graph"];
  const org = graph.find((n) => n["@type"] === "Organization");
  assert.deepEqual(org.sameAs, [FB]);
});
check("footer Follow us on Facebook link, safe new tab", () => {
  assert.match(html, new RegExp(`class="social-link" href="${FB}" target="_blank" rel="noopener noreferrer" aria-label="Drone Map Canada on Facebook"`));
  assert.match(html, /<span>Follow us on Facebook<\/span>/);
});
check("French translations for label and aria-label", () => {
  assert.match(html, /"Follow us on Facebook":"Suivez-nous sur Facebook"/);
  assert.match(html, /"Drone Map Canada on Facebook":"Drone Map Canada sur Facebook"/);
});
check("legal page footers link the Page too", () => {
  for (const f of ["privacy.html", "terms.html"]) {
    assert.match(read(f), new RegExp(`href="${FB}" target="_blank" rel="noopener noreferrer" aria-label="Drone Map Canada on Facebook">Facebook</a>`), f);
  }
});
check("no invented social accounts", () => {
  for (const bad of ["instagram.com", "twitter.com", "//x.com/", "linkedin.com", "youtube.com", "tiktok.com"]) {
    assert.equal(html.includes(bad), false, bad);
  }
});
check("language switch in header only, never footer", () => {
  for (const f of ["index.html", "privacy.html", "terms.html"]) {
    const s = read(f);
    assert.equal((s.match(/id="langToggle"/g) || []).length, 1, f);
    const foot = s.slice(s.indexOf("<footer>"), s.indexOf("</footer>"));
    assert.equal(foot.includes("langToggle"), false, f);
  }
});
check("build marker cu in both map attributions", () => {
  assert.equal((html.match(/Build 2026-12-20cu/g) || []).length, 2);
});
console.log(`social-links: ${passed} checks passed`);
