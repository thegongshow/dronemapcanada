// Dynamic sitemap (SEO, 2026-12-20). Folded into the existing
// /api/create-checkout function (Vercel functions are 12/12) and
// reached via the /sitemap-dynamic.xml rewrite in vercel.json.
// Lists only public, indexable pages: core pages plus verified
// reviewer profiles, their active services, and visible Hire a
// Pilot profiles (same visibility rules as the public directory).
import { db } from "./_lib.js";
import { pilotPublic } from "./_pilots.js";

const SITE = "https://www.dronemapcanada.ca";
const slugify = (v) => String(v || "").normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const xmlEsc = (s) => String(s).replace(/[<>&'"]/g,
  (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;",
            "'": "&apos;", '"': "&quot;" }[c]));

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

async function visiblePilots() {
  let payload = null;
  const fakeRes = {
    status() { return this; },
    json(body) { payload = body; return this; },
  };
  try { await pilotPublic({ body: {} }, fakeRes); } catch { /* core only */ }
  return (payload?.pilots || []).filter((p) => p.slug);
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
    urlEntry("/register", "0.5", "monthly"),
    urlEntry("/privacy", "0.4", "monthly"),
    urlEntry("/terms", "0.4", "monthly"),
  ];
  try {
    const providers = await db(
      "provider_profiles?select=id,display_name,city,province,service_areas,verified,suspended" +
      "&order=created_at&limit=1000");
    const pub = (providers || []).filter((p) => p.verified && !p.suspended);
    const byId = new Map(pub.map((p) => [p.id, p]));
    for (const p of pub) {
      const slug = slugify((p.display_name || "reviewer") + " " +
        (p.city || "")) || p.id;
      entries.push(urlEntry("/providers/" + slug, "0.8", "weekly"));
    }
    const places = new Map();
    for (const p of pub) {
      const addPlace = (city, province) => {
        const pc = String(province || "").toUpperCase();
        if (!pc) return;
        if (!places.has(pc)) places.set(pc, new Map());
        if (city) {
          const slug = slugify(city);
          if (!places.get(pc).has(slug)) places.get(pc).set(slug, {based:new Set(), all:new Set()});
          const rec = places.get(pc).get(slug);
          rec.all.add(p.id);
          if (province === p.province && slugify(p.city) === slug) rec.based.add(p.id);
        }
      };
      addPlace(p.city, p.province);
      for (const a of (Array.isArray(p.service_areas) ? p.service_areas : []))
        addPlace(a.city, a.province);
    }
    for (const [pc, cities] of [...places.entries()].sort()) {
      entries.push(urlEntry("/flight-reviewers/" + pc.toLowerCase(), "0.75", "weekly"));
      for (const [city, rec] of [...cities.entries()].sort())
        if (city && (rec.based.size >= 1 || rec.all.size >= 2)) entries.push(urlEntry(
          "/flight-reviewers/" + pc.toLowerCase() + "/" + city, "0.7", "weekly"));
    }
    const services = await db(
      "services?select=id,provider_id,title,city,is_active,created_at" +
      "&order=created_at&limit=2000");
    const active = (services || [])
      .filter((s) => s.is_active !== false && byId.has(s.provider_id));
    const baseOf = (s) => slugify((s.title || "service") + " " +
      (byId.get(s.provider_id)?.display_name || "") + " " +
      (s.city || "")) || s.id;
    for (const s of active) {
      const base = baseOf(s);
      const dup = active.filter((x) => baseOf(x) === base);
      const slug = dup.length > 1
        ? base + "-" + (dup.indexOf(s) + 1) : base;
      entries.push(urlEntry("/services/" + slug, "0.8", "weekly"));
    }
  } catch (e) {
    console.error("sitemap catalogue failed", e);
  }
  try {
    for (const p of await visiblePilots())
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
