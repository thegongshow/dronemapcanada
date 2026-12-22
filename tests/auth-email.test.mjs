// Auth-email audit simulations (Build 2026-12-21d): signup / resend /
// reset / invite / Google redirects, EN+FR, canonical origin.
// Code + docs only — no live email, account, or dashboard is touched.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { siteUrl } from "../api/_lib.js";
import { inviteEmail, providerInviteEmail, withLangFr }
  from "../api/_email.js";

const root = new URL("..", import.meta.url).pathname;
const read = (f) => readFileSync(root + f, "utf8");
const html = read("index.html");
const acceptInvite = read("api/accept-invite.js");
const audit = read("AUTH_EMAIL_AUDIT_2026-12-21.md");
let n = 0;
const check = (name, fn) => { fn(); n++; console.log("ok -", name); };

// ---------- canonical siteUrl ----------
check("siteUrl canonicalizes apex/http/trailing slash to www", () => {
  for (const v of ["https://dronemapcanada.ca", "http://dronemapcanada.ca",
    "https://www.dronemapcanada.ca/", "https://dronemapcanada.ca///"]) {
    process.env.SITE_URL = v;
    assert.equal(siteUrl(), "https://www.dronemapcanada.ca", v);
  }
});
check("siteUrl falls back to www and preserves preview origin", () => {
  delete process.env.SITE_URL;
  assert.equal(siteUrl(), "https://www.dronemapcanada.ca");
  process.env.SITE_URL = "https://dronemapcanada.vercel.app/";
  assert.equal(siteUrl(), "https://dronemapcanada.vercel.app");
  process.env.SITE_URL = "https://www.dronemapcanada.ca";
});

// ---------- invite email EN/FR + customer labelling ----------
check("customer invite is not a pilot invite, FR link lands French", () => {
  const url = "https://www.dronemapcanada.ca/register?invite_token=tok123";
  const m = inviteEmail({ name: "Sam", role: "candidate", url });
  assert.match(m.subject, /customer invite/);
  assert.doesNotMatch(m.subject, /pilot invite/);
  assert.match(m.html, /rôle : <strong>client<\/strong>/);
  assert.ok(m.html.includes(`href="${url}"`), "EN button unchanged");
  assert.ok(m.html.includes(`href="${url}&amp;lang=fr"`)
    || m.html.includes(`href="${url}&lang=fr"`), "FR button lang=fr");
  assert.ok(m.text.includes(url + " "), "EN text url");
  assert.ok(m.text.includes(url + "&lang=fr"), "FR text url");
  assert.equal(m.listUnsubscribe, true);
});
check("reviewer invite keeps reviewer label + FR link", () => {
  const url = "https://www.dronemapcanada.ca/login";
  const m = inviteEmail({ name: "Sam", role: "provider", url,
    existing: true });
  assert.match(m.subject, /reviewer invite/);
  assert.ok(m.html.includes("https://www.dronemapcanada.ca/login?lang=fr"));
});
check("provider invite FR button/text carry lang=fr", () => {
  const url = "https://www.dronemapcanada.ca/register?invite_token=tok123";
  const m = providerInviteEmail({ name: "Sam", companyName: "Sam Air",
    city: "Kelowna", province: "BC", url });
  assert.ok(m.html.includes(url + "&amp;lang=fr")
    || m.html.includes(url + "&lang=fr"));
  assert.ok(m.text.includes(url + "&lang=fr"));
  assert.equal(withLangFr(url + "&lang=fr"), url + "&lang=fr");
});

// ---------- front-end auth redirects ----------
check("auth redirects canonical www with join + lang carried", () => {
  assert.match(html, /const authEmailRedirect=\(path,params=\{\}\)/);
  assert.match(html, /"https:\/\/www\.dronemapcanada\.ca"\+path/);
  assert.match(html, /q\.set\("join",params\.join\)/);
  assert.match(html, /authLanguage\(\)==="fr"\)q\.set\("lang","fr"\)/);
  // No auth call may redirect to the current page / origin any more.
  assert.doesNotMatch(html, /emailRedirectTo:authEmailRedirect\(location\.pathname\)/);
  assert.doesNotMatch(html, /redirectTo:location\.origin\+location\.pathname/);
});
check("signup/resend/reset/Google all use the canonical helper", () => {
  assert.match(html, /sb\.auth\.resend\(\{type:"signup",email,\s*\n?\s*options:\{emailRedirectTo:authEmailRedirect\("\/login"/);
  assert.match(html, /resetPasswordForEmail\(email,\{redirectTo:authEmailRedirect\("\/reset-password"\)\}\)/);
  assert.match(html, /signInWithOAuth\(\{provider:"google",\s*\n?\s*options:\{redirectTo:authEmailRedirect\(location\.pathname/);
  assert.equal((html.match(/emailRedirectTo:authEmailRedirect\("\/login"/g) || []).length, 3,
    "resend + register signup + guest signup");
});
check("signup stores language metadata for Supabase templates", () => {
  assert.match(html, /data:\{display_name:\$\("#aName"\)\.value\.trim\(\),language:authLanguage\(\)\}/);
  assert.match(html, /data:\{display_name:guestName,language:authLanguage\(\)\}/);
  assert.match(acceptInvite, /language: lang === "fr" \? "fr" : "en"/);
});
check("callback join intent lands reviewer/pilot, never assigns role", () => {
  assert.match(html, /joinIntent==="reviewer"\?"onboarding":"hire-a-pilot\/profile"/);
  assert.match(html, /sbProfile\.role==="candidate"/);
});

// ---------- expired links + reset form ----------
check("expired recovery link goes to forgot, not a dead reset form", () => {
  assert.match(html, /This password reset link has expired or was already used\. Request a new reset link\./);
  assert.match(html, /navigateTo\(wasReset\?"\/forgot-password":"\/login"\)/);
  assert.match(html, /mode==="reset"&&SB_LIVE&&SB_READY&&!sbUser/);
  assert.doesNotMatch(html, /if\(recovery\)\{history\.replaceState\(null,"","\/reset-password"\);render\(\);return;\}/,
    "recovery must not skip onAuthStateChange registration");
});
check("reset/register password fields are new-password + minlength", () => {
  assert.match(html, /mode==='register'\|\|mode==='reset'\?'new-password':'current-password'/);
  assert.match(html, /minlength="6"/);
});

// ---------- EN/FR labels + server messages ----------
check("candidate invite labelled customer in UI, FR strings present", () => {
  assert.match(html, /candidate:"Customer"/);
  assert.doesNotMatch(html, /candidate:"Pilot"/);
  assert.match(html, /inviteRole==="provider"\?"reviewer":inviteRole==="pilot"\?"pilot offering services":"customer"/);
  for (const fr of ["Ce lien de réinitialisation du mot de passe a expiré",
    "Courriel confirmé — connectez-vous pour continuer",
    "Ce lien d’invitation a expiré"]) assert.ok(html.includes(fr), fr);
});
check("message_fr is returned by accept-invite and preferred in FR UI", () => {
  assert.ok((acceptInvite.match(/message_fr/g) || []).length >= 4);
  for (const fr of ["Ce lien d'invitation a expiré",
    "Connectez-vous d'abord", "Choisissez un mot de passe"])
    assert.ok(acceptInvite.includes(fr), fr);
  assert.match(html, /LANG==="fr"&&j\.message_fr/);
  assert.match(html, /authLanguage\(\)==="fr"&&j\.message_fr/);
});

// ---------- dashboard/DNS checklist stays documented ----------
check("audit doc covers allowlist, SMTP, Google, SPF/DKIM/DMARC", () => {
  for (const s of ["https://www.dronemapcanada.ca/login\\?join=reviewer&lang=fr",
    "https://www.dronemapcanada.ca/reset-password\\?lang=fr",
    "smtp.resend.com", "hello@dronemapcanada.ca",
    "{{ .ConfirmationURL }}", "{{ .Data.language }}",
    "Authorized JavaScript origins", "auth/v1/callback",
    "send` subdomain", "Do not add Resend to the root SPF",
    "v=DMARC1; p=none; rua=mailto:dmarc@dronemapcanada.ca",
    "aspf=s", "Authentication-Results", "dmarc=pass"])
    assert.ok(audit.includes(s), s);
});

console.log(`auth-email: ${n} checks passed`);
