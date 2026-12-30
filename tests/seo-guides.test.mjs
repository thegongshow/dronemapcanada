import { readFileSync, existsSync } from "node:fs";
let n=0; const ok=(c,m)=>{if(!c)throw new Error("FAIL: "+m);n++;};
const guides=[["guides","guides.html"],["guides/how-to-get-advanced-drone-certificate-canada","guide-advanced-certificate.html"],["guides/level-1-complex-requirements-canada","guide-level-1-complex.html"],["guides/flight-review-checklist","guide-flight-review-checklist.html"],["guides/roc-a-guide-canada","guide-roc-a.html"],["guides/hire-a-drone-pilot-cost-canada","guide-hire-pilot-cost.html"]];
const vercel=JSON.parse(readFileSync("vercel.json","utf8")), sitemap=readFileSync("sitemap.xml","utf8"), seo=readFileSync("api/_seo.js","utf8"), index=readFileSync("index.html","utf8"), robots=readFileSync("robots.txt","utf8");
for(const [slug,file] of guides){
  ok(existsSync(file),file+" exists"); const h=readFileSync(file,"utf8"), url="https://www.dronemapcanada.ca/"+slug;
  ok(h.includes(`<link rel="canonical" href="${url}">`),slug+" canonical");
  ok(h.includes(`hreflang="fr-CA" href="${url}?lang=fr"`),slug+" fr hreflang");
  ok(/<meta name="keywords" content="[^"]{40,}">/.test(h),slug+" keywords");
  ok(h.includes('property="og:title"')&&h.includes('name="twitter:card"'),slug+" og/twitter");
  ok(h.includes('id="seo-en"')&&h.includes('id="seo-fr"'),slug+" EN+FR");
  ok(h.includes("not affiliated with, endorsed by, or approved by Transport Canada"),slug+" disclaimer");
  ok(h.includes('href="/flight-reviewers/bc"')&&h.includes('href="/guides"'),slug+" internal links");
  ok(h.includes("Build 2026-12-30a"),slug+" build");
  const ld=JSON.parse(h.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  ok(ld["@graph"].some(x=>x["@type"]==="FAQPage"),slug+" FAQ schema");
  ok(ld["@graph"].some(x=>x["@type"]==="Article"),slug+" Article schema");
  ok(vercel.rewrites.some(r=>r.source==="/"+slug&&r.destination==="/"+file),slug+" rewrite");
  ok(sitemap.includes(`<loc>${url}</loc>`),slug+" static sitemap");
  ok(seo.includes(`urlEntry("/${slug}"`),slug+" dynamic sitemap");
}
ok(index.includes('href="/guides"'),"homepage footer guides link");
ok(seo.includes('"/guides"')&&seo.includes("Flight review checklist"),"prerender explore guides links");
ok(robots.includes("Allow: /guides"),"robots guides");
ok(!readFileSync("guide-hire-pilot-cost.html","utf8").match(/\$\d/),"no invented prices");
console.log(`seo-guides: ${n} checks passed`);
