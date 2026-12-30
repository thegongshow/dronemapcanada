// SEO prerendering + dynamic sitemap (Phase 1 2026-12-28a,
// Phase 2 Build 2026-12-28d). Folded into the existing
// /api/create-checkout function (Vercel functions are 12/12) and
// reached via rewrites in vercel.json. Provider, service,
// province, city and Hire a Pilot profile URLs serve full
// crawlable HTML built from the same public catalogue columns as
// the app (verified, non-suspended providers; active services;
// visible pilots). Private fields (emails, phones, certificate
// numbers, tax/legal names, flight-school affiliation) are never
// selected or rendered. Booking/contact CTAs deep-link back into
// the app with ?app=1, which serves the SPA shell.
import { db } from "./_lib.js";
import { pilotPublic } from "./_pilots.js";

export const BUILD = "Build 2026-12-30a";
const SITE = "https://www.dronemapcanada.ca";
export const slugify = (v) => String(v || "").normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const esc = (s) => String(s ?? "").replace(/[<>&'"]/g,
  (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;",
            "'": "&apos;", '"': "&quot;" }[c]));
const xmlEsc = esc;
const clean = (s, n = 2000) => String(s || "").replace(/\s+/g, " ")
  .trim().slice(0, n);
const isHttps = (u) => /^https:\/\//i.test(String(u || ""));

export const PROVINCES = {
  BC: ["British Columbia", "Colombie-Britannique"],
  AB: ["Alberta", "Alberta"],
  SK: ["Saskatchewan", "Saskatchewan"],
  MB: ["Manitoba", "Manitoba"],
  ON: ["Ontario", "Ontario"],
  QC: ["Quebec", "Québec"],
  NB: ["New Brunswick", "Nouveau-Brunswick"],
  NS: ["Nova Scotia", "Nouvelle-Écosse"],
  PE: ["Prince Edward Island", "Île-du-Prince-Édouard"],
  NL: ["Newfoundland and Labrador", "Terre-Neuve-et-Labrador"],
  YT: ["Yukon", "Yukon"],
  NT: ["Northwest Territories", "Territoires du Nord-Ouest"],
  NU: ["Nunavut", "Nunavut"],
};
const provName = (code, lang) =>
  (PROVINCES[String(code || "").toUpperCase()] || [code, code])[lang === "fr" ? 1 : 0];
const provCode = (v) => {
  const t = String(v || "").trim().toUpperCase();
  if (PROVINCES[t]) return t;
  const hit = Object.entries(PROVINCES).find(([, names]) =>
    names.some((n) => slugify(n) === slugify(v)));
  return hit ? hit[0] : t;
};

const money = (cents, lang) => {
  const n = Number(cents);
  if (!Number.isFinite(n) || n < 0) return "";
  return new Intl.NumberFormat(lang === "fr" ? "fr-CA" : "en-CA",
    { style: "currency", currency: "CAD",
      minimumFractionDigits: n % 100 ? 2 : 0,
      maximumFractionDigits: 2 }).format(n / 100);
};
const duration = (min, lang) => {
  const m = Number(min);
  if (!Number.isFinite(m) || m <= 0) return "";
  if (m < 60) return m + " min";
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} h ${String(r).padStart(2, "0")}` : `${h} h`;
};
const priceLabel = (s, p, lang) => {
  const base = money(s.price_cents, lang);
  if (!base) return lang === "fr" ? "Prix sur demande" : "Price on request";
  const unit = s.price_unit === "hour" ? (lang === "fr" ? "/h" : "/hr")
    : s.price_unit === "day" ? (lang === "fr" ? "/jour" : "/day") : "";
  const tax = p && p.charge_taxes
    ? (lang === "fr" ? " + taxes" : " + tax") : "";
  return base + unit + tax;
};
// Certificate TYPE labels only; never a certificate number. A value
// containing a long digit run is treated as private and dropped.
const certLabel = (p) => {
  const raw = clean(p.pilot_certificate, 80);
  if (!raw || /\d{4,}/.test(raw)) return "";
  return /advanced|level|basic|complex|flight reviewer|operations/i
    .test(raw) ? raw : "";
};
const credentialsOf = (p) => {
  const list = Array.isArray(p.credentials) ? p.credentials
    : String(p.credentials || "").split(/[,;]/);
  const out = list.map((c) => clean(c, 90))
    .filter((c) => c && !/\d{4,}/.test(c) && !/@/.test(c));
  const cert = certLabel(p);
  if (cert && !out.some((c) => c.toLowerCase() === cert.toLowerCase()))
    out.unshift(cert);
  if (p.roc_a_examiner &&
      !out.some((c) => /roc-a/i.test(c))) out.push("ROC-A Examiner");
  return [...new Set(out)].slice(0, 8);
};
const areasOf = (p) => {
  const seen = new Set(), out = [];
  const add = (city, province, primary) => {
    const c = clean(city, 80), pc = provCode(province);
    if (!c || !PROVINCES[pc]) return;
    const key = slugify(c) + "|" + pc;
    if (seen.has(key)) return;
    seen.add(key); out.push({ city: c, province: pc, primary: !!primary });
  };
  add(p.city, p.province, true);
  for (const a of (Array.isArray(p.service_areas) ? p.service_areas : []))
    add(a && a.city, a && a.province, false);
  return out;
};
// Indexability must agree everywhere: prerender robots meta,
// sitemap inclusion and the ?app=1 shell canonical/robots.
// A published profile with real public content is indexable even
// with zero services (e.g. business + credentials + insurance +
// experience); a name/city-only shell stays noindex,follow and
// out of the sitemap.
export const providerIndexable = (p, services) => {
  const mine = (services || []).filter((x) => x.provider_id === p.id);
  if (mine.length) return true;
  const bio = clean(p.bio, 1600).length;
  if (bio >= 80) return true;
  return bio >= 40 && credentialsOf(p).length > 0;
};
export const pilotIndexable = (pilot) => {
  const services = (pilot.services || []).filter((x) => x.active !== false);
  if (services.length) return true;
  let score = 0;
  if (clean(pilot.bio).length >= 80) score += 3;
  else if (clean(pilot.bio).length >= 40) score += 2;
  if (clean(pilot.businessName, 120)) score += 1;
  if (clean(pilot.credentials, 160)) score += 1;
  if (clean(pilot.aircraft, 400)) score += 1;
  if (clean(pilot.insuranceStatus, 80)) score += 1;
  if (Number(pilot.experienceYears) > 0) score += 1;
  if (clean(pilot.availabilityNote, 400)) score += 1;
  if (isHttps(pilot.photoUrl)) score += 1;
  return score >= 3;
};
export const providerSlug = (p) =>
  slugify((p.display_name || "reviewer") + " " + (p.city || "")) || p.id;
export const serviceSlugOf = (s, providers, services) => {
  const byId = new Map(providers.map((p) => [p.id, p]));
  const baseOf = (x) => slugify((x.title || "service") + " " +
    (byId.get(x.provider_id)?.display_name || "") + " " +
    (x.city || "")) || x.id;
  const base = baseOf(s);
  const dup = services.filter((x) => baseOf(x) === base);
  return dup.length > 1 ? base + "-" + (dup.indexOf(s) + 1) : base;
};

async function loadCatalog() {
  const baseCols = "id,display_name,city,province,bio,years_experience," +
    "verified,suspended,rating,review_count,avatar_url,credentials," +
    "languages,service_area,availability,pilot_certificate," +
    "roc_a_examiner,charge_taxes,created_at";
  let providers = null;
  for (const extra of [",industry_since_year,reviewer_since_year,service_areas",
                       ",service_areas",
                       ",industry_since_year,reviewer_since_year", ""]) {
    try {
      providers = await db(
        `provider_profiles?select=${baseCols}${extra}&order=created_at&limit=1000`);
      break;
    } catch { /* try the next column set */ }
  }
  if (!providers) throw new Error("catalog_query_failed");
  const pub = (providers || []).filter((p) => p.verified && !p.suspended);
  const ids = new Set(pub.map((p) => p.id));
  const allServices = await db(
    "services?select=id,provider_id,title,description,includes," +
    "service_type,offering_key,price_cents,price_unit,duration_min," +
    "city,province,image_url,tags,is_active,sort_order,rating," +
    "review_count,created_at&order=created_at&limit=2000");
  const services = (allServices || [])
    .filter((s) => s.is_active !== false && ids.has(s.provider_id))
    .sort((a, b) => (a.sort_order ?? 999) - (b.sort_order ?? 999));
  return { providers: pub, services };
}
async function visiblePilots() {
  let payload = null;
  const fakeRes = {
    status() { return this; },
    json(body) { payload = body; return this; },
  };
  try { await pilotPublic({ body: {} }, fakeRes); } catch { /* none */ }
  return (payload?.pilots || []).filter((p) => p.slug);
}

const DISCLAIMER = {
  en: "Drone Map Canada is a private marketplace. It is not Transport Canada and is not affiliated with, endorsed by, or approved by Transport Canada. Independent reviewers provide services in alignment with Transport Canada requirements and the Canadian Aviation Regulations.",
  fr: "Drone Map Canada est une place de marché privée. Ce n’est pas Transports Canada et elle n’est ni affiliée à Transports Canada, ni approuvée ou cautionnée par lui. Les évaluateurs indépendants fournissent des services conformément aux exigences de Transports Canada et au Règlement de l’aviation canadien.",
};
const NAV = {
  en: [["/", "Find training"], ["/flight-reviewers", "Flight reviewers"],
       ["/book-a-flight-review", "Book a flight review"],
       ["/hire-a-pilot", "Hire a Pilot"], ["/help", "Help"]],
  fr: [["/?lang=fr", "Trouver une formation"],
       ["/flight-reviewers?lang=fr", "Évaluateurs de vol"],
       ["/book-a-flight-review?lang=fr", "Réserver une évaluation"],
       ["/hire-a-pilot?lang=fr", "Embaucher un pilote"],
       ["/help?lang=fr", "Aide"]],
};
const EXPLORE = {
  en: [["/flight-reviewers", "Flight reviewers across Canada"],
       ["/book-a-flight-review", "Book a flight review"],
       ["/advanced-flight-review", "Advanced Operations flight review"],
       ["/level-1-complex-flight-review", "Level 1 Complex flight review"],
       ["/find-a-flight-reviewer", "Find a flight reviewer near me"],
       ["/roc-a-exam", "ROC-A exam in Canada"],
       ["/hire-a-drone-pilot", "Hire a drone pilot in Canada"],
       ["/hire-a-pilot", "Hire a Pilot directory"],
       ["/guides", "Drone pilot guides"],
       ["/guides/flight-review-checklist", "Flight review checklist"],
       ["/faq", "Frequently asked questions"],
       ["/help", "Help and preparation guides"]],
  fr: [["/flight-reviewers?lang=fr", "Évaluateurs de vol partout au Canada"],
       ["/book-a-flight-review?lang=fr", "Réserver une évaluation de vol"],
       ["/advanced-flight-review?lang=fr", "Évaluation de vol — opérations avancées"],
       ["/level-1-complex-flight-review?lang=fr", "Évaluation de vol — niveau 1 complexe"],
       ["/find-a-flight-reviewer?lang=fr", "Trouver un évaluateur de vol près de chez moi"],
       ["/roc-a-exam?lang=fr", "Examen ROC-A au Canada"],
       ["/hire-a-drone-pilot?lang=fr", "Embaucher un pilote de drone au Canada"],
       ["/hire-a-pilot?lang=fr", "Répertoire Embaucher un pilote"],
       ["/guides?lang=fr", "Guides pour pilotes de drone"],
       ["/faq?lang=fr", "Questions fréquentes"],
       ["/help?lang=fr", "Aide et guides de préparation"]],
};
const CSS = `:root{--sky:#38bdf8;--bg:#0b1b2e;--card:#f8fbff;--ink:#eef7ff;--muted:#a9bfd3;--line:#27445f;--dark:#12283f}
*{box-sizing:border-box;margin:0;padding:0}html,body{overflow-x:clip}
body{font-family:"Public Sans",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:var(--bg);color:var(--ink);line-height:1.65;-webkit-text-size-adjust:100%}
a{color:var(--sky);text-decoration:none}a:hover{text-decoration:underline}
.wrap{max-width:880px;margin:0 auto;padding:0 20px}
header{position:sticky;top:0;background:rgba(11,27,46,.94);border-bottom:1px solid var(--line);z-index:10}
.hbar{display:flex;align-items:center;gap:14px;min-height:64px;flex-wrap:wrap;max-width:1120px;margin:0 auto;padding:8px 20px}
.logo{display:flex;align-items:center;gap:10px;font-weight:800;font-size:19px;color:var(--ink)}.logo img{width:38px;height:38px;border-radius:11px}
.hbar nav{margin-left:auto;display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end}
.hbar nav a{padding:8px 12px;border-radius:999px;font-size:14px;font-weight:600;color:var(--muted)}
main{padding:44px 0 64px}.eyebrow{font-size:12px;text-transform:uppercase;letter-spacing:.14em;color:var(--sky);font-weight:800}
.crumbs{font-size:14px;color:var(--muted);margin-bottom:14px}
h1{font-family:"Bricolage Grotesque","Public Sans",sans-serif;font-size:clamp(30px,5vw,44px);line-height:1.1;letter-spacing:-.025em;margin:10px 0 12px;overflow-wrap:break-word}
.intro{font-size:18px;color:#d7e6f5;margin-bottom:20px}
.cta-row{display:flex;gap:12px;flex-wrap:wrap;margin:22px 0 8px}
.btn{display:inline-block;background:#0284c7;color:#fff;font-weight:700;padding:13px 22px;border-radius:999px}
.btn.ghost{background:transparent;border:1.5px solid var(--line);color:var(--ink)}
.card{background:var(--card);color:var(--dark);border-radius:20px;padding:28px clamp(18px,4vw,38px);margin-top:24px}
.card h2{font-size:21px;margin:24px 0 8px}.card h2:first-child{margin-top:0}
.card p{margin-bottom:12px;color:#2b3f41}.card ul{margin:0 0 14px 20px}.card li{margin-bottom:7px;color:#2b3f41}
.svc{border:1px solid #d7e3ee;border-radius:16px;padding:18px;margin:0 0 14px;background:#fff}
.svc h3{font-size:18px;margin-bottom:4px}.svc h3 a{color:#0b4a73}
.meta{color:#4a6172;font-size:14px}.price{font-weight:800;color:#0b4a73;font-size:17px}
.pills{display:flex;flex-wrap:wrap;gap:10px;margin:12px 0 4px}
.pills a,.pills span{background:#e0eef8;color:#0b4a73;font-weight:700;padding:8px 15px;border-radius:999px;font-size:14px}
.avatar{width:92px;height:92px;border-radius:24px;object-fit:cover;display:block;margin-bottom:14px}
.disclaimer{margin-top:26px;font-size:14px;color:var(--muted)}
footer{background:#061222;color:rgba(244,246,245,.7);padding:40px 0 28px;margin-top:20px}
.foot{max-width:1120px;margin:0 auto;padding:0 20px;display:flex;flex-wrap:wrap;gap:16px;justify-content:space-between;align-items:center}
.foot-links{display:flex;gap:20px;flex-wrap:wrap}.foot-links a{color:rgba(244,246,245,.75);font-size:14px}
.foot-bottom{max-width:1120px;margin:24px auto 0;padding:18px 20px 0;border-top:1px solid rgba(244,246,245,.12);font-size:13px;color:rgba(244,246,245,.5)}
@media(max-width:640px){.wrap{padding:0 16px}.hbar{padding:8px 16px}.hbar nav{margin-left:0;flex:1 1 100%;justify-content:flex-start}.logo{font-size:16px}main{padding:32px 0 48px}.btn{padding:12px 18px}}`;

function renderPage({ path, titleEn, titleFr, descEn, descFr, bodyEn,
                      bodyFr, jsonld, noindex = false, image = "",
                      type = "website",
                      keywordsEn = "drone flight review Canada, Transport Canada flight reviewer, RPAS training Canada, Advanced flight review, Level 1 Complex flight review, ROC-A exam",
                      keywordsFr = "évaluation de vol drone Canada, évaluateur de vol Transports Canada, formation RPAS Canada, opérations avancées, niveau 1 complexe, examen ROC-A" }) {
  const url = SITE + path;
  const img = isHttps(image) ? image : SITE + "/og-share.png?v=20261220cs";
  const ld = jsonld ? `<script type="application/ld+json">${
    JSON.stringify(jsonld).replace(/</g, "\\u003c")}</script>` : "";
  const nav = (lang) => NAV[lang].map(([href, label]) =>
    `<a href="${esc(href)}">${esc(label)}</a>`).join("");
  return `<!DOCTYPE html>
<html lang="en-CA">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<link rel="icon" type="image/png" href="/logo.png?v=20261220av">
<link rel="apple-touch-icon" href="/logo.png?v=20261220av">
<title>${esc(titleEn)}</title>
<meta name="description" content="${esc(descEn)}">
<meta name="keywords" content="${esc(keywordsEn)}">
<meta name="robots" content="${noindex ? "noindex,follow" : "index,follow,max-image-preview:large,max-snippet:-1"}">
<meta name="theme-color" content="#0b1b2e">
<link rel="canonical" href="${esc(url)}">
<link rel="alternate" hreflang="en-CA" href="${esc(url)}">
<link rel="alternate" hreflang="fr-CA" href="${esc(url + "?lang=fr")}">
<link rel="alternate" hreflang="x-default" href="${esc(url)}">
<meta property="og:type" content="${esc(type)}">
<meta property="og:site_name" content="Drone Map Canada">
<meta property="og:locale" content="en_CA">
<meta property="og:locale:alternate" content="fr_CA">
<meta property="og:title" content="${esc(titleEn)}">
<meta property="og:description" content="${esc(descEn)}">
<meta property="og:url" content="${esc(url)}">
<meta property="og:image" content="${esc(img)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(titleEn)}">
<meta name="twitter:description" content="${esc(descEn)}">
<meta name="twitter:image" content="${esc(img)}">
${ld}
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..800&family=Public+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>${CSS}</style>
</head>
<body>
<header><div class="hbar">
<a class="logo" href="/"><img src="/logo.png?v=20261220av" alt="">Drone Map Canada</a>
<nav aria-label="Main" id="nav-en">${nav("en")}<a href="?lang=fr">FR</a></nav>
<nav aria-label="Principal" id="nav-fr" hidden lang="fr-CA">${nav("fr")}<a href="?lang=en">EN</a></nav>
</div></header>
<main><div class="wrap">
<div id="seo-en">${bodyEn}<p class="disclaimer">${esc(DISCLAIMER.en)}</p></div>
<div id="seo-fr" hidden lang="fr-CA">${bodyFr}<p class="disclaimer">${esc(DISCLAIMER.fr)}</p></div>
</div></main>
<footer>
<div class="foot"><a class="logo" href="/"><img src="/logo.png?v=20261220av" alt="">Drone Map Canada</a>
<div class="foot-links"><a href="/flight-reviewers">Flight reviewers</a><a href="/book-a-flight-review">Book a flight review</a><a href="/hire-a-drone-pilot">Hire a drone pilot</a><a href="/hire-a-pilot">Hire a Pilot</a><a href="/guides">Guides</a><a href="/faq">FAQ</a><a href="/help">Help</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a></div></div>
<div class="foot-bottom">© 2026 Drone Map Canada · ${esc(DISCLAIMER.en)} ${BUILD}</div>
</footer>
<script>
(function(){var fr=false;try{var q=new URLSearchParams(location.search).get("lang");
fr=q==="fr"||(!q&&localStorage.getItem("dmc_lang")==="fr");
if(q)localStorage.setItem("dmc_lang",fr?"fr":"en");}catch(e){}
if(fr){document.documentElement.lang="fr-CA";
document.title=${JSON.stringify(titleFr)};
var d=document.querySelector('meta[name="description"]');
if(d)d.setAttribute("content",${JSON.stringify(descFr)});
var k=document.querySelector('meta[name="keywords"]');
if(k)k.setAttribute("content",${JSON.stringify(keywordsFr)});
["seo-en","nav-en"].forEach(function(id){var el=document.getElementById(id);if(el)el.hidden=true;});
["seo-fr","nav-fr"].forEach(function(id){var el=document.getElementById(id);if(el)el.hidden=false;});}})();
</script>
</body>
</html>`;
}
const exploreBlock = (lang) => `<h2>${lang === "fr" ? "Explorer Drone Map Canada" : "Explore Drone Map Canada"}</h2><ul>${
  EXPLORE[lang].map(([href, label]) =>
    `<li><a href="${esc(href)}">${esc(label)}</a></li>`).join("")}</ul>`;
const breadcrumb = (items) => ({
  "@type": "BreadcrumbList",
  itemListElement: items.map(([name, path], i) => ({
    "@type": "ListItem", position: i + 1, name, item: SITE + path })),
});
const faqLd = (pairs) => ({
  "@type": "FAQPage",
  mainEntity: pairs.map(([q, a]) => ({
    "@type": "Question", name: q,
    acceptedAnswer: { "@type": "Answer", text: a } })),
});
const yearsSince = (y) => {
  const n = Number(y), now = new Date().getFullYear();
  return n >= 1950 && n <= now ? now - n : null;
};
const experienceText = (p, lang) => {
  const ind = yearsSince(p.industry_since_year);
  const rev = yearsSince(p.reviewer_since_year) ??
    (Number(p.years_experience) > 0 ? Number(p.years_experience) : null);
  const parts = [];
  if (ind != null) parts.push(lang === "fr"
    ? `${ind} an${ind === 1 ? "" : "s"} dans l’industrie`
    : `${ind} year${ind === 1 ? "" : "s"} in the industry`);
  if (rev) parts.push(lang === "fr"
    ? `${rev} an${rev === 1 ? "" : "s"} d’évaluation/formation`
    : `${rev} year${rev === 1 ? "" : "s"} reviewing/training`);
  return parts.join(" · ");
};
const ratingText = (row, lang) => {
  const count = Number(row.review_count) || 0;
  const rating = Number(row.rating) || 0;
  if (!count || !rating) return "";
  return lang === "fr"
    ? `${rating.toFixed(1)} sur 5 (${count} avis vérifié${count === 1 ? "" : "s"})`
    : `${rating.toFixed(1)} out of 5 (${count} screened review${count === 1 ? "" : "s"})`;
};
const serviceCard = (s, p, providers, services, lang) => {
  const slug = serviceSlugOf(s, providers, services);
  const place = [clean(s.city, 80) || clean(p.city, 80),
    provName(s.province || p.province, lang)].filter(Boolean).join(", ");
  const dur = duration(s.duration_min, lang);
  return `<div class="svc"><h3><a href="/services/${esc(slug)}${lang === "fr" ? "?lang=fr" : ""}">${esc(clean(s.title, 140))}</a></h3>
<p class="meta">${esc(place)}${dur ? " · " + esc(dur) : ""}${ratingText(s, lang) ? " · " + esc(ratingText(s, lang)) : ""}</p>
<p><span class="price">${esc(priceLabel(s, p, lang))}</span></p>
${clean(s.description, 600) ? `<p>${esc(clean(s.description, 600))}</p>` : ""}
<p><a href="/services/${esc(slug)}?app=1${lang === "fr" ? "&lang=fr" : ""}"><strong>${lang === "fr" ? "Vérifier les disponibilités et réserver →" : "Check availability and book →"}</strong></a></p></div>`;
};

export function providerPage(p, providers, services) {
  const slug = providerSlug(p);
  const path = "/providers/" + slug;
  const mine = services.filter((s) => s.provider_id === p.id);
  const areas = areasOf(p);
  const home = areas[0] || { city: clean(p.city, 80), province: provCode(p.province) };
  const creds = credentialsOf(p);
  const bio = clean(p.bio, 1600);
  const thin = !providerIndexable(p, services);
  const body = (lang) => {
    const place = `${home.city}, ${provName(home.province, lang)}`;
    const exp = experienceText(p, lang);
    const langs = (Array.isArray(p.languages) ? p.languages : [])
      .map((l) => clean(l, 40)).filter(Boolean);
    return `<p class="crumbs"><a href="${lang === "fr" ? "/?lang=fr" : "/"}">${lang === "fr" ? "Accueil" : "Home"}</a> / <a href="/flight-reviewers${lang === "fr" ? "?lang=fr" : ""}">${lang === "fr" ? "Évaluateurs de vol" : "Flight reviewers"}</a> / <a href="/flight-reviewers/${esc(home.province.toLowerCase())}${lang === "fr" ? "?lang=fr" : ""}">${esc(provName(home.province, lang))}</a> / ${esc(clean(p.display_name, 120))}</p>
<p class="eyebrow">${lang === "fr" ? "Évaluateur vérifié" : "Verified reviewer"}</p>
${isHttps(p.avatar_url) ? `<img class="avatar" src="${esc(p.avatar_url)}" alt="${esc(clean(p.display_name, 120))}">` : ""}
<h1>${esc(clean(p.display_name, 120))}</h1>
<p class="intro">${lang === "fr"
  ? `Évaluateur de vol et formateur RPAS vérifié à ${esc(place)}${areas.length > 1 ? `, desservant aussi ${esc(areas.slice(1).map((a) => a.city + ", " + a.province).join(" · "))}` : ""}.`
  : `Verified drone flight reviewer and RPAS training provider in ${esc(place)}${areas.length > 1 ? `, also serving ${esc(areas.slice(1).map((a) => a.city + ", " + a.province).join(" · "))}` : ""}.`}</p>
<p class="meta">${esc([exp, ratingText(p, lang),
  langs.length ? (lang === "fr" ? "Langues : " : "Languages: ") + langs.join(", ") : ""]
  .filter(Boolean).join(" · "))}</p>
<div class="cta-row"><a class="btn" href="${esc(path)}?app=1${lang === "fr" ? "&lang=fr" : ""}">${lang === "fr" ? "Voir le profil et réserver" : "View profile and book"}</a><a class="btn ghost" href="/?province=${esc(home.province)}${lang === "fr" ? "&lang=fr" : ""}">${lang === "fr" ? "Voir sur la carte" : "See on the map"}</a></div>
<div class="card">
${bio ? `<h2>${lang === "fr" ? "À propos" : "About"}</h2><p>${esc(bio)}</p>` : ""}
${creds.length ? `<h2>${lang === "fr" ? "Titres et certificats" : "Credentials"}</h2><div class="pills">${creds.map((c) => `<span>${esc(c)}</span>`).join("")}</div>` : ""}
<h2>${lang === "fr" ? "Zones desservies" : "Service areas"}</h2>
<div class="pills">${areas.map((a) =>
  `<a href="/flight-reviewers/${esc(a.province.toLowerCase())}/${esc(slugify(a.city))}${lang === "fr" ? "?lang=fr" : ""}">${esc(a.city)}, ${esc(a.province)}</a>`).join("")}</div>
<h2>${lang === "fr" ? "Services et prix" : "Services and prices"}</h2>
${mine.length ? mine.map((s) => serviceCard(s, p, providers, services, lang)).join("")
  : `<p>${lang === "fr" ? "Aucun service réservable n’est inscrit pour le moment. Parcourez d’autres évaluateurs vérifiés sur la carte." : "No bookable services are listed right now. Browse other verified reviewers on the map."}</p>`}
<h2>${lang === "fr" ? "Comment fonctionne la réservation" : "How booking works"}</h2>
<p>${lang === "fr"
  ? "Choisissez un service, une date et une heure de début. La réservation comme invité est offerte, le total taxes incluses est affiché avant le paiement, et le paiement est conservé en fiducie jusqu’à ce que l’évaluateur soumette les détails d’achèvement. Le lieu de rencontre exact est confirmé après la réservation."
  : "Choose a service, date and start time. Guest booking is available, the tax-inclusive total is shown before you pay, and payment is held in escrow until the reviewer submits the completion details. Exact meeting details are confirmed after booking."}</p>
${exploreBlock(lang)}
</div>`;
  };
  const placeEn = `${home.city}, ${provName(home.province, "en")}`;
  const descEn = clean(bio, 180) ||
    `Verified drone flight reviewer in ${placeEn}. Book Advanced and Level 1 Complex flight reviews, ROC-A exams and RPAS prep training on Drone Map Canada.`;
  const descFr = clean(bio, 180) ||
    `Évaluateur de vol vérifié à ${home.city}, ${provName(home.province, "fr")}. Réservez des évaluations de vol avancées et de niveau 1 complexe, des examens ROC-A et de la préparation RPAS sur Drone Map Canada.`;
  const count = Number(p.review_count) || 0, rating = Number(p.rating) || 0;
  return {
    status: 200, noindex: thin, path,
    html: renderPage({
      path, type: "profile", image: p.avatar_url, noindex: thin,
      titleEn: `${clean(p.display_name, 120)} — Drone Flight Reviewer in ${placeEn} | Drone Map Canada`,
      titleFr: `${clean(p.display_name, 120)} — Évaluateur de vol à ${home.city}, ${provName(home.province, "fr")} | Drone Map Canada`,
      descEn, descFr, bodyEn: body("en"), bodyFr: body("fr"),
      keywordsEn: `${clean(p.display_name, 80)}, flight reviewer ${home.city}, drone flight review ${provName(home.province, "en")}, RPAS training ${home.city}, Advanced flight review, Level 1 Complex, ROC-A exam`,
      keywordsFr: `${clean(p.display_name, 80)}, évaluateur de vol ${home.city}, évaluation de vol drone ${provName(home.province, "fr")}, formation RPAS ${home.city}, opérations avancées, niveau 1 complexe, examen ROC-A`,
      jsonld: { "@context": "https://schema.org", "@graph": [
        { "@type": "WebPage", "@id": SITE + path + "#webpage",
          url: SITE + path, inLanguage: ["en-CA", "fr-CA"],
          isPartOf: { "@id": SITE + "/#website" } },
        { "@type": "ProfessionalService", name: clean(p.display_name, 120),
          url: SITE + path, description: bio || undefined,
          image: isHttps(p.avatar_url) ? p.avatar_url : undefined,
          address: { "@type": "PostalAddress",
            addressLocality: home.city, addressRegion: home.province,
            addressCountry: "CA" },
          areaServed: areas.map((a) => ({ "@type": "City",
            name: a.city + ", " + a.province })),
          ...(count && rating ? { aggregateRating: {
            "@type": "AggregateRating", ratingValue: rating,
            reviewCount: count } } : {}),
          makesOffer: mine.map((s) => ({ "@type": "Offer",
            priceCurrency: "CAD",
            price: Number(s.price_cents) / 100 || undefined,
            url: SITE + "/services/" + serviceSlugOf(s, providers, services),
            itemOffered: { "@type": "Service", name: clean(s.title, 140),
              url: SITE + "/services/" + serviceSlugOf(s, providers, services) } })) },
        breadcrumb([["Drone Map Canada", "/"],
          ["Flight reviewers", "/flight-reviewers"],
          [provName(home.province, "en"),
           "/flight-reviewers/" + home.province.toLowerCase()],
          [clean(p.display_name, 120), path]]),
        faqLd([["Do I need an account to book?",
          "No. You can book as a guest with your name and email. Creating an account is optional."],
          ["Is Drone Map Canada part of Transport Canada?",
          DISCLAIMER.en]]),
      ] },
    }),
  };
}

export function servicePage(s, providers, services) {
  const p = providers.find((x) => x.id === s.provider_id);
  if (!p) return null;
  const slug = serviceSlugOf(s, providers, services);
  const path = "/services/" + slug;
  const city = clean(s.city, 80) || clean(p.city, 80);
  const pc = provCode(s.province || p.province);
  const includes = (Array.isArray(s.includes) ? s.includes : [])
    .map((i) => clean(i, 200)).filter(Boolean).slice(0, 12);
  const body = (lang) => {
    const place = `${city}, ${provName(pc, lang)}`;
    const dur = duration(s.duration_min, lang);
    return `<p class="crumbs"><a href="${lang === "fr" ? "/?lang=fr" : "/"}">${lang === "fr" ? "Accueil" : "Home"}</a> / <a href="/flight-reviewers/${esc(pc.toLowerCase())}${lang === "fr" ? "?lang=fr" : ""}">${esc(provName(pc, lang))}</a> / ${esc(clean(s.title, 140))}</p>
<p class="eyebrow">${lang === "fr" ? "Service réservable" : "Bookable service"}</p>
<h1>${esc(clean(s.title, 140))}</h1>
<p class="intro">${lang === "fr"
  ? `Avec <a href="/providers/${esc(providerSlug(p))}?lang=fr">${esc(clean(p.display_name, 120))}</a>, évaluateur vérifié à ${esc(place)}.`
  : `With <a href="/providers/${esc(providerSlug(p))}">${esc(clean(p.display_name, 120))}</a>, a verified reviewer in ${esc(place)}.`}</p>
<p><span class="price">${esc(priceLabel(s, p, lang))}</span>${dur ? ` <span class="meta">· ${esc(dur)}</span>` : ""}${ratingText(s, lang) ? ` <span class="meta">· ${esc(ratingText(s, lang))}</span>` : ""}</p>
<div class="cta-row"><a class="btn" href="${esc(path)}?app=1${lang === "fr" ? "&lang=fr" : ""}">${lang === "fr" ? "Vérifier les disponibilités et réserver" : "Check availability and book"}</a><a class="btn ghost" href="/providers/${esc(providerSlug(p))}${lang === "fr" ? "?lang=fr" : ""}">${lang === "fr" ? "Voir le profil de l’évaluateur" : "View reviewer profile"}</a></div>
<div class="card">
${clean(s.description, 1600) ? `<h2>${lang === "fr" ? "À propos de ce service" : "About this service"}</h2><p>${esc(clean(s.description, 1600))}</p>` : ""}
${includes.length ? `<h2>${lang === "fr" ? "Ce qui est inclus" : "What’s included"}</h2><ul>${includes.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : ""}
<h2>${lang === "fr" ? "Réservation et paiement" : "Booking and payment"}</h2>
<p>${lang === "fr"
  ? "Choisissez une date et une heure de début selon les disponibilités de l’évaluateur. La réservation comme invité est offerte, le total taxes incluses est affiché avant le paiement, et le paiement est conservé en fiducie jusqu’à ce que l’évaluateur soumette les détails d’achèvement. Le lieu de rencontre exact est confirmé après la réservation. Apportez une pièce d’identité gouvernementale avec photo; les exigences propres au service sont confirmées avant votre séance."
  : "Pick a date and start time from the reviewer’s availability. Guest booking is available, the tax-inclusive total is shown before you pay, and payment is held in escrow until the reviewer submits the completion details. Exact meeting details are confirmed after booking. Bring government photo ID; service-specific requirements are confirmed before your session."}</p>
<h2>${lang === "fr" ? "Autres services de cet évaluateur" : "More from this reviewer"}</h2>
${services.filter((x) => x.provider_id === p.id && x.id !== s.id)
  .map((x) => serviceCard(x, p, providers, services, lang)).join("") ||
  `<p><a href="/providers/${esc(providerSlug(p))}${lang === "fr" ? "?lang=fr" : ""}">${lang === "fr" ? "Voir le profil complet" : "View the full profile"}</a></p>`}
${exploreBlock(lang)}
</div>`;
  };
  const descEn = clean(s.description, 180) ||
    `Book ${clean(s.title, 100)} with ${clean(p.display_name, 80)} in ${city}, ${provName(pc, "en")} on Drone Map Canada. Guest booking available; payment held in escrow.`;
  const descFr = clean(s.description, 180) ||
    `Réservez ${clean(s.title, 100)} avec ${clean(p.display_name, 80)} à ${city}, ${provName(pc, "fr")} sur Drone Map Canada. Réservation comme invité offerte; paiement conservé en fiducie.`;
  return {
    status: 200, noindex: false, path,
    html: renderPage({
      path, image: s.image_url,
      titleEn: `${clean(s.title, 120)} in ${city}, ${provName(pc, "en")} | Drone Map Canada`,
      titleFr: `${clean(s.title, 120)} à ${city}, ${provName(pc, "fr")} | Drone Map Canada`,
      descEn, descFr, bodyEn: body("en"), bodyFr: body("fr"),
      keywordsEn: `${clean(s.title, 100)}, ${city}, ${provName(pc, "en")}, drone flight review Canada, RPAS training, book a flight review`,
      keywordsFr: `${clean(s.title, 100)}, ${city}, ${provName(pc, "fr")}, évaluation de vol drone Canada, formation RPAS, réserver une évaluation de vol`,
      jsonld: { "@context": "https://schema.org", "@graph": [
        { "@type": "WebPage", "@id": SITE + path + "#webpage",
          url: SITE + path, inLanguage: ["en-CA", "fr-CA"],
          isPartOf: { "@id": SITE + "/#website" } },
        { "@type": "Service", name: clean(s.title, 140),
          description: clean(s.description, 600) || undefined,
          url: SITE + path,
          provider: { "@type": "ProfessionalService",
            name: clean(p.display_name, 120),
            url: SITE + "/providers/" + providerSlug(p),
            address: { "@type": "PostalAddress", addressLocality: city,
              addressRegion: pc, addressCountry: "CA" } },
          areaServed: { "@type": "City", name: city + ", " + pc },
          offers: { "@type": "Offer", priceCurrency: "CAD",
            price: Number(s.price_cents) / 100 || undefined,
            availability: "https://schema.org/InStock",
            url: SITE + path } },
        breadcrumb([["Drone Map Canada", "/"],
          [provName(pc, "en"), "/flight-reviewers/" + pc.toLowerCase()],
          [clean(s.title, 120), path]]),
        faqLd([["Do I need an account to book?",
          "No. You can book as a guest with your name and email. Creating an account is optional."],
          ["Is Drone Map Canada part of Transport Canada?",
          DISCLAIMER.en]]),
      ] },
    }),
  };
}

export function placePage(codeRaw, cityRaw, providers, services) {
  const code = provCode(codeRaw);
  if (!PROVINCES[code]) return null;
  const citySlug = cityRaw ? slugify(cityRaw) : "";
  const matching = providers.filter((p) => areasOf(p).some((a) =>
    a.province === code && (!citySlug || slugify(a.city) === citySlug)));
  const area = matching.flatMap((p) => areasOf(p)).find((a) =>
    a.province === code && (!citySlug || slugify(a.city) === citySlug));
  const cityName = citySlug ? (area?.city ||
    String(cityRaw).replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())) : "";
  const path = "/flight-reviewers/" + code.toLowerCase() +
    (citySlug ? "/" + citySlug : "");
  const based = matching.some((p) => areasOf(p).some((a) =>
    a.primary && a.province === code &&
    (!citySlug || slugify(a.city) === citySlug)));
  const indexable = matching.length > 0 &&
    (!citySlug || based || matching.length >= 2);
  const mine = services.filter((s) =>
    matching.some((p) => p.id === s.provider_id));
  const cities = [...new Map(providers.flatMap((p) => areasOf(p))
    .filter((a) => a.province === code)
    .map((a) => [slugify(a.city), a.city])).entries()].sort();
  const covered = Object.keys(PROVINCES).filter((pc) =>
    providers.some((p) => areasOf(p).some((a) => a.province === pc)));
  const body = (lang) => {
    const place = citySlug
      ? `${cityName}, ${provName(code, lang)}` : provName(code, lang);
    if (!matching.length) return `<p class="crumbs"><a href="${lang === "fr" ? "/?lang=fr" : "/"}">${lang === "fr" ? "Accueil" : "Home"}</a> / <a href="/flight-reviewers${lang === "fr" ? "?lang=fr" : ""}">${lang === "fr" ? "Évaluateurs de vol" : "Flight reviewers"}</a> / ${esc(place)}</p>
<p class="eyebrow">${lang === "fr" ? "Évaluateurs de vol" : "Flight reviewers"}</p>
<h1>${lang === "fr" ? `Aucun évaluateur vérifié inscrit à ${esc(place)} pour le moment` : `No verified reviewers listed in ${esc(place)} yet`}</h1>
<p class="intro">${lang === "fr"
  ? "La couverture grandit à mesure que de nouveaux évaluateurs se joignent. Parcourez la carte partout au Canada ou inscrivez-vous comme évaluateur pour desservir cette région."
  : "Coverage grows as more reviewers join. Browse the Canada-wide map, or join as a reviewer to serve this area."}</p>
<div class="cta-row"><a class="btn" href="${lang === "fr" ? "/?lang=fr" : "/"}">${lang === "fr" ? "Parcourir la carte" : "Browse the map"}</a><a class="btn ghost" href="/register?join=provider${lang === "fr" ? "&lang=fr" : ""}">${lang === "fr" ? "Devenir évaluateur" : "Become a reviewer"}</a></div>
<div class="card"><h2>${lang === "fr" ? "Provinces avec évaluateurs vérifiés" : "Provinces with verified reviewers"}</h2>
<div class="pills">${covered.map((pc) =>
  `<a href="/flight-reviewers/${esc(pc.toLowerCase())}${lang === "fr" ? "?lang=fr" : ""}">${esc(provName(pc, lang))}</a>`).join("")}</div>
${exploreBlock(lang)}</div>`;
    return `<p class="crumbs"><a href="${lang === "fr" ? "/?lang=fr" : "/"}">${lang === "fr" ? "Accueil" : "Home"}</a> / <a href="/flight-reviewers${lang === "fr" ? "?lang=fr" : ""}">${lang === "fr" ? "Évaluateurs de vol" : "Flight reviewers"}</a>${citySlug ? ` / <a href="/flight-reviewers/${esc(code.toLowerCase())}${lang === "fr" ? "?lang=fr" : ""}">${esc(provName(code, lang))}</a>` : ""} / ${esc(place)}</p>
<p class="eyebrow">${lang === "fr" ? "Évaluateurs vérifiés" : "Verified reviewers"}</p>
<h1>${lang === "fr" ? `Évaluateurs de vol à ${esc(place)}` : `Flight reviewers in ${esc(place)}`}</h1>
<p class="intro">${lang === "fr"
  ? `${matching.length} évaluateur${matching.length === 1 ? "" : "s"} vérifié${matching.length === 1 ? "" : "s"} · ${mine.length} service${mine.length === 1 ? "" : "s"} réservable${mine.length === 1 ? "" : "s"}. Les prix et les disponibilités sont fixés par chaque évaluateur; le total taxes incluses est affiché avant le paiement et la réservation comme invité est offerte.`
  : `${matching.length} verified reviewer${matching.length === 1 ? "" : "s"} · ${mine.length} bookable service${mine.length === 1 ? "" : "s"}. Prices and availability are set by each reviewer; the tax-inclusive total is shown before you pay and guest booking is available.`}</p>
<div class="cta-row"><a class="btn" href="/?province=${esc(code)}${lang === "fr" ? "&lang=fr" : ""}">${lang === "fr" ? "Voir sur la carte" : "See them on the map"}</a><a class="btn ghost" href="/help${lang === "fr" ? "?lang=fr" : ""}">${lang === "fr" ? "Préparer votre évaluation" : "Prepare for your review"}</a></div>
<div class="card">
${!citySlug && cities.length ? `<h2>${lang === "fr" ? "Villes desservies" : "Cities served"}</h2><div class="pills">${cities.map(([slug, name]) =>
  `<a href="/flight-reviewers/${esc(code.toLowerCase())}/${esc(slug)}${lang === "fr" ? "?lang=fr" : ""}">${esc(name)}</a>`).join("")}</div>` : ""}
<h2>${lang === "fr" ? `Évaluateurs desservant ${esc(place)}` : `Reviewers serving ${esc(place)}`}</h2>
${matching.map((p) => {
  const home = areasOf(p)[0];
  const theirs = mine.filter((s) => s.provider_id === p.id);
  const from = theirs.length
    ? Math.min(...theirs.map((s) => Number(s.price_cents) || Infinity)) : null;
  return `<div class="svc"><h3><a href="/providers/${esc(providerSlug(p))}${lang === "fr" ? "?lang=fr" : ""}">${esc(clean(p.display_name, 120))}</a></h3>
<p class="meta">${esc(home.city)}, ${esc(provName(home.province, lang))}${experienceText(p, lang) ? " · " + esc(experienceText(p, lang)) : ""}${ratingText(p, lang) ? " · " + esc(ratingText(p, lang)) : ""}</p>
${credentialsOf(p).length ? `<p class="meta">${esc(credentialsOf(p).join(" · "))}</p>` : ""}
${theirs.length ? `<ul>${theirs.map((s) =>
  `<li><a href="/services/${esc(serviceSlugOf(s, providers, services))}${lang === "fr" ? "?lang=fr" : ""}">${esc(clean(s.title, 140))}</a> — <span class="price">${esc(priceLabel(s, p, lang))}</span>${duration(s.duration_min, lang) ? ` <span class="meta">· ${esc(duration(s.duration_min, lang))}</span>` : ""}</li>`).join("")}</ul>`
  : `<p>${lang === "fr" ? "Aucun service réservable inscrit pour le moment." : "No bookable services listed right now."}</p>`}
${from && Number.isFinite(from) ? `<p class="meta">${lang === "fr" ? "Services à partir de" : "Services from"} ${esc(money(from, lang))}</p>` : ""}
</div>`; }).join("")}
<h2>${lang === "fr" ? `Réserver une évaluation de vol à ${esc(place)}` : `Booking a flight review in ${esc(place)}`}</h2>
<p>${lang === "fr"
  ? "Choisissez un évaluateur, une date et une heure de début. Le paiement est conservé en fiducie jusqu’à ce que l’évaluateur soumette les détails d’achèvement, et le lieu de rencontre exact est confirmé après la réservation."
  : "Choose a reviewer, date and start time. Payment is held in escrow until the reviewer submits the completion details, and exact meeting details are confirmed after booking."}</p>
<h2>${lang === "fr" ? "Autres provinces" : "Other provinces"}</h2>
<div class="pills">${covered.filter((pc) => pc !== code).map((pc) =>
  `<a href="/flight-reviewers/${esc(pc.toLowerCase())}${lang === "fr" ? "?lang=fr" : ""}">${esc(provName(pc, lang))}</a>`).join("")}</div>
${exploreBlock(lang)}
</div>`;
  };
  const placeEn = citySlug ? `${cityName}, ${provName(code, "en")}` : provName(code, "en");
  const placeFr = citySlug ? `${cityName}, ${provName(code, "fr")}` : provName(code, "fr");
  return {
    status: 200, noindex: !indexable, path,
    html: renderPage({
      path, noindex: !indexable,
      titleEn: matching.length
        ? `Flight Reviewers in ${placeEn} | Drone Map Canada`
        : `Flight Reviewers in ${placeEn} — Join the Waitlist | Drone Map Canada`,
      titleFr: matching.length
        ? `Évaluateurs de vol à ${placeFr} | Drone Map Canada`
        : `Évaluateurs de vol à ${placeFr} | Drone Map Canada`,
      descEn: matching.length
        ? `Book verified Transport Canada flight reviewers and RPAS training in ${placeEn}. Compare ${matching.length} reviewer${matching.length === 1 ? "" : "s"}, services, prices and availability; guest booking available.`
        : `No verified flight reviewers are listed in ${placeEn} yet. Browse Drone Map Canada’s Canada-wide map or join as a reviewer to serve this area.`,
      descFr: matching.length
        ? `Réservez des évaluateurs de vol et de la formation RPAS vérifiés à ${placeFr}. Comparez les services, les prix et les disponibilités; réservation comme invité offerte.`
        : `Aucun évaluateur de vol vérifié n’est encore inscrit à ${placeFr}. Parcourez la carte partout au Canada ou inscrivez-vous comme évaluateur.`,
      bodyEn: body("en"), bodyFr: body("fr"),
      keywordsEn: `flight reviewers ${placeEn}, drone flight review ${placeEn}, RPAS training ${placeEn}, Advanced flight review, Level 1 Complex, ROC-A exam`,
      keywordsFr: `évaluateurs de vol ${placeFr}, évaluation de vol drone ${placeFr}, formation RPAS ${placeFr}, opérations avancées, niveau 1 complexe, examen ROC-A`,
      jsonld: { "@context": "https://schema.org", "@graph": [
        { "@type": "WebPage", "@id": SITE + path + "#webpage",
          url: SITE + path, inLanguage: ["en-CA", "fr-CA"],
          isPartOf: { "@id": SITE + "/#website" } },
        { "@type": "Service",
          name: "Flight reviewers in " + placeEn,
          provider: { "@type": "Organization", name: "Drone Map Canada",
            url: SITE + "/" },
          areaServed: citySlug
            ? { "@type": "City", name: cityName + ", " + code }
            : { "@type": "AdministrativeArea", name: provName(code, "en") },
          url: SITE + path },
        { "@type": "ItemList",
          itemListElement: matching.map((p, i) => ({
            "@type": "ListItem", position: i + 1,
            name: clean(p.display_name, 120),
            url: SITE + "/providers/" + providerSlug(p) })) },
        breadcrumb([["Drone Map Canada", "/"],
          ["Flight reviewers", "/flight-reviewers"],
          ...(citySlug ? [[provName(code, "en"),
            "/flight-reviewers/" + code.toLowerCase()]] : []),
          [placeEn, path]]),
        faqLd([["Do I need an account to book a flight review?",
          "No. You can book as a guest with your name and email. Creating an account is optional."],
          ["Is Drone Map Canada part of Transport Canada?",
          DISCLAIMER.en]]),
      ] },
    }),
  };
}

export function pilotPage(pilot) {
  const path = "/hire-a-pilot/" + pilot.slug;
  const services = (pilot.services || []).filter((s) => s.active !== false);
  const body = (lang) => {
    const place = `${clean(pilot.city, 80)}, ${provName(pilot.province, lang)}`;
    return `<p class="crumbs"><a href="${lang === "fr" ? "/?lang=fr" : "/"}">${lang === "fr" ? "Accueil" : "Home"}</a> / <a href="/hire-a-pilot${lang === "fr" ? "?lang=fr" : ""}">${lang === "fr" ? "Embaucher un pilote" : "Hire a Pilot"}</a> / ${esc(clean(pilot.name, 120))}</p>
<p class="eyebrow">${lang === "fr" ? "Pilote de drone à embaucher" : "Drone pilot for hire"}</p>
${isHttps(pilot.photoUrl) ? `<img class="avatar" src="${esc(pilot.photoUrl)}" alt="${esc(clean(pilot.name, 120))}">` : ""}
<h1>${esc(clean(pilot.name, 120))}</h1>
<p class="intro">${esc([clean(pilot.businessName, 120), place].filter(Boolean).join(" · "))}</p>
<p class="meta">${esc([pilot.experienceYears
  ? (lang === "fr" ? `${pilot.experienceYears} ans d’expérience` : `${pilot.experienceYears} years of experience`) : "",
  clean(pilot.credentials, 160),
  pilot.insuranceStatus ? (lang === "fr" ? "Assurance : " : "Insurance: ") + clean(pilot.insuranceStatus, 80) : "",
  (pilot.languages || []).length ? (lang === "fr" ? "Langues : " : "Languages: ") + pilot.languages.join(", ") : ""]
  .filter(Boolean).join(" · "))}</p>
<div class="cta-row"><a class="btn" href="${esc(path)}?app=1${lang === "fr" ? "&lang=fr" : ""}">${lang === "fr" ? "Demander une soumission" : "Request a quote"}</a><a class="btn ghost" href="/hire-a-pilot${lang === "fr" ? "?lang=fr" : ""}">${lang === "fr" ? "Parcourir les pilotes" : "Browse pilots"}</a></div>
<div class="card">
${clean(pilot.bio, 1600) ? `<h2>${lang === "fr" ? "À propos" : "About"}</h2><p>${esc(clean(pilot.bio, 1600))}</p>` : ""}
${clean(pilot.aircraft, 400) ? `<h2>${lang === "fr" ? "Aéronefs" : "Aircraft"}</h2><p>${esc(clean(pilot.aircraft, 400))}</p>` : ""}
<h2>${lang === "fr" ? "Services" : "Services"}</h2>
${services.length ? services.map((s) => `<div class="svc">
${isHttps(s.photoUrl) ? `<img class="avatar" src="${esc(s.photoUrl)}" alt="${esc(clean(s.title, 140))}" loading="lazy">` : ""}
<h3>${esc(clean(s.title, 140))}</h3>
<p><span class="price">${esc(money(s.priceCents, lang) || (lang === "fr" ? "Sur soumission" : "Quote-based"))}${s.priceUnit === "hour" ? (lang === "fr" ? "/h" : "/hr") : s.priceUnit === "day" ? (lang === "fr" ? "/jour" : "/day") : ""}</span></p>
${clean(s.description, 800) ? `<p>${esc(clean(s.description, 800))}</p>` : ""}
</div>`).join("")
  : `<p>${lang === "fr" ? "Aucun service inscrit pour le moment. Vous pouvez quand même demander une soumission." : "No services listed yet. You can still request a quote."}</p>`}
<h2>${lang === "fr" ? "Comment ça fonctionne" : "How it works"}</h2>
<p>${lang === "fr"
  ? "Embaucher un pilote est un réseau distinct, fondé sur les soumissions : aucun paiement n’est pris sur la plateforme pour le travail de pilote, et les évaluations de vol et la formation ne sont pas offertes ici. Convenez de la portée, de la date et des livrables par écrit avant le début du travail, et vérifiez le certificat, l’enregistrement et l’assurance du pilote."
  : "Hire a Pilot is a separate, quote-based network: no platform payment is taken for pilot work, and flight reviews and training are not offered here. Agree scope, date and deliverables in writing before work begins, and check the pilot’s certificate, registration and insurance."}</p>
${clean(pilot.availabilityNote, 400) ? `<p>${esc(clean(pilot.availabilityNote, 400))}</p>` : ""}
${exploreBlock(lang)}
</div>`;
  };
  const thin = !pilotIndexable(pilot);
  return {
    status: 200, noindex: thin, path,
    html: renderPage({
      path, type: "profile", image: pilot.photoUrl, noindex: thin,
      titleEn: `${clean(pilot.name, 120)} — Drone Pilot for Hire in ${clean(pilot.city, 80)}, ${provName(pilot.province, "en")} | Drone Map Canada`,
      titleFr: `${clean(pilot.name, 120)} — Pilote de drone à embaucher à ${clean(pilot.city, 80)}, ${provName(pilot.province, "fr")} | Drone Map Canada`,
      descEn: clean(pilot.bio, 180) ||
        `Hire ${clean(pilot.name, 80)}, a drone pilot in ${clean(pilot.city, 80)}, ${provName(pilot.province, "en")}. Request a quote on Drone Map Canada.`,
      descFr: clean(pilot.bio, 180) ||
        `Embauchez ${clean(pilot.name, 80)}, pilote de drone à ${clean(pilot.city, 80)}, ${provName(pilot.province, "fr")}. Demandez une soumission sur Drone Map Canada.`,
      bodyEn: body("en"), bodyFr: body("fr"),
      keywordsEn: `${clean(pilot.name, 80)}, hire a drone pilot ${clean(pilot.city, 80)}, drone pilot for hire ${provName(pilot.province, "en")}, aerial photography, drone inspection Canada`,
      keywordsFr: `${clean(pilot.name, 80)}, embaucher un pilote de drone ${clean(pilot.city, 80)}, pilote de drone à embaucher ${provName(pilot.province, "fr")}, photographie aérienne, inspection par drone Canada`,
      jsonld: { "@context": "https://schema.org", "@graph": [
        { "@type": "WebPage", "@id": SITE + path + "#webpage",
          url: SITE + path, inLanguage: ["en-CA", "fr-CA"],
          isPartOf: { "@id": SITE + "/#website" } },
        { "@type": "ProfessionalService", name: clean(pilot.name, 120),
          url: SITE + path, description: clean(pilot.bio, 600) || undefined,
          image: isHttps(pilot.photoUrl) ? pilot.photoUrl : undefined,
          address: { "@type": "PostalAddress",
            addressLocality: clean(pilot.city, 80),
            addressRegion: provCode(pilot.province), addressCountry: "CA" },
          makesOffer: services.map((s) => ({ "@type": "Offer",
            priceCurrency: "CAD",
            price: Number(s.priceCents) / 100 || undefined,
            itemOffered: { "@type": "Service",
              name: clean(s.title, 140) } })) },
        breadcrumb([["Drone Map Canada", "/"],
          ["Hire a Pilot", "/hire-a-pilot"],
          [clean(pilot.name, 120), path]]),
      ] },
    }),
  };
}

function notFoundPage(path) {
  const body = (lang) => `<p class="eyebrow">Drone Map Canada</p>
<h1>${lang === "fr" ? "Page introuvable" : "Page not found"}</h1>
<p class="intro">${lang === "fr"
  ? "Cette fiche n’est peut-être plus publiée. Parcourez les évaluateurs vérifiés et les pilotes partout au Canada."
  : "This listing may no longer be published. Browse verified reviewers and pilots across Canada."}</p>
<div class="cta-row"><a class="btn" href="/flight-reviewers${lang === "fr" ? "?lang=fr" : ""}">${lang === "fr" ? "Évaluateurs de vol" : "Flight reviewers"}</a><a class="btn ghost" href="/hire-a-pilot${lang === "fr" ? "?lang=fr" : ""}">${lang === "fr" ? "Embaucher un pilote" : "Hire a Pilot"}</a></div>
<div class="card">${exploreBlock(lang)}</div>`;
  return { status: 404, noindex: true, path, html: renderPage({
    path, noindex: true,
    titleEn: "Page not found | Drone Map Canada",
    titleFr: "Page introuvable | Drone Map Canada",
    descEn: "This Drone Map Canada listing may no longer be published.",
    descFr: "Cette fiche Drone Map Canada n’est peut-être plus publiée.",
    bodyEn: body("en"), bodyFr: body("fr"), jsonld: null }) };
}

export async function handlePrerender(req, res) {
  const q = req.query || {};
  const kind = String(q.seo || "");
  let page = null;
  try {
    if (kind === "pilot") {
      const pilots = await visiblePilots();
      const pilot = pilots.find((p) => p.slug === String(q.slug || ""));
      page = pilot ? pilotPage(pilot)
        : notFoundPage("/hire-a-pilot/" + slugify(q.slug));
    } else {
      const { providers, services } = await loadCatalog();
      if (kind === "provider") {
        const slug = String(q.slug || "").toLowerCase();
        const p = providers.find((x) => providerSlug(x) === slug || x.id === slug);
        page = p ? providerPage(p, providers, services)
          : notFoundPage("/providers/" + slugify(slug));
      } else if (kind === "service") {
        const slug = String(q.slug || "").toLowerCase();
        const s = services.find((x) =>
          serviceSlugOf(x, providers, services) === slug || x.id === slug);
        page = (s && servicePage(s, providers, services)) ||
          notFoundPage("/services/" + slugify(slug));
      } else if (kind === "place") {
        page = placePage(q.province, q.city, providers, services) ||
          notFoundPage("/flight-reviewers/" + slugify(q.province));
      }
    }
  } catch (e) {
    console.error("prerender failed", e);
    page = null;
  }
  if (!page) page = notFoundPage("/");
  // ?app=1 deep-links from prerendered CTAs serve the SPA shell so
  // booking/contact flows keep working at the same clean URL.
  // Inject this page's self-canonical + robots into the shell head
  // server-side so the app variant never signals the homepage
  // canonical or a conflicting noindex for a public profile URL.
  if (String(q.app || "") === "1") {
    try {
      const r = await fetch(SITE + "/index.html",
        { headers: { "user-agent": "DroneMapCanada-Prerender" } });
      if (r.ok) {
        const canonical = SITE + (page.path || "/");
        const robots = page.noindex ? "noindex,follow"
          : "index,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1";
        let shell = await r.text();
        shell = shell
          .replace(/<link rel="canonical" href="[^"]*">/,
            `<link rel="canonical" href="${canonical}">`)
          .replace(/<meta name="robots" content="[^"]*">/,
            `<meta name="robots" content="${robots}">`)
          .replace(/<link rel="alternate" hreflang="en-CA" href="[^"]*">/,
            `<link rel="alternate" hreflang="en-CA" href="${canonical}">`)
          .replace(/<link rel="alternate" hreflang="fr-CA" href="[^"]*">/,
            `<link rel="alternate" hreflang="fr-CA" href="${canonical}?lang=fr">`)
          .replace(/<link rel="alternate" hreflang="x-default" href="[^"]*">/,
            `<link rel="alternate" hreflang="x-default" href="${canonical}">`)
          .replace(/<meta property="og:url" content="[^"]*">/,
            `<meta property="og:url" content="${canonical}">`);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        if (page.noindex) res.setHeader("X-Robots-Tag", "noindex, follow");
        return res.status(page.status === 404 ? 404 : 200).send(shell);
      }
    } catch (e) { console.error("app shell fetch failed", e); }
    res.setHeader("Location", "/");
    return res.status(302).send("");
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", page.status === 200
    ? "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400"
    : "public, max-age=60, s-maxage=300");
  return res.status(page.status).send(page.html);
}

function urlEntry(path, priority, changefreq) {
  const en = SITE + path;
  const fr = SITE + path + (path.includes("?") ? "&" : "?") + "lang=fr";
  return "  <url>\n    <loc>" + xmlEsc(en) + "</loc>\n" +
    '    <xhtml:link rel="alternate" hreflang="en-CA" href="' +
      xmlEsc(en) + '"/>\n' +
    '    <xhtml:link rel="alternate" hreflang="fr-CA" href="' +
      xmlEsc(fr) + '"/>\n' +
    '    <xhtml:link rel="alternate" hreflang="x-default" href="' +
      xmlEsc(en) + '"/>\n' +
    "    <changefreq>" + changefreq + "</changefreq>\n" +
    "    <priority>" + priority + "</priority>\n  </url>";
}

export async function handleSitemap(req, res) {
  const entries = [
    urlEntry("/", "1.0", "weekly"),
    urlEntry("/hire-a-pilot", "0.9", "weekly"),
    urlEntry("/flight-reviewers", "0.95", "weekly"),
    urlEntry("/book-a-flight-review", "0.95", "weekly"),
    urlEntry("/advanced-flight-review", "0.9", "weekly"),
    urlEntry("/level-1-complex-flight-review", "0.9", "weekly"),
    urlEntry("/find-a-flight-reviewer", "0.9", "weekly"),
    urlEntry("/roc-a-exam", "0.85", "weekly"),
    urlEntry("/hire-a-drone-pilot", "0.9", "weekly"),
    urlEntry("/faq", "0.7", "monthly"),
    urlEntry("/help", "0.7", "monthly"),
    urlEntry("/partnerships", "0.6", "monthly"),
    urlEntry("/link-kit", "0.6", "monthly"),
    urlEntry("/guides/hire-a-drone-pilot-cost-canada", "0.8", "monthly"),
    urlEntry("/guides/roc-a-guide-canada", "0.8", "monthly"),
    urlEntry("/guides/flight-review-checklist", "0.8", "monthly"),
    urlEntry("/guides/level-1-complex-requirements-canada", "0.8", "monthly"),
    urlEntry("/guides/how-to-get-advanced-drone-certificate-canada", "0.8", "monthly"),
    urlEntry("/guides", "0.8", "monthly"),
    urlEntry("/register", "0.5", "monthly"),
    urlEntry("/privacy", "0.4", "monthly"),
    urlEntry("/terms", "0.4", "monthly"),
  ];
  try {
    const { providers, services } = await loadCatalog();
    for (const p of providers)
      if (providerIndexable(p, services))
        entries.push(urlEntry("/providers/" + providerSlug(p), "0.8", "weekly"));
    const places = new Map();
    for (const p of providers) {
      for (const a of areasOf(p)) {
        if (!places.has(a.province)) places.set(a.province, new Map());
        const slug = slugify(a.city);
        if (!places.get(a.province).has(slug))
          places.get(a.province).set(slug, { based: new Set(), all: new Set() });
        const rec = places.get(a.province).get(slug);
        rec.all.add(p.id);
        if (a.primary) rec.based.add(p.id);
      }
    }
    for (const [pc, cities] of [...places.entries()].sort()) {
      entries.push(urlEntry("/flight-reviewers/" + pc.toLowerCase(), "0.75", "weekly"));
      for (const [city, rec] of [...cities.entries()].sort())
        if (city && (rec.based.size >= 1 || rec.all.size >= 2)) entries.push(urlEntry(
          "/flight-reviewers/" + pc.toLowerCase() + "/" + city, "0.7", "weekly"));
    }
    for (const s of services)
      entries.push(urlEntry(
        "/services/" + serviceSlugOf(s, providers, services), "0.8", "weekly"));
  } catch (e) {
    console.error("sitemap catalogue failed", e);
  }
  try {
    for (const p of await visiblePilots())
      if (pilotIndexable(p))
        entries.push(urlEntry("/hire-a-pilot/" + p.slug, "0.8", "weekly"));
  } catch (e) {
    console.error("sitemap pilots failed", e);
  }
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"\n' +
    '        xmlns:xhtml="http://www.w3.org/1999/xhtml">\n' +
    entries.join("\n") + "\n</urlset>\n";
  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("Cache-Control",
    "public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400");
  return res.status(200).send(xml);
}
