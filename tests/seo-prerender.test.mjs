// Phase 2 SEO prerendering (Build 2026-12-28c): provider, service,
// province, city and Hire a Pilot pages serve crawlable EN/FR HTML
// from public catalogue data only.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { providerPage, servicePage, placePage, pilotPage,
         providerSlug, serviceSlugOf, providerIndexable, pilotIndexable, BUILD } from "../api/_seo.js";

let n = 0;
const ok = (cond, label) => { assert.ok(cond, label); n++; };

const providers = [
  { id: "p1", display_name: "Robin Bloch", city: "Kelowna", province: "BC",
    bio: "Kelowna-based flight reviewer helping Okanagan pilots earn Advanced and Level 1 Complex certification.",
    verified: true, suspended: false, rating: 5, review_count: 2,
    avatar_url: "https://example.com/robin.jpg",
    credentials: ["Level 1 Complex with Flight Reviewer Rating"],
    languages: ["English"], pilot_certificate: "Level 1 Complex",
    roc_a_examiner: true, charge_taxes: true,
    industry_since_year: 2015, reviewer_since_year: 2020,
    service_areas: [{ city: "Vernon", province: "BC" },
                    { city: "Calgary", province: "AB" }],
    // Private fields must never render even if present on the row.
    invited_email: "private@example.com", tax_number: "123456789RT0001",
    legal_name: "Secret Legal Name", pilot_certificate_number: "999999" },
  { id: "p2", display_name: "Thin Provider", city: "Nowhere", province: "MB",
    bio: "", verified: true, suspended: false, rating: 0, review_count: 0,
    credentials: [], languages: ["English"], service_areas: [] },
];
const services = [
  { id: "s1", provider_id: "p1", title: "Advanced Operations Flight Review",
    description: "In-person Advanced flight review in Kelowna.",
    includes: ["Site survey review", "Debrief"], service_type: "flight_review",
    offering_key: "adv-review", price_cents: 30000, price_unit: "flat",
    duration_min: 120, city: "Kelowna", province: "BC",
    is_active: true, rating: 0, review_count: 0 },
  { id: "s2", provider_id: "p1", title: "ROC-A Exam",
    description: "", includes: [], service_type: "roc_a_exam",
    offering_key: "roc-a", price_cents: 15000, price_unit: "flat",
    duration_min: 60, city: "Kelowna", province: "BC",
    is_active: true, rating: 0, review_count: 0 },
];

ok(BUILD === "Build 2026-12-28c", "build marker");
ok(providerSlug(providers[0]) === "robin-bloch-kelowna", "provider slug");
ok(serviceSlugOf(services[0], providers, services) ===
   "advanced-operations-flight-review-robin-bloch-kelowna", "service slug");

// Provider page
const prov = providerPage(providers[0], providers, services);
ok(prov.status === 200 && !prov.noindex, "provider indexable");
for (const needle of ["Robin Bloch", "Kelowna, British Columbia",
  "Level 1 Complex with Flight Reviewer Rating", "ROC-A Examiner",
  "Advanced Operations Flight Review", "$300", "+ tax", "Vernon, BC",
  "Calgary, AB", "5.0 out of 5", "private marketplace",
  "not affiliated with, endorsed by, or approved by Transport Canada",
  'rel="canonical" href="https://www.dronemapcanada.ca/providers/robin-bloch-kelowna"',
  'hreflang="fr-CA"', "?app=1", "Évaluateur vérifié",
  "/flight-reviewers/bc/kelowna", "/book-a-flight-review", BUILD])
  ok(prov.html.includes(needle), "provider page: " + needle);
for (const secret of ["private@example.com", "123456789RT0001",
  "Secret Legal Name", "999999"])
  ok(!prov.html.includes(secret), "provider page hides " + secret);
const ld = JSON.parse(prov.html.match(
  /<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
ok(ld["@graph"].some((x) => x["@type"] === "ProfessionalService"),
   "provider ProfessionalService schema");
ok(ld["@graph"].some((x) => x["@type"] === "BreadcrumbList"),
   "provider breadcrumb schema");
ok(ld["@graph"].some((x) => x["@type"] === "FAQPage"),
   "provider FAQ schema");

// Thin provider (no services, no bio) is noindex
const thin = providerPage(providers[1], providers, services);
ok(thin.noindex && thin.html.includes("noindex,follow"), "thin provider noindex");

// Service page
const svc = servicePage(services[0], providers, services);
ok(svc.status === 200 && !svc.noindex, "service indexable");
for (const needle of ["Advanced Operations Flight Review",
  "In-person Advanced flight review", "Site survey review", "$300",
  "2 h", "/providers/robin-bloch-kelowna", "?app=1",
  "Guest booking is available", "escrow"])
  ok(svc.html.includes(needle), "service page: " + needle);
const sld = JSON.parse(svc.html.match(
  /<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
const offer = sld["@graph"].find((x) => x["@type"] === "Service");
ok(offer && offer.offers.price === 300 && offer.offers.priceCurrency === "CAD",
   "service offer schema price");

// Province + city pages
const bc = placePage("bc", "", providers, services);
ok(bc.status === 200 && !bc.noindex, "province indexable");
for (const needle of ["Flight reviewers in British Columbia",
  "Robin Bloch", "Kelowna", "Vernon", "$300", "Services from",
  "/flight-reviewers/bc/kelowna", "1 verified reviewer"])
  ok(bc.html.includes(needle), "province page: " + needle);
const kelowna = placePage("BC", "kelowna", providers, services);
ok(!kelowna.noindex, "based city indexable");
ok(kelowna.html.includes("Flight reviewers in Kelowna, British Columbia"),
   "city heading");
// Service-area-only city with one provider is thin -> noindex
const vernon = placePage("BC", "vernon", providers, services);
ok(vernon.noindex, "thin service-area city noindex");
ok(vernon.html.includes("Robin Bloch"), "thin city still lists provider");
// Empty province: demand capture, noindex, no invented coverage
const nu = placePage("NU", "", providers, services);
ok(nu.noindex && nu.html.includes("No verified reviewers listed in Nunavut yet"),
   "empty province demand capture");
ok(nu.html.includes("Become a reviewer"), "empty province join CTA");
ok(placePage("XX", "", providers, services) === null, "invalid province null");

// Hire a Pilot profile (separate, quote-based, own photo only)
const pilot = pilotPage({
  slug: "jane-pilot-kelowna", name: "Jane Pilot", businessName: "Jane Air",
  city: "Kelowna", province: "BC", bio: "Aerial photography across the Okanagan valley for real estate and construction clients.",
  photoUrl: "https://example.com/jane.jpg", credentials: "Advanced",
  insuranceStatus: "Insured", experienceYears: 6, aircraft: "DJI Mavic 3",
  languages: ["English", "French"], availabilityNote: "Weekdays",
  services: [{ title: "Real estate aerial photography",
    description: "Photos and video.", photoUrl: "https://example.com/own.jpg",
    priceCents: 35000, priceUnit: "flat", active: true }],
});
ok(pilot.status === 200 && !pilot.noindex, "pilot indexable");
for (const needle of ["Jane Pilot", "Real estate aerial photography",
  "$350", "Request a quote", "quote-based", "no platform payment",
  "?app=1", "Demander une soumission"])
  ok(pilot.html.includes(needle), "pilot page: " + needle);

// Wiring: rewrites fold into existing function, no new api files
const vercel = JSON.parse(readFileSync("vercel.json", "utf8"));
const dest = Object.fromEntries(vercel.rewrites.map((r) => [r.source, r.destination]));
ok(dest["/providers/:slug"] === "/api/create-checkout?seo=provider&slug=:slug",
   "provider rewrite");
ok(dest["/services/:slug"] === "/api/create-checkout?seo=service&slug=:slug",
   "service rewrite");
ok(dest["/flight-reviewers/:province"] ===
   "/api/create-checkout?seo=place&province=:province", "province rewrite");
ok(dest["/flight-reviewers/:province/:city"] ===
   "/api/create-checkout?seo=place&province=:province&city=:city",
   "city rewrite");
ok(dest["/hire-a-pilot/:slug"] === "/api/create-checkout?seo=pilot&slug=:slug",
   "pilot rewrite");
const checkout = readFileSync("api/create-checkout.js", "utf8");
ok(checkout.includes("handlePrerender"), "checkout folds prerender");
const seo = readFileSync("api/_seo.js", "utf8");
for (const secretCol of ["invited_email", "tax_number", "legal_name",
  "pilot_certificate_number", "tc_school"])
  ok(!seo.includes(secretCol), "seo never selects " + secretCol);
const index = readFileSync("index.html", "utf8");
ok((index.match(/Build 2026-12-28c/g) || []).length === 2, "index build marker");


// Indexing blockers (Build 2026-12-28c): robots prefix + hire thin logic
const robots = readFileSync("robots.txt", "utf8");
const rules = robots.split(/\n/).map((l) => l.trim())
  .filter((l) => /^(Allow|Disallow):/.test(l))
  .map((l) => { const [k, v] = l.split(/:\s*/); return [k, v]; });
const robotsAllows = (path) => {
  let best = null;
  for (const [k, v] of rules) {
    const pat = v.replace(/\$$/, "");
    const hit = v.endsWith("$") ? path === pat : path.startsWith(pat);
    if (hit && (!best || v.length > best[1].length)) best = [k, v];
  }
  return !best || best[0] === "Allow";
};
for (const path of ["/providers/robin-bloch-kelowna", "/services/x",
  "/flight-reviewers/bc", "/flight-reviewers/bc/kelowna",
  "/hire-a-pilot/robin-bloch-kelowna", "/hire-a-pilot/profile-photo-pilot"])
  ok(robotsAllows(path), "robots allows public " + path);
for (const path of ["/provider", "/provider/", "/hire-a-pilot/profile",
  "/hire-a-pilot/profile/", "/admin", "/account", "/api/create-checkout"])
  ok(!robotsAllows(path), "robots blocks private " + path);
ok(robots.includes("Allow: /providers/"), "robots explicit providers allow");

// Rich hire profile with zero services/bio is indexable (Robin case)
const richPilot = { slug: "robin-bloch-kelowna", name: "Robin Bloch",
  businessName: "Precision RPAS Thermal Ltd.", city: "Kelowna", province: "BC",
  bio: "", photoUrl: "https://example.com/robin.jpg",
  credentials: "Level 1 Complex Operations with Flight Reviewer Rating",
  insuranceStatus: "$5M Liability Insurance", experienceYears: 11,
  aircraft: "", languages: ["English"], availabilityNote: "", services: [] };
ok(pilotIndexable(richPilot), "rich zero-service pilot indexable");
const richPage = pilotPage(richPilot);
ok(!richPage.noindex && richPage.html.includes("index,follow"), "rich pilot robots index");
ok(richPage.html.includes('rel="canonical" href="https://www.dronemapcanada.ca/hire-a-pilot/robin-bloch-kelowna"'),
   "rich pilot self-canonical");
ok(richPage.path === "/hire-a-pilot/robin-bloch-kelowna", "rich pilot path");
// Name/city-only pilot stays noindex,follow
const thinPilot = { slug: "thin-pilot", name: "Thin Pilot", city: "Kelowna",
  province: "BC", bio: "", services: [], languages: ["English"] };
ok(!pilotIndexable(thinPilot), "thin pilot not indexable");
ok(pilotPage(thinPilot).html.includes("noindex,follow"), "thin pilot noindex,follow");
ok(!providerIndexable(providers[1], services), "thin provider not indexable");
ok(providerIndexable(providers[0], services), "rich provider indexable");

// Sitemap only lists indexable profiles; ?app=1 shell gets page canonical/robots
const seoSrc = readFileSync("api/_seo.js", "utf8");
ok(seoSrc.includes("if (providerIndexable(p, services))"), "sitemap provider filter");
ok(seoSrc.includes("if (pilotIndexable(p))"), "sitemap pilot filter");
ok(seoSrc.includes('page.path') && seoSrc.includes('rel="canonical"'),
   "app shell canonical injection");
ok(seoSrc.includes('X-Robots-Tag'), "app shell noindex header for thin");
ok(index.includes("noindex:!services.length"), "app rendered thin noindex alignment");

console.log(`seo-prerender: ${n} checks passed`);
