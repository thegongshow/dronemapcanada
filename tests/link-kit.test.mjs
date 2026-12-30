// Profile link kit (Build 2026-12-30a): public static bilingual
// /link-kit page with copy-paste badges/links for reviewers and
// Hire a Pilot pilots. No new Vercel function, no private data,
// no customer-booking clutter.
import { readFileSync, existsSync, readdirSync } from "node:fs";
let n = 0;
const ok = (c, m) => { if (!c) throw new Error("FAIL: " + m); n++; };

ok(existsSync("link-kit.html"), "link-kit.html exists");
const h = readFileSync("link-kit.html", "utf8");
const index = readFileSync("index.html", "utf8");
const vercel = JSON.parse(readFileSync("vercel.json", "utf8"));
const sitemap = readFileSync("sitemap.xml", "utf8");
const seoApi = readFileSync("api/_seo.js", "utf8");
const robots = readFileSync("robots.txt", "utf8");
const url = "https://www.dronemapcanada.ca/link-kit";

// SEO head: canonical, hreflang, title, description, JSON-LD
ok(h.includes(`<link rel="canonical" href="${url}">`), "canonical");
ok(h.includes(`hreflang="en-CA" href="${url}"`), "en hreflang");
ok(h.includes(`hreflang="fr-CA" href="${url}?lang=fr"`), "fr hreflang");
ok(h.includes('hreflang="x-default"'), "x-default hreflang");
ok(/<title>[^<]{20,}<\/title>/.test(h), "title");
ok(/<meta name="description" content="[^"]{80,}">/.test(h), "meta description");
ok(/<meta name="keywords" content="[^"]{40,}">/.test(h), "meta keywords");
ok(h.includes('content="index,follow'), "indexable robots meta");
const ld = h.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
ok(!!ld, "JSON-LD present");
const graph = JSON.parse(ld[1])["@graph"];
for (const t of ["WebPage", "BreadcrumbList", "FAQPage"])
  ok(graph.some((x) => x["@type"] === t), t + " schema");

// Bilingual crawlable content + toggle
ok(h.includes('id="seo-en"') && h.includes('id="seo-fr"'), "EN+FR blocks");
ok(h.includes("<h1>Profile link kit</h1>"), "EN h1");
ok(h.includes("<h1>Trousse de liens de profil</h1>"), "FR h1");
ok(h.includes('id="langLink"') && h.includes('?lang=fr'), "EN/FR toggle");
ok(h.includes("not affiliated with, endorsed by, or approved by Transport Canada"),
   "disclaimer EN");
ok(h.includes("ni affiliée à Transports Canada"), "disclaimer FR");
ok(h.includes("private marketplace"), "private marketplace wording");
ok(h.includes("traditional and unceded territories"), "land acknowledgement EN");
ok(h.includes("territoires traditionnels et non cédés"), "land acknowledgement FR");
ok(h.includes("Build 2026-12-30a"), "build marker on page");

// Copy-paste snippets: reviewer + pilot, badge/text/plain, EN + FR,
// placeholder slug instructions, national links
for (const id of ["en-reviewer-badge", "en-reviewer-text", "en-reviewer-plain",
                  "en-pilot-badge", "en-pilot-text", "en-pilot-plain", "en-national",
                  "fr-reviewer-badge", "fr-reviewer-text", "fr-reviewer-plain",
                  "fr-pilot-badge", "fr-pilot-text", "fr-pilot-plain", "fr-national"]) {
  ok(h.includes(`id="${id}"`), "snippet " + id);
  ok(h.includes(`data-copy="${id}"`), "copy button " + id);
}
ok(h.includes("https://www.dronemapcanada.ca/providers/YOUR-SLUG"),
   "reviewer profile URL pattern");
ok(h.includes("https://www.dronemapcanada.ca/hire-a-pilot/YOUR-SLUG"),
   "pilot profile URL pattern");
ok(h.includes("https://www.dronemapcanada.ca/providers/VOTRE-SLUG?lang=fr"),
   "FR reviewer profile URL pattern");
ok(h.includes("https://www.dronemapcanada.ca/hire-a-pilot/VOTRE-SLUG?lang=fr"),
   "FR pilot profile URL pattern");
ok(h.includes("https://www.dronemapcanada.ca/flight-reviewers"),
   "national reviewer directory link");
ok(h.includes("https://www.dronemapcanada.ca/hire-a-pilot"),
   "national pilot directory link");
ok(h.includes("https://www.dronemapcanada.ca/logo.png"), "badge logo image");
ok(h.includes('id="slugInput"'), "slug personalization input");
ok(h.includes("Only use your own published profile"), "own-profile guidance");
ok(h.includes("must not suggest Transport Canada affiliation"),
   "no implied TC endorsement guidance");

// No customer-booking clutter, no private data, no provider emails
ok(!h.includes("Create customer account"), "no customer account CTA");
ok(!h.includes("register?join=customer"), "no customer signup link");
ok(!/mailto:/.test(h), "no email links on page");
ok(!/@(gmail|precisionrpas|westcoastrpas|strenaviation)/i.test(h),
   "no personal/company emails");

// Routing, sitemaps, robots — static page, no new Vercel function
ok(vercel.rewrites.some((r) => r.source === "/link-kit" &&
   r.destination === "/link-kit.html"), "vercel rewrite to static file");
const apiFns = readdirSync("api").filter((f) => !f.startsWith("_"));
ok(apiFns.length === 12, "still 12 Vercel functions, got " + apiFns.length);
ok(sitemap.includes(`<loc>${url}</loc>`), "static sitemap entry");
ok(sitemap.includes(`hreflang="fr-CA" href="${url}?lang=fr"`),
   "static sitemap fr alternate");
ok(seoApi.includes('urlEntry("/link-kit"'), "dynamic sitemap entry");
ok(robots.includes("Allow: /link-kit"), "robots allows link-kit");
ok(!robots.includes("Disallow: /link-kit"), "robots does not disallow link-kit");

// Discoverability from the app: footer + partnerships, bilingual label
ok(index.includes('<a href="/link-kit">Profile link kit</a>'),
   "footer/partnerships link in index");
ok((index.match(/href="\/link-kit"/g) || []).length >= 2,
   "footer and partnerships both link");
ok(index.includes('"Profile link kit":"Trousse de liens de profil"'),
   "FR label for link-kit link");
ok((index.match(/Build 2026-12-30a/g) || []).length === 2,
   "index build marker 2026-12-29a");

console.log(`link-kit: ${n} checks passed`);
