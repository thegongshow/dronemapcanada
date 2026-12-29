import { readFileSync, existsSync } from "node:fs";
let n = 0;
const ok = (c, m) => { if (!c) throw new Error("FAIL: " + m); n++; };
const pages = [
  "flight-reviewers", "book-a-flight-review", "advanced-flight-review",
  "level-1-complex-flight-review", "find-a-flight-reviewer", "roc-a-exam",
  "hire-a-drone-pilot",
];
const vercel = JSON.parse(readFileSync("vercel.json", "utf8"));
const sitemap = readFileSync("sitemap.xml", "utf8");
const seoApi = readFileSync("api/_seo.js", "utf8");
const index = readFileSync("index.html", "utf8");
const robots = readFileSync("robots.txt", "utf8");

for (const slug of pages) {
  const file = slug + ".html";
  ok(existsSync(file), file + " exists");
  const h = readFileSync(file, "utf8");
  const url = "https://www.dronemapcanada.ca/" + slug;
  ok(h.includes(`<link rel="canonical" href="${url}">`), slug + " canonical");
  ok(h.includes(`hreflang="fr-CA" href="${url}?lang=fr"`), slug + " fr hreflang");
  ok(h.includes('hreflang="en-CA"') && h.includes('hreflang="x-default"'), slug + " en/x-default hreflang");
  ok(/<title>[^<]{20,}<\/title>/.test(h), slug + " title");
  ok(/<meta name="description" content="[^"]{80,}">/.test(h), slug + " meta description");
  ok(/<meta name="keywords" content="[^"]{40,}">/.test(h), slug + " meta keywords");
  ok(h.includes("<h1>") && h.includes('id="seo-fr"'), slug + " EN+FR crawlable content");
  ok(h.includes("not affiliated with, endorsed by, or approved by Transport Canada"), slug + " disclaimer EN");
  ok(h.includes("ni affiliée à Transports Canada"), slug + " disclaimer FR");
  ok(h.includes('href="/flight-reviewers/bc"') || slug === "hire-a-drone-pilot", slug + " province internal links");
  ok(h.includes('href="/hire-a-pilot"'), slug + " hire-a-pilot internal link");
  const ld = h.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  ok(!!ld, slug + " JSON-LD present");
  const parsed = JSON.parse(ld[1]);
  ok(parsed["@graph"].some((x) => x["@type"] === "FAQPage"), slug + " FAQPage schema");
  ok(parsed["@graph"].some((x) => x["@type"] === "Service"), slug + " Service schema");
  ok(vercel.rewrites.some((r) => r.source === "/" + slug && r.destination === "/" + file), slug + " rewrite");
  ok(sitemap.includes(`<loc>${url}</loc>`), slug + " in static sitemap");
  ok(seoApi.includes(`urlEntry("/${slug}"`), slug + " in dynamic sitemap");
}
// Exact /flight-reviewers rewrite must precede /flight-reviewers/:province
const srcs = vercel.rewrites.map((r) => r.source);
ok(srcs.indexOf("/flight-reviewers") < srcs.indexOf("/flight-reviewers/:province"), "exact flight-reviewers rewrite first");
// Vercel backup host must not compete in search
const hostHdr = vercel.headers.find((h) => (h.has || []).some((x) => x.type === "host" && x.value === "dronemapcanada.vercel.app"));
ok(!!hostHdr, "vercel.app host header rule");
ok(hostHdr.headers.some((x) => x.key === "X-Robots-Tag" && /noindex/.test(x.value)), "vercel.app X-Robots-Tag noindex");
// Homepage / hire-a-pilot crawlable static section + route toggle
ok(index.includes('id="seoStatic"') && index.includes('id="seoStaticFr"'), "static SEO section EN+FR");
ok(index.includes('href="/book-a-flight-review"') && index.includes('href="/hire-a-drone-pilot"'), "static section internal links");
ok(index.includes('parts[0]==="hire-a-pilot"') && index.includes("ss.hidden=!show"), "static section route toggle");
ok((index.match(/Build 2026-12-29a/g) || []).length === 2, "build marker 2026-12-29a");
// Private routes stay out of search
for (const p of ["/admin", "/platform", "/provider", "/account", "/bookings", "/messages", "/onboarding", "/login"])
  ok(robots.includes("Disallow: " + p), "robots disallows " + p);
ok(robots.includes("Sitemap: https://www.dronemapcanada.ca/sitemap-dynamic.xml"), "robots dynamic sitemap");
console.log(`seo-landing: ${n} checks passed`);
