// Transactional email for Drone Map Canada via Resend.
// Every email is fully bilingual: English first, then Canadian French,
// since no language preference is stored for recipients.
// Env: RESEND_API_KEY, EMAIL_FROM (default below), SITE_URL.
// Graceful no-op when RESEND_API_KEY is unset — callers never fail on email.
import crypto from "node:crypto";
import { db, env, siteUrl } from "./_lib.js";
import { splitBaseCents, platformFeeOf, splitBooking } from "./_fees.js";

const TEAL = "#12355b", SIGNAL = "#0284c7", BG = "#0b1b2e",
  INK = "#10233a", MUTED = "#526a80", BORDER = "#d5e2ee";

export const emailConfigured = () => Boolean(env("RESEND_API_KEY"));
const from = () => env("EMAIL_FROM") || "Drone Map Canada <hello@dronemapcanada.ca>";
const replyTo = () => env("EMAIL_REPLY_TO") || "admin@dronemapcanada.ca";
export const money = (cents) =>
  `$${((cents || 0) / 100).toFixed(2)} CAD`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function layout(title, bodyHtml, titleFr, bodyHtmlFr) {
  return `<!doctype html><html lang="en-CA"><body style="margin:0;background:${BG};font-family:'Public Sans',Arial,sans-serif;color:${INK}">
<div style="max-width:600px;margin:0 auto;padding:32px 20px">
  <div style="background:${TEAL};border-radius:20px 20px 0 0;padding:28px 32px">
    <img src="${siteUrl()}/logo.png?v=20261220as" alt="Drone Map Canada" width="48" height="48" style="display:inline-block;vertical-align:middle;border-radius:10px">
    <span style="color:#fff;font-weight:800;font-size:22px;margin-left:10px">Drone Map Canada</span>
    <div style="color:#bae6fd;font-size:13px;margin-top:6px">Drone flight reviews &amp; RPAS training / Revues de vol de drone et formation sur les SATP</div>
  </div>
  <div style="background:#fff;border:1px solid ${BORDER};border-top:none;border-radius:0 0 20px 20px;padding:32px">
    <div lang="en-CA">
    <h1 style="margin:0 0 16px;font-size:24px;line-height:1.2">${esc(title)}</h1>
    ${bodyHtml}
    </div>
    ${bodyHtmlFr ? `<hr style="border:none;border-top:2px solid ${BORDER};margin:36px 0 24px">
    <div lang="fr-CA">
    <p style="color:${MUTED};font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin:0 0 8px">Français</p>
    <h2 style="margin:0 0 16px;font-size:24px;line-height:1.2">${esc(titleFr)}</h2>
    ${bodyHtmlFr}
    </div>` : ""}
  </div>
  <p style="color:${MUTED};font-size:12px;text-align:center;margin:20px 0 0">
    Drone Map Canada · <a href="${siteUrl()}" style="color:${TEAL}">dronemapcanada.ca</a><br>
    ${env("CASL_POSTAL_ADDRESS") ? `${esc(env("CASL_POSTAL_ADDRESS"))}<br>` : ""}
    <span lang="en-CA">Payments are held through Stripe/platform until your review is completed.</span><br>
    <span lang="fr-CA">Les paiements sont conservés par Stripe/la plateforme jusqu'à la fin de votre revue.</span><br>
    <span lang="en-CA">Drone Map Canada is a private marketplace. It is not Transport Canada and is not affiliated with, endorsed by, or approved by Transport Canada.</span><br>
    <span lang="fr-CA">Drone Map Canada est une place de marché privée. Ce n'est pas Transports Canada et elle n'est ni affiliée à Transports Canada, ni approuvée ou cautionnée par celui-ci.</span><br>
    <span lang="en-CA">Questions? Reply to this email or write to admin@dronemapcanada.ca.</span><br>
    <span lang="fr-CA">Des questions? Répondez à ce courriel ou écrivez à admin@dronemapcanada.ca.</span>
  </p>
</div></body></html>`;
}
const btn = (label, path) =>
  `<p style="margin:24px 0"><a href="${siteUrl()}${path}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px;display:inline-block">${esc(label)}</a></p>`;
// French half of a bilingual email must land on the French site even
// on a fresh device with no stored language preference.
export const withLangFr = (url) => {
  const u = String(url || "");
  if (!u || /[?&]lang=/.test(u)) return u;
  return u + (u.includes("?") ? "&" : "?") + "lang=fr";
};
const rows = (pairs) =>
  `<table style="width:100%;border-collapse:collapse;margin:16px 0">${pairs
    .map(([k, v]) => `<tr><td style="padding:8px 0;border-bottom:1px solid ${BORDER};color:${MUTED}">${esc(k)}</td><td style="padding:8px 0;border-bottom:1px solid ${BORDER};text-align:right;font-weight:600">${esc(v)}</td></tr>`)
    .join("")}</table>`;

const unsubscribeSecret = () =>
  env("EMAIL_UNSUBSCRIBE_SECRET") || env("CRON_SECRET") ||
  env("SUPABASE_SERVICE_ROLE_KEY");
export function unsubscribeToken(email) {
  return crypto.createHmac("sha256", unsubscribeSecret())
    .update(String(email || "").trim().toLowerCase()).digest("hex");
}
export function verifyUnsubscribeToken(email, token) {
  const expected = unsubscribeToken(email);
  const given = String(token || "");
  return given.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
export const unsubscribeUrl = (email) =>
  `${siteUrl()}/unsubscribe?email=${encodeURIComponent(String(email).trim().toLowerCase())}` +
  `&token=${unsubscribeToken(email)}`;
const unsubscribeOneClickUrl = (email) =>
  `${siteUrl()}/api/claim-provider?action=email_unsubscribe` +
  `&email=${encodeURIComponent(String(email).trim().toLowerCase())}` +
  `&token=${unsubscribeToken(email)}`;

// Low-level send with durable outbox + retry for critical mail.
// Callers pass a deterministic idempotencyKey (booking/payout/event +
// audience); that key is both the Resend Idempotency-Key and the
// email_outbox primary key, so a duplicate webhook/cron retry cannot
// send the same receipt/alert twice, and a Resend failure is retried
// in-process, then by the daily cron (processEmailOutbox) until sent.
// Pre-migration (no email_outbox table) it degrades to in-process
// retry only. Returns {sent} / {skipped} — never throws.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function deliverOnce({ to, subject, html, text, attachments,
  listUnsubscribe, idempotencyKey, replyToOverride }) {
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env("RESEND_API_KEY")}`,
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": String(idempotencyKey).slice(0, 256) } : {}),
    },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ from: from(), to: [to], reply_to: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(replyToOverride || "")) ? String(replyToOverride).trim().toLowerCase() : replyTo(), subject, html, text,
      ...(listUnsubscribe ? { headers: {
        "List-Unsubscribe": `<${unsubscribeOneClickUrl(to)}>, <mailto:admin@dronemapcanada.ca?subject=Unsubscribe>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } } : {}),
      ...(attachments?.length ? { attachments } : {}) }),
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => "");
    console.error("resend", r.status, detail);
    return { sent: false, error: r.status, retryable: r.status === 429 || r.status >= 500 };
  }
  const data = await r.json().catch(() => ({}));
  return { sent: true, id: data.id };
}

async function deliverWithRetry(mail, attempts = 3) {
  let last = { sent: false, error: "not_attempted" };
  for (let i = 0; i < attempts; i++) {
    try { last = await deliverOnce(mail); }
    catch (e) {
      console.error("resend", e);
      last = { sent: false, error: String(e), retryable: true };
    }
    if (last.sent || last.retryable === false) return last;
    if (i < attempts - 1) await sleep(400 * (i + 1) * (i + 1));
  }
  return last;
}

export async function sendEmail({ to, subject, html, text, attachments, listUnsubscribe, idempotencyKey, replyToOverride }) {
  if (!emailConfigured() || !to) return { sent: false, skipped: "not_configured" };
  try {
    if (listUnsubscribe) {
      try {
        const rows = await db(
          `email_suppressions?email=eq.${encodeURIComponent(String(to).trim().toLowerCase())}&select=email`);
        if (rows?.length) return { sent: false, skipped: "suppressed" };
      } catch (e) {
        console.error("email suppression check unavailable", e.message);
      }
      const url = unsubscribeUrl(to);
      if (html && !html.includes("/unsubscribe?"))
        html = html.replace("</body>",
          `<p style="color:${MUTED};font-size:12px;text-align:center">` +
          `<a href="${url}" style="color:${TEAL}">Unsubscribe from invitation and reminder emails</a> / ` +
          `<a href="${url}" style="color:${TEAL}">Se désabonner des courriels d’invitation et de rappel</a></p></body>`);
      if (text && !text.includes("/unsubscribe?"))
        text += `\n\nUnsubscribe from invitation and reminder emails / Se désabonner des courriels d’invitation et de rappel: ${url}`;
    }
    const mail = { to, subject, html, text, attachments,
      listUnsubscribe: Boolean(listUnsubscribe), idempotencyKey,
      replyToOverride };
    const key = idempotencyKey ? String(idempotencyKey).slice(0, 256) : null;
    let outbox = false;
    if (key) {
      try {
        const inserted = await db("email_outbox", { method: "POST",
          prefer: "resolution=ignore-duplicates,return=representation",
          body: { id: key, recipient: to, subject,
            payload: mail, status: "pending", attempts: 0,
            next_retry_at: new Date().toISOString() } });
        outbox = true;
        if (!inserted?.length) {
          const [row] = await db(
            `email_outbox?id=eq.${encodeURIComponent(key)}&select=status,attempts`);
          if (!row) outbox = false; // lookup race/mock: Resend key still dedupes
          else if (row?.status === "sent")
            return { sent: true, duplicate: true };
          else if (row?.status === "sending")
            return { sent: false, skipped: "already_sending" };
          // pending/failed: claim it for this attempt.
          const claimed = !outbox ? [row] : await db(
            `email_outbox?id=eq.${encodeURIComponent(key)}&status=in.(pending,failed)`,
            { method: "PATCH", prefer: "return=representation",
              body: { status: "sending",
                attempts: Number(row?.attempts || 0) + 1,
                updated_at: new Date().toISOString() } });
          if (!claimed?.length)
            return { sent: false, skipped: "already_sending" };
        } else {
          await db(`email_outbox?id=eq.${encodeURIComponent(key)}`,
            { method: "PATCH",
              body: { status: "sending", attempts: 1,
                updated_at: new Date().toISOString() } }).catch(() => {});
        }
      } catch (e) {
        // Pre-migration table absent: in-process retry still applies;
        // run 2026-12-21-stripe-hardening.sql for durable retry.
        console.error("email outbox unavailable", e.message);
        outbox = false;
      }
    }
    const result = await deliverWithRetry(mail);
    if (outbox && key) {
      const now = Date.now();
      await db(`email_outbox?id=eq.${encodeURIComponent(key)}`,
        { method: "PATCH",
          body: result.sent
            ? { status: "sent", sent_at: new Date(now).toISOString(),
                last_error: null, updated_at: new Date(now).toISOString() }
            : { status: "failed",
                last_error: String(result.error || "send_failed").slice(0, 500),
                // Backoff for cron: 15m, 1h, 6h, then daily.
                next_retry_at: new Date(now + 15 * 60 * 1000).toISOString(),
                updated_at: new Date(now).toISOString() } })
        .catch((e) => console.error("email outbox update failed", e.message));
    }
    return result;
  } catch (e) {
    console.error("resend", e);
    return { sent: false, error: String(e) };
  }
}

// Daily-cron retry of failed/pending critical email (receipts, payout
// and dispute alerts). Bounded; rows older than 14 days or with 12+
// attempts are left failed for manual review instead of looping.
export async function processEmailOutbox(limit = 25) {
  if (!emailConfigured()) return { skipped: "not_configured" };
  let rows;
  try {
    rows = await db(
      `email_outbox?status=in.(pending,failed)&attempts=lt.12` +
      `&next_retry_at=lte.${encodeURIComponent(new Date().toISOString())}` +
      `&select=*&order=next_retry_at.asc&limit=${Math.min(50, limit)}`);
  } catch (e) {
    console.warn("email outbox retry unavailable", e.message);
    return { skipped: "outbox_unavailable" };
  }
  const results = [];
  for (const row of rows || []) {
    const claimed = await db(
      `email_outbox?id=eq.${encodeURIComponent(row.id)}&status=in.(pending,failed)`,
      { method: "PATCH", prefer: "return=representation",
        body: { status: "sending", attempts: Number(row.attempts || 0) + 1,
          updated_at: new Date().toISOString() } }).catch(() => []);
    if (!claimed?.length) continue;
    const result = await deliverWithRetry(row.payload || {}, 2);
    const attempts = Number(row.attempts || 0) + 1;
    const backoffMs = Math.min(24 * 3600 * 1000,
      15 * 60 * 1000 * Math.pow(4, Math.min(4, attempts - 1)));
    await db(`email_outbox?id=eq.${encodeURIComponent(row.id)}`,
      { method: "PATCH",
        body: result.sent
          ? { status: "sent", sent_at: new Date().toISOString(),
              last_error: null, updated_at: new Date().toISOString() }
          : { status: "failed",
              last_error: String(result.error || "send_failed").slice(0, 500),
              next_retry_at: new Date(Date.now() + backoffMs).toISOString(),
              updated_at: new Date().toISOString() } }).catch(() => {});
    results.push({ id: row.id, sent: Boolean(result.sent), attempts });
  }
  return { processed: results.length, results };
}

export function welcomeProviderEmail({ name, city, province }) {
  // One merged welcome + payout email (was two back-to-back):
  // the guided checklist in My Dashboard tracks these same steps.
  const subject = "Welcome to Drone Map Canada — 3 steps left / Bienvenue à Drone Map Canada — plus que 3 étapes";
  const html = layout("Welcome aboard" + (name ? `, ${name}` : ""), `
    <p>Your reviewer profile${city ? ` in ${esc(city)}, ${esc(province || "")}` : ""} is set up on Drone Map Canada.
    Pilots across Canada can now find you on the map, book a time, and pay securely — funds are held in escrow and released to you after the session is completed.</p>
    <p><strong>Three steps left</strong> — your My Dashboard checklist walks you through each one, and you can leave and come back any time:</p>
    <ol style="line-height:1.7">
      <li><strong>Certificate:</strong> add your pilot certificate number and PDF in Mon tableau de bord → Profile (private — only you and the platform admin can see it) so we can verify you.</li>
      <li><strong>Services &amp; availability:</strong> add the services you offer and set your own prices in My Dashboard → Services — no services are added automatically. If you are an authorized ROC-A examiner, tick the ROC-A Examiner checkbox there and add the ROC-A Exam at your price. Enter your own weekly availability days and start/end times.</li>
      <li><strong>Payouts:</strong> link your bank through Stripe in My Dashboard → Overview → Payout setup so we can pay you (70% of each booking total, including 70% of any tax collected). Stripe will ask for identity details (name, date of birth, address) and your bank transit/account numbers — about 5 minutes, under Drone Map Canada, no Stripe account of your own needed, and you can pause and resume from the checklist.</li>
    </ol>
    <p>Charging GST/HST/PST? Add your legal name and tax number in Mon tableau de bord → Profile → Taxes.</p>
    ${btn("Open your dashboard checklist", "/provider")}
    <p style="color:${MUTED}">Questions? Just reply to this email.</p>`,
  "Bienvenue à bord" + (name ? `, ${name}` : ""), `
    <p>Votre profil d'examinateur${city ? ` à ${esc(city)}, ${esc(province || "")}` : ""} est configuré sur Drone Map Canada.
    Les pilotes de partout au Canada peuvent maintenant vous trouver sur la carte, réserver un moment et payer en toute sécurité — les fonds sont conservés en fiducie et vous sont versés une fois la séance terminée.</p>
    <p><strong>Plus que trois étapes</strong> — la liste de vérification de votre tableau de bord vous guide pour chacune, et vous pouvez partir et revenir en tout temps :</p>
    <ol style="line-height:1.7">
      <li><strong>Certificat :</strong> ajoutez votre numéro de certificat de pilote et le PDF dans Mon tableau de bord → Profil (privé — seuls vous et l'administrateur de la plateforme pouvez le voir) afin que nous puissions vous vérifier.</li>
      <li><strong>Services et disponibilités :</strong> ajoutez les services que vous offrez et fixez vos propres prix dans Mon tableau de bord → Services — aucun service n’est ajouté automatiquement. Si vous êtes un examinateur ROC-A autorisé, cochez la case Examinateur ROC-A et ajoutez l’examen ROC-A à votre prix. Entrez vos propres jours et heures de disponibilité hebdomadaires.</li>
      <li><strong>Versements :</strong> liez votre compte bancaire par Stripe dans Mon tableau de bord → Aperçu → Configuration des versements afin que nous puissions vous payer (70 % du total de chaque réservation, y compris 70 % de toute taxe perçue). Stripe demandera vos renseignements d'identité (nom, date de naissance, adresse) et vos numéros de transit et de compte bancaire — environ 5 minutes, sous Drone Map Canada, sans compte Stripe personnel, avec pause et reprise possibles depuis la liste.</li>
    </ol>
    <p>Vous facturez la TPS, la TVH ou la TVP? Ajoutez votre nom légal et votre numéro de taxe dans Mon tableau de bord → Profil → Taxes.</p>
    ${btn("Ouvrir la liste de votre tableau de bord", "/provider")}
    <p style="color:${MUTED}">Des questions? Répondez simplement à ce courriel.</p>`);
  const text = `Welcome to Drone Map Canada${name ? `, ${name}` : ""}. Three steps left in your dashboard checklist: ${siteUrl()}/provider — 1) certificate number + PDF (Mon tableau de bord → Profile, private), 2) your services at your own prices + confirm availability, 3) Stripe payout setup (identity + bank details, about 5 minutes).\n\n--- Français ---\nBienvenue à Drone Map Canada${name ? `, ${name}` : ""}. Plus que trois étapes dans la liste de votre tableau de bord : ${siteUrl()}/provider — 1) numéro de certificat + PDF (Mon tableau de bord → Profil, privé), 2) vos services à vos propres prix + confirmer les disponibilités, 3) configuration des versements Stripe (identité + coordonnées bancaires, environ 5 minutes).`;
  return { subject, html, text, listUnsubscribe: true };
}

// Supplier of the service for invoicing: provider/school legal name
// + tax number snapshotted on the booking. Drone Map Canada is the
// booking marketplace, not the seller, and has no tax number shown.
function supplierOf(b) {
  return {
    name: b.supplier_name || b.provider_name || "—",
    taxNumber: b.supplier_tax_number || "",
    address: [b.supplier_address, b.supplier_postal_code]
      .filter(Boolean).join(", "),
    place: [b.supplier_city || b.city, b.supplier_province || b.province]
      .filter(Boolean).join(", "),
  };
}

// Named meeting location snapshot on the booking (exact address +
// notes reach the candidate only in this confirmed-booking email).
function locOf(b){
  const name=b.location_name||"";
  const addr=[b.location_address,[b.location_city||b.city,b.location_province||b.province].filter(Boolean).join(", ")].filter(Boolean).join(", ");
  return {name,addr,notes:b.location_notes||"",
    label:[name,addr].filter(Boolean).join(" — ")||[b.city,b.province].filter(Boolean).join(", ")};
}
function locRows(b,fr){
  const l=locOf(b);
  return [[fr?"Lieu de rencontre":"Meeting location",l.label||"—"],
    ...(l.notes?[[fr?"Notes sur le lieu (stationnement / accès)":"Location notes (parking / access)",l.notes]]:[])];
}
function rentalOf(b){
  if(!b.drone_rental_selected&&!(b.drone_rental_price_cents>0))return null;
  return {type:b.drone_rental_type||"",cents:b.drone_rental_price_cents||0,
    unit:b.drone_rental_unit||"flat_booking",notes:b.drone_rental_notes||""};
}
function rentalRows(b,fr){
  const r=rentalOf(b);if(!r)return [];
  return [[fr?"Location de drone en personne (propriétaire présent)":"In-person drone rental (registered owner present)",
      `${r.type} — ${money(r.cents)}`],
    ...(r.notes?[[fr?"Conditions de location du drone":"Drone rental conditions",r.notes]]:[]),
    [fr?"Conditions de location":"Rental terms",fr
      ?"Pendant la formation ou l'évaluation seulement, en personne avec le propriétaire enregistré. Pas de location autonome ni à emporter; le candidat est responsable des dommages."
      :"During training or the flight review only, in person with the registered owner present. Not a standalone or take-home rental; candidate is responsible for damage."]];
}
function rentalText(b,fr){
  const r=rentalOf(b);if(!r)return "";
  return fr?` Location de drone en personne : ${r.type}, ${money(r.cents)}, pendant la séance seulement avec le propriétaire enregistré présent; pas à emporter; le candidat est responsable des dommages.`
    :` In-person drone rental: ${r.type}, ${money(r.cents)}, during the session only with the registered owner present; not take-home; candidate is responsible for damage.`;
}
function taxRows(booking) {
  const lines = Array.isArray(booking.tax_breakdown) ? booking.tax_breakdown : [];
  return lines.map((l) => [`${l.label} (${l.rate}%)`, money(l.cents)]);
}


const LOGO_JPEG_B64="/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBAUEBAYFBQUGBgYHCQ4JCQgICRINDQoOFRIWFhUSFBQXGiEcFxgfGRQUHScdHyIjJSUlFhwpLCgkKyEkJST/2wBDAQYGBgkICREJCREkGBQYJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCT/wAARCAEAAQADASIAAhEBAxEB/8QAHAABAAIDAQEBAAAAAAAAAAAAAAYHBAUIAwIB/8QAUhAAAQMDAQUFBAYGBAoJBQEAAQIDBAAFEQYHEiExQRMiUWFxFDKBkRUjQlJioQgWM3KCsVOSosEXJCVDRLLR0uHwNDY3VFZjc3R1NVVlk5Tx/8QAGgEAAgMBAQAAAAAAAAAAAAAAAAMCBAUBBv/EADERAAEDAgMECgIDAQEAAAAAAAEAAgMRIQQx8BJBUYEFEyJhcZGhscHRMuEUI/EzQv/aAAwDAQACEQMRAD8A5vpSlXVTSlKUISlKUISlKUISlKUISlKUISlKUISlKluyvQr20XXFtsKAsR1r7WW4nm2wnis56E8EjzUKCaXXQK2USpUn2laKkbPta3PT7+8pEd3ejuH/ADrCuKFfLgfMGoxQDVcIolKUoQlKUoQlKUoQlKUoQlKUoQlKUoQlKUoQlKUoQlKUoQlKUoQlKUoQlKUoQlK/UpKlBKQSTyA5mttD0xcJYClISwg9XOfy51JrHOs0KLnhtyVqKVN7Ps/NweDMdibcnz/m4zZP5JBNWHZf0fNVywlbWmWoifvzXEIPyJKvypvUEfmQEoTh34AlUMlJV7oJ9K6f2NWj/BNsmna3ls4vl+3Wre2tPeCDkNDHmcuEdQE1sbL+jTdTKjru1xtrUULSXmowUpakZ4pBwACRwz51sdcXdrUetvZGtxFl0yjs044IMjHePogDHlg+NVsS+OJpfWoFz8DmVZgZJI4MpQmw+TyCi+3OzN7T9l9r2iQGc3O0p9nuLaR3tzOFjH4V94fhWa5mUCk4UCPXhXYegrizZNYSLHKCF2PU7ZCUn3BI3cFPotJx8q1N2/RpvSHHfo65WuSxvHs0SApC93PAE4IzijDvjkaH7VAbj65Gy5O2SNxbs1IsfvmLrlGlX1ev0fdTw0qU9phuUn78JxKz8gQr8qry7bPxBeLLqJlvfH+bkNkfkoA1ZEBd+BBVfrwPzBChFK203TFxh5UlsPoHVriflzrVEFJIIII5g9KU5pbYhNa4OuCvylKVFSSlKUISlKUISlKUISlKUISlKUISlKUISlKUISlK9okN+c+GY6CtZ+QHiT0FdArYLhNLlePOt5bNLyJQDspRjtc8Ed8j06fGphoTZtcL5cUQ7VDVPnEby3CMNsD7xJ4JHmeJ6V0lpXZJpbZ7GbumpHmblchxSXE5aQrwbb+0fxH8qa/q4BtTHklM6yc7MI5qmNA7Dr9qJCHoFuTb4Sv9OmAp3x4pHvK+GB51ctq2K6F0e0iRqKX9JSOeJKtxsn8LSeJ+JNSm43m93BtYYbds8dScMlTRU8+TyAPuo6edeDNkhRZkiQ2uauS26GG30YdcUpKcuLIVkEZIGPLhWXN0pK/sxCg1z9low9GRt7UpqdcvdZsW+txmWYum9Olthw4aUpCYzJwCcgAZIwOeKw2b3qC4KHazI9vSsFTSGmMl9sc1NqWcEjnjgcca0N92k6asPaRZE+I7KkJ7PtLaouEIJG/9V/m1kDHPn6Vrnde33USxDsWhZ0ph/wDZouawwyUJ4J3AcYIA5hXU1WGHxEvaJNO+w+PnmrBxEEfZAFe65+fhSbUGpZWjtDzb27Mky501XZW5t88SpXBvujgDjKz5DFUdqaUdP6dj2IOlc2UC7LczxOTlWfU8PQGrJvWidqOuZ0GZdDp62JgFSo7CVqWlCj9ogBWTwGOPCo1rDYhfoFruWo7nfoMhyMyp5xDbKxvBI90HgB8qsyYIvayJrxQXNzc7txy+VLo/pCKCc4idjjTKgHyRoKO6fluag02u1odKLnbyl6I4D3hunKCD4g934irxtOpJGr9GW3UUabJhvM/V3BtjiUKHBzunhwOFDyNVppXYbqF632/UFrv1vYdlR0vIQ6yvuhac7p5g8/CpFYNF7T9CO3By2N6fuzVwWHH463FISpWMEpBCcEg8ePGiPBFrHxOeKZi5sd+4eKMfj4pcQMRCxwBzqB8E6Pcpi7e9QW1e6mXGuAbI7YOs7vs4JwnfWk4BORwGSOfKsmZfI05l6JqbTalMNq3HVFtMhlJwDx4ZHAjjioK7r686ZaTG1NoS42+DktK9iWHGChQwofiUeeSrPD1rb6d2g6e1ChtuNcISJjKQ0t2eopUsJJCClnPfXgj0PjVc4fExdoE08x5/sclEYjDy9k0r5Hy/1Yl32IaL1WyuTpqcba9z3WFdo0D5tqOU/AiqX19sUvunkreudsEuInlPh5UlI8VcN5P8Qx510S9ZIsq4R3wucxJdcXHcfWeycS9uBbasJ4AEAjHnx41mwL1eLeyn2tpy7xAjLrrbRS6z94K+yvHHlxqxD0rI3syio1z91Xm6Mjd2ojQ65ey4RuelpMMF2MfaWRx4DvAenX4VpK7d1Zse0zryM5ddLPsW6eeKg2PqXFeC0Dig+Y+Rrm3XGzebZ7g5DuUNVvuKe8FEZbeH3gRwUPMfGtRnVzjahPJZzjJCdmYc1WlK9pcR6E+piQ2ULT0PXzHiK8aURSxTga3CUpSuISlKUISlKUISlKUISlKUISlK94UN2fJRHZTlSuvQDqTXQK2C4TS5X3brc9cpAZZHDmpZ5JHiauvZTshl6vf7KGDFtjKgJU9Sckn7qfvK8uQ6+B+9kGyZ3V80Rm99i1xlBUyWB3ln7ifxH+yOPhm1LfebjszuH6kv3FlNickdnEvJRkw97Ki05gY3/M8s55e657xA0hl38PrvSGNMzgXWZrPuU3hN2nQ0Iae0rb0rfRgvKAKwg/0jygMk+X8hXkxa2n50WTOdNwkPS17z7qeHZNtkkJSeAG9W4csFlsUB2b7bJt7LaO0ekiWpAUB9pfHBPwqthK1JtZuCo+nbhOg6aY32XLtJQkOvg430t4APHA/vI5ViDDyzu25cvQfZWycRFC3Yjz9T9BbC+bQYFjkItthalTL48kKbg2p3tW0qPHdcSoEJ58Qnj6V5W3ZnrHWDSF6zvi7bBJUr6MtxAUd5W8rfWOGSf3vhUz0vswsmj4xZtDk2OtYHavB0do6fM4/Ll5VuzAuUfjGuqncfYlNJUD8U7pH509rmxf8ANvO3oMh7pLmul/6O5fvM+yj1h2cWzRX1litkB9QOd6S2PaD6O8flipCh+DfWnIklgh1GC5HfGFt+Ch/cpJ+NfTF0dS+iLPiqjOrOELQd9pw+SscD5KA+NetwtyJyUrSssyWuLL6B3mz/AHg9QeBpZcX1Na9x/aY1oZalPD9LGjvv2uS3DmOqeYdO7Hkr97e/o1nx8D15Hjz1W1P/ALO9Q/8AsXf5Vt2HEXuFIhTmgh9s9m+2k+6rmFJPgeBB/vFRbaNMkRtnt/h3BCy6ITiUSEoJQ+McCce6rxB68uFSw7qPbwroKM7asdxot5s+/wCoun//AI9j/UFZ0mdIkyFwrcEdojg9IWMoZz0A+0rHHHIdfAx/RFxdf0PYottQpcj2BhKnlIIbZ7gyST7xHgOfkONb10izRGIEFIclPkpb7Q5yrmtxZ64zk+JIHWuTPq40y1ZdhbRormvNTFtsziX5Ljkqc5wStz6x5fkhI5D90AVHtSbO7XrcFU6wQYZVykkYk+v1ZAz+8T6VLIlvatzbj2HJElScuPK4uOnw8h4AcBWP2M+cgvTZBt7GM9iyoBYH43OnonGPE1Fpcz8beHyVJwa/8r+PwFWU3Z9rPQscuaYvwvEJKkOew3IgOJKDlPZrJx8Mp544166f2jWvUzi4l0beavLHedhXR/cQSOYaQkBKjjorj61PEq0/vH2aEbi4DxW2yqR/bOR+danV2jrVraAI03TEhK0D6mShbTLrJ/Cd4/IgjyqRkjltIOYv57j796gI3xXjPI28t49l8OWlESZJlQH/AKPlMzlNl1tJKVNqRvoCkjgU5OK9J8ez7QIJsGpoHYy8FTSsFJJ/pGVEZz5fPIqExrjqfZjMTG1fMnuWGUpLSLtG3VuNEDCQ6cE8vjw4E8qsoadst1gImmZImIUjtGZipal7g5haDnA8c0oYeWBwfFl6H6PJN6+KZpbLn6j7C5a2qbJJmk5Ps08F+C6o+yXBCcZP3T4K8U8jzHlS9wt79tkFh9PHmlQ5KHiK7CkXmftYuSNIpntJ0+w+UybolGFXEoIIbbyMA+JHrywDU213ZU/pOeYUjedgPlS4MzHH90/iHUdRxHluMeJ20dZ/D771iuaYTVt2cfruVG0r2lxHYMhcd9O6tB4+B8x5V40killYBrcJSlK4hKUpQhKUpQhKUpQhACTgDJNWnsy0BNv90jWiGj/G5XefdIylhscyfIfmSBUL0pbBIkKmOp+rZPdz1X/wrsbZjpdjZnohy83Fn/Ks9CXHEEd5IP7NkfPJ8yfCmmRsERmdnu+0rYM8giblv+lv0w2NIWmFpDS6ENyVNn6xXNAwSpxR6rUQcf7AKyV23TsnQBbu7bKLU7FD0lTp5EjKllXPeB6881g2VSkrTMdVMnS3XhIe9mhKxvYICO0VgboBI4VC2GZe1u7p06ypyPpOyvqVMcQrjMc3yUtAjhgDw9fu1j4XamlMrjb2y9TrJauJ2YohE0fv9BYWhNI3faLFZi3K53BzQ9ufX7E0+Nx2ckK7oURx3UjhnpyGOl4stQrNAQ02liHDjoCUpGEIbSOngBXw4uFYLVkNojxIrYSlttOAlI4BKR8gBWFEtLlycRcL0gLczvMxDxbjjpkclL8SeXSrGIxBe7ZaNcSkQYcMbUnXBfQ1REd4w486an78eOop+CjgH4V7Rb6zJfQwuLPjuL4JD0ZSQf4uI/OtjwAxVX621BddU3ybpOyTFW6BCSgXOc0frVqUM9i39045n/kwjie4/l6KckrGDL1Wdq3aTIVNd09oxpq4XZPdkS18Y0DzUftK/CP+FRTZ+1cUa/cXAvc2cxEbV+sE6W5lh5053UIHJKk+R4AEevy80YLkXQujWEMXCSneddHEQ2ftPOHqo9M8fyqz9Kaes+nbQvTcFg9lGSA92g4yCsZLij13uPyx0q497YmUG/VT8KmxrpX1O7VPtZt1SqC83dW0lQaTuSEpGSprnnHUpPH03vGtPtPcQ7s3v7jakrQqA4UqScggjgR5VubO8pouWt9RL0XASpXN1o+4rz8D5jzqN7SrUiFoLUKoj7rDJhuqVHGC3y44BHd+HDyqlATtgjIn1V2cdgg8FtNCvNxtAWJ15aUNotrClKUcBIDY41nW4F5b14kjsu0RhoOcOyZHHJ8CfePwHStNoS0NSdH6felPPSkpgsLQ04QG0HcGO6AMkeJzW4uivpGW1aUcWyA9KPg2DwT/ABEY9AquTE7ZJ428V2EDYAHC6qLWUO7J2iuquN7mwZMoBenZzC8R0Ae8ypHIqOeOfeHqBUq0zrlq7T4+ntbQ2oV5R+wUVH2Sf+JGeG9+E8unhUm1hp+26whq09NbXvLbMht9v3oq0nCFg+Oc48QDVZMti8mXozWEdC7tCG8HBw9ob+zIaV0Pjjrz6irwcyZlHDLVfsKkQ+F9WnPVPpW9JvcaG8YyI019aMApYjLUE+HHGPzry/WiC1/0tuZCB+1JjqQn+tjA+dQjQupbxY7/AB9H6glfSDElpa7ZcV8HFhHEtOeKgOIPWrNIChgjIPQ1Tkiew5+FlbjlY8ZLGkxoN6t7keQ2xMhyUbqkqwtDiT+RFUZrfSd02fMi3M3S4p0HPkp9qSwN92GknvIyeO4rx68jk+9cMu2OWdap9mbwB3n4SeCHh1KR9lfpwPI+NZ6kwdQWopcQ3KhTGsKQsZStChxBFMw+ILHUcNcQoYjDh7ajXcVopNtsUbQyW7SyyLexHD0NTB5KxlK0q8STz5nJzWLJtsfXFlnaU1IhBmsgZcRjJIHdeR4EZ4j4cjUHR7bsqvSNJTC7K0xdJKHLc8tQzHUFhSmSTw48OZHMHqqpjeXFoc9vjrlQpjDqn2kyoigF595vtE5TukcOPlVbFF0EvWtNvf8AY1mrGGDZouqcL+36K5N2k6Gm2a5yrXMaAnwj3FJHB5s8QR5EcR4HIqs67f2u6TZ2gaOZ1Ja2s3GA2V7gHeW0OK2z5pOSPQ+Ncd6otgiyhKaH1L/E45BXX58/nWzttnjEzeayAwwyGF3JaSlKUlOSlKUISlKUISvptCnVpQgZUogAeJNfNbvScP2i4l9QyhhO9/EeA/vNTY3acGqL3bLS5XRsG0Ci/amisvNhdvtSRJkZHBxee6k+quPok10HdVp1DfTHdOLdFUqKleeclST3vPd4D1NR3ZTahobZf9KuN4nXL/GcEcSVd1lPywf4jW5tEZUG2RnkuRoy3UKdU8hovyFnPfVx7qMHnzx1rN6Um6yURDIa91e6Nh6uIyHM69lGdqGqpqbRDtMBTi7xe2xHSntFf4ruEpeXug8M9D0wo9KsjRulYWjNOxLNBGUMJ77mMF1Z95Z8yfkMDpVa7MbQdZXLUetH+1cbk9rAthfIKg3jCl8OGScDh+KrbtkoTLdGkdXGkqPkccR86Yf6wIeZ8f0oN/sJl5Dw/awLsn2y8WyCri2krluDx3MBP9pQPwrMvNzZslpmXORnsYjC3145kJBOPyrFlAtalgO4JS7HeZzjkcoUPyBqvdWa3uOslXTTml4UJ627qocy6y1nsyojCktJT7xHjyz8zHDxl73eN/IKc8gY0eCisx2dqVMafqV/UdwuNxjmfGtFlfEdqDFJIQpSieKlY4cyawtJvX6O/brFYvZwu/l2Wi6XJKiVrQPrABzVu4wCoDJB4YrGjXJuz3N2NcL3fWDbGBbfpGBE9oS8EHIaAI3Wwgcuat4qJOMVtbFa7trSRDuukXvoSLYGFNWRMtQccmr3sulwjgN7iD6+prXIoL5endrzWQLmoz9e/Xkrc0NoeNo6I+pUhU66TV9rNnOJwp5fQAdEjoK2d3CoT7N2bSSGQW5CUjJUyeZ9Unj6b1aXQ+0GNqku22cwbZf4fdl253gpJH2kZ95B8emfQmWmsqdriSH5rVhc0AbGSwpsJNwSzJjP9lIbG8y+jvDB5gj7STw4ehHHjUU2lTZ36gX9iXblpUYTg7ZlQW2eHPiQofKpH7DMtSibX2bsYkkw3Vbu4f8Ay1dB+E8PDFR7aRdS7oK/tPQJ0dZhODvtbyQcfeSSKVCf7G1sajw16pko/rdS4oV76El3FzRNiZiQS3iAyO3kqAR7g4hIJUr8qkcWKzaozrrr28tWXX5DnAqOOJPgABwHIAVHND3dSNGWJpi3T5CxAZHda3Ek7g+0ogY863QgTLqtKrp2bcdJChDaVvBRHLtFfax90DHjmiQ9s0ufTXqiMdgVsF92RC3kPXJ5BQuYoKSlQwUNDggH4cfVRrU650Ixq5qNJYkm3XiCrfiT0JypHilQ+0g9R/xzKah2t9fo066zZ7TH+lNRzBiNBb47uftufdSOfn6ZIbA1wIDM0udzSCX5KntVyL7LkTrZd0tdrp15txy5WoLB7RxOEI8Ub+SneSDhW7wxWxjS5ukm5d009K1DCk2ptEudZb0+H0S4xVhS0LBIBB59R+R875bJ+g3psjVspy8wdQtoF3dhkIdhyQrebU3nAO7wx6cuWdTLkpv91Nvg3u9PfS8f2D6RuETsEpHFSmSgDCwoYORhQVxzg1rAAi2Xp3/Pwso1Bvn693x8rpK2z2rrbos9jPYymUPIzz3VAEfzrAsifZLhdLeng026l9ofdS4MkDy3gr51BNI67uOmpNt0zquDEjRlITFg3OKs9itSQAlCweKFEdansAFeoLq7ghKUMMg45kBSj/rCsaeMse3x+CteCQPY7XBY2udJRNa6blWiXhBcTvMu44suD3VD+/xBIqA7NdUzJun5UCUXWrzakCC62XVfXrWoJac3SfAcT159atG8SfY7XKf6oaVujxVjAHzIqptotn/UjUmn9YsF1uKezt9zLJG8MJwhzjwJGOv3R41KnWgw78x4/tRP9ZEu7I+H6U0sribFfVwmv/pkxZYbJOd2QhICvTe4/EVzhtx0CjT2pZsFlsIhTh7XDIHBGTxT/CrI9CK6DvbDki3yHkqivyGNxxL3ZFiQhZPcJAyleTwGMZzwrRbZrSjWOzZi/st/41bsSCBzCD3XU/Dn/DUeiptiUxOyOvf3Uuk4duMSjMa9vZcQqSpCilQwoHBHga/K3GqYfst0U4kYQ+N/48j/AM+daetB7dlxaqLHbTQ4JSlKipJSlKEJVi7MdPLvMq3W5A79zlobJ8EE4J+ACjVdV0h+jjZBI1tDUUgotsJbxz94gIH5rNPhOyHP4BImG0Ws4lX3qXs1TrVZo5U0hhJkhDaN4jcGGwB6/kKh21e+OWLTs2DGyJ10UhEZppQUpl13uvNnHRQyR5k1JZW+/qS43F559q3NOIgvKZXulICQclQ4hG8cHGOfgKi13ZTe9qWk9Pdk0yzbe0ub8dtGEJUn3DnmrO6k7x573SsLCDrJy47jXkPtbOKOxBsjeKeasjRNpi2TSVqt8PHZMRkJz4qxlRPmVE17WtfsU2Va18AFGRH821HJA/dUT8CK/GF/RFxVFc4RJaythfRDh4qbPqcqHqR4V8auTdhp2e7YGml3hDChFLgHBR54J645dMgZpwrI4Em9b69Us0jaQBallCdouq5l7uStE6cfLbikj6Vnt/6I0f8ANpP9Ir8h8caFuYYq2dIaHgolzmU7ilZ+ogp6rdV1V1xzJ+VYOkNPXrUFvTa7UxO0/byrN0us9G7Lkvn30tg9c5G90/nbVl0jH0lbWYOm0MRWm8lxDyN4yFH7S1+9vefH0q/I5sQ2c6bvk/SoxsdKdo2rv+B9pobSDWjNOtWoPmS8VKekyFDBfdWcqVj8h5AVX2rNPydltzc1HY2Fr07JcC7hCaHGGsn9s2Og8R09MYtBm87jyY9wjqhPLO6hSjvNOHwSvlnyODWe803IaWy8hLjbiSlaFDIUDwII6iq8eIq4nOuasSQdkNFqZKuLpp+3bSIkO6Qpwt+oI6A7AusbgVjmArHvJ8R04+YrI0ztKfi3JGmdcMItN7HBp88I04cgpCuQJ8P5HhUWlwXtk+pmoBWv9WLo6TCeJ/6C+eJbJ6JPQ/7DU/mQLNri2G0ahhtSD9kqGFA/eSeaVelPdQAB127jvGuCrsqTUWdv4HXFSyortS/7O9Q/+xd/lVbTdU37ZbqBnTdmuw1ewvut2x5Kly4vgntEg/I9Og51tLjb9ruubZJhzGLFY4MtstrjuEqcKD0JG8QflQ2DZcHEimty66faaWgGqn+z3/qLp/8A+PY/1BUgNVFDj7X9FQI8ZiLY79BiNJaSy0ShwISMAAndJOPWtVbNSXra1fpGn71dhpaM0cOWlhKkSpQ6grUBw8QPkRxoOHLiXVFNbl1s+yA0g1Uv1FtHlXO5L0zoNlu53fk/M5xYI5bylclKHh/M8K8IFntWzG3TbhJm+2Xp9JduN2k8V+g8B4JHlnoK3zEW0aMtqbPp6IzFSn3igZIPionipXmagNpt69rWo1pc3jpS0vfWqycXGQPs56oHX/jw62hBAs0Z8TrgouqCCbu3cBrisvRem5O0e6M6t1DHUizR179rgO8e2P8ATuDrnoOvoOM817o9Os7CYSJJiTGHUSYknGeyeR7pI8DxB8jUhbbQ02lttKUISAEpSMADoAK1y7yqQ6pi2RzLWk7qnSrdZQfAq6nySD8KryYijg7KmQViOAbJbnXNVK5NRdu30hrS3iBcXE4Cc/VSx0cYX49ccx+VSTZ1q+ZBn/qZqR4rmtJzbpq+U5kdD/5iRzHXHlxk1+0fC1ZaXIWpOylJJ7RtbSezMVWPebVxIPmT8MVUurbJfbJb0QrkzMv0ZKg5Zr1bU70hp4e4lwDqeA3uR/lYjc2UbOVd3yPkKtI18R2hfv8Ag/aueer6RuUe3o4tMKTJkkcuB7iPUqG96J86120O0jUmnJGnkBJfuKShsqGdzdG9v/AgD1IrN0/JuEbTMSXqQR49xDCVTCjG6F48uvLl14Csi1svPvO3OUgtuOjcaaVzaa5gH8RPE/AdKoXY+xvVaFnsuLKt9ld7XfdNQWnu/cLYFh5l1QCn5DfcbAzzCUAH1xUr04hiSb1p6RvuMLG/uuIKFFLqcLBB5d7PzqE6fji27SNY6aLTLzD7zVyYYcT3Bv4K1bw4oI3gcjwqYQSuLqOBMQ8+5BlByGwp9W8tSQN4HPMpJBxnJxx60rEjq8QHNyJr5qeGPWQbLswKeS442jWNy1uSobw+utspbCvMBRT/AHA1Aq6F/SIsaY2t7ulKN1E6MiSkeKinB/tI/Oueq3JztbL+IWNANmrOBSlKUhPSlKkGkNBal15O9j09aZE5YI33AN1przWs91PzzQhaWE120xhr77iU/Miuuf0Zbefar/cCk7oSywlWOB4qUQD8BUWsGwnROzNLF02j3xu43IYcatUMnc3hy4DvucfHdT61LJ+vdRXuJ7FYojWjrIgYSsJSJKkeQHdbH5+dRkxDI4jtmgO8/G88l1kDnyt2RUjcPncOaml6uum9EtunU12EuQ88uQi2sjeK1KOR9WOKunFXCoroGVI11tM1DqJuO7bHosNhiM06d4tceSwOigk5HTe8Rmq0k6is2nnXDaWlXK4rOXJ0hRXk+O8eJ+GB51ZH6PV5j7mo59zmxWZEp9kkuOJRvYSo8ATy41Swj43Ne2NppTM5m43btZLUx2CxEAjmnNKnLkdfat1qXGura7fPYDUgpw5GcPPzSftDwI5eRr4Dd1tvdaKblGHJLi9x9A8N48F/HB8zX5MuenZ7fZyp9sdSDkbz6MpPiDnIPmKwVXKJbwVwNQRH0J4+yyZaFBXklZO8D65FQMbxcjmM9aolB7TYFbA3S3Tf8TnNllTnDsZje7v+hPdV8Ca/fouVB71slkIH+jSSVtnyCveT+Y8q80agsF0gpU7Pt62XkAlt15HXoQTzrEh3212uaIP0vDciOIKmSqSklkjGUE54jByM8sEeFBYTQkc0B4yB5LZsSWLu09ElR9xxICX4zuDgHkfApPQj8jXnblu2+WbW+4pxspLkV1ZyooHAoJ6lORx6gjwNYVyvdpRLhTmbnAK0OhleJCO82vgQePRW6fhS8X60AwpCLpAK2ZLecSEZ3VHcV15YV+VBa4XIuPZAc02GR91lar01C1dYZdnnpBakIwF44trHurHmDxqi0awvkG3/AKpJQtWrmpf0Y0R4D3Xs/u44/Gr7/WGz/wD3aB//AEI/21WWmG4eo9u2oLq2GnW7ZEbaaWgggrUlKd7I5nG+M1oYc0a7aFhfmqGIFXN2Tc25KY7Ptntv0Lbt1GJVzfG9LnL4reWeJwTxCc9PicmsTaHtLtmk7TdGWJrJvbDaUsRVe+VuDuKweaRzJHhitXtL2uSdn90VbVWftxJiF6JJS7wC+KcKSRxAODwPI1TWutSRNot6s93YR7NK9kS1cW907rSkOcFJPUKCuHXkDWdiMTm4m69V0R0IXFkkzf687U8b+Nx4q/dn+0i1awtdtbVMZ+mXmCqRETxWhSMBaiBySTgjPPIr02h7O4WtoAdaUIV5jd+HPb7q21jiASOJTn5cxVAaD1VF2cS77cikSbkuMGLe3uncXvLJK1HokbqcjmeXpc+zTaw9tDuLsJuzqitxIqXJEhbud5wkAJSkDgD3jxPIUYfE5EG6j0v0IWF8kTax8TT08KgeKrs6svOoYMfR6ELY1RKlqt0skfskp/aO/EZz6K8qvnTlghaXssS0W9vcjxkBCfFR6qPmTkn1qtLq3C0zt/t85wstNXe3r7RxzCQhwJIzk8iQhI+NWadRWYc7tb//AOhH+2tHEGoaGixvzXl8OKFxcbiy8rmpyfLRamlqQ2UdrKWk4IbzgIB6FRB4+APlXrLlN2xpiJEjpW8sbjEdGEgAcyfupHU/3mtbar9aFS7lIXdIAU5I3E5kI91KUgdfHe+dLdfLQ5OnTnrpBClOdg3mQjg2jw49VFR+VZ4a43GZ9lfLmi24e6zDaQ8kv3mSJIT3i0e5Hb/h6+qifhX6m7+0JCLVEXJSOAd/Zsj+I8x+6DWv+l7PeJrq5VzgqiRl7jTKpCN1xYxlahnjg8AOXAnwxnTdVWaDEdf+koTm4nIQmQjKj0A49TQGG5Fh6oLxYG59F6M2txx5Mu6SEvrbO8hpI3WWj4gdT+I/DFfLtzduJMe0EK44XMIy2147v31eQ4DqelYDcqzzAl27XqBJWePYCSgMo8t3Pe9VZ+FbNF/sqEhKbpbkpSMACQgAD511sbuFPdcMjeNfZVNrme3s82oWi6sQH57Uq2OMSGkKBcfwslSjn3lcQePPFSjT9y03rUxpOmbuWnIr6ZC7a93S2oHj3DxRwJ93KahH6Ql3ZRcdN3O1zIrz0f2gZbWlwJ9zmAfWoLE1DZL862u4IXabmg5RNjrKMK8d4cR8fnUsY+NoY2VtqZjMXO7h4JuBwWJmbJNAa0NxyB+f8Uv/AEmoBF7sk8pPZuxnGCrHDKVggZ9FGuTX2+yfcb+6sp+Rrr+Hr2/2yIbfqe3MausaxhTyUJL6U+Kknur9efnUQv8AsC0dtGbfu2zS/NRJpy47aZijupJ4kDPfb/tJ9KvMxDJIm7BqBvHzvHNZboXMldtChO46vyXNlK3urdD6j0NcDB1DaZMB3juKWnLbo8ULHdUPQ1oq6hKnuznbVq3ZopLFrlok2zeKl26UN5ok8ynHFBPiD6g1AqUEA5roNMl1TaNa7MNskxD77rujtXOEbrpWAl5zphfuL9DuqrJ1JpvUemmHGdTWxF6s6uc+EgqwPFxvmn1/OuVICw3OjrVyS6kn5iuyP0cb/LnRrxapUt59uL2K46HVlQbSreBCc8hkDhypc2FZLGTIKgeY8DoKUOJfDKOqOyT5cxoqqp+jI05kzdNTES2uZYUvvJ8gT/I49amuwzQVg1QzfG9R2duVIhvNISHipKmwUqyMAjqKm1y2e6V1tJel2hbunb62pQWuMAnfIOCVI91Y8xg+NYGyKHcNNbQ9UWC6vMvS1x2JSnGRhDgBwFAdOCxnzzVbBR7DXuifUU5i48/TwWn0l0jLiWxw4ltwc9xsdfKln+BXZ9/4Yi/13P8AerBuGyjZ1GV7OzpaJImqHcYS45n1V3u6nzP51Lu3kXxakxHlR4CSQZCPffPUIPRP4uZ6eNfRdh2bEODFLslY3+xa4qV+JajyH4lH0zXDipCLONONfZVRhowbtFfD3UYh7E9CsxWm39PRXnUpAW5vODeV1ON6sNjZDoG43AmPpyKYbCSlawte6654A73EJwcnxOOhqZm2yrjxucgBo/6LHJCD5KVzV+Q8q9H7nFgkQojXbyEpwiNHA7g6Z6IHrQcRJariB4mqP48e5oJ8FDJ2yHQbUqFEj6bipcec3l4W5wbSMq+11O6P4q/Ltsd0G0IqWdNxUuPSW28hbnFOcqHvfdBqbW6A6045MmKS5MeACin3W0jkhPl59T8APCOv6Vu/tKOMWEFNtq6OOngojySO7nxKvCg4iWn5G/egQRV/EW7lHxsV2fYwNMxf67n+9UV0DbIGi9seotPxGkRo0uG0/EaBOAlOCUjPH7SvlVq3a6RLJbZNynvJZixmy64s9Ej++qKOnNSXGGva3FDv0uZhmsQD1ghO6E4553ePmnzq9C5z2uD3WNr8VTma1jmljbi9uClW2TZNM1kRerTLdXcGG9z2J1z6txI/o88EK/I+R41Q1qQtFxEF5hTMkPJafYcG4VlK+mfdcSRy64PXn1lo7WFr1vZmrpbHQpKgA60T32V9UqHj59eYqO6m2aaTg2C+3GPYIzk8xZL4ecCnXC6UKVvAqJ473HhWRicLtV3Few6J6d2IuoluLbNN36XNsxlx24ogw46n5q3Cyww0N/s8qPAfecUTk9Bn5dA7HtlMrRCHLrdJjouEpsJVEZcPYtp54VjgtQ8eQ448a3Gn9muknrfZ7oqwRWJ7bLEgOtBTS0uBKVZO6Rxz41t9ba1tmhbK5cri4CcFLDCT3319Ep/vPQV3DYUggZlc6W6d6yLqYrN/9V1l6qv9Y2m3a4222qyzWEyocC2rdltKJAOckA448yg1KjsV2fEYOmYn9dz/AHqrhOn9Q6Xjxdq9w7VdzXMMm4wh9iE4Andx0IGDjoMfdNXtb58a6QWJ0N1L0eQ2l1txPJSSMg1rTOcwNDHWFrcV5CFrXl2225vfgoDbtjmglSp7DunIqlsv9zvr4IUlJH2vX5UgbINBvSp0SRpyKpxl3eRlbn7NQyk+9+8PhUxuIVbpqbohKlMlHZSkpGSEA5SsDruknPkT4V6yoYm9jOgvoRIQn6t0d5DiDx3VY5pP5cxVETyi20ajv3K51EWeyL929QZvZFoCBPcjztOxUtvL3ozqnFhJBH7PO9wUDnHiD5GsydsS0K9FcRG09EZfKfq1lThCVdMje5eNSZ25tdmY16h+zpX3VKcG/HX/ABch/EBX0i2vQ0BdqmYb5iO+ouNEfhPvJ+BI8q4MRJcBxI8TVdOHjzLQD4Cih8DZRs5kq9nc0tFjzEjvx1uObw8097vJ8x+VZ/8AgV2ff+GIv/7HP96pB2kW8kwp8ZUeW13w2pWFJ/G2scx5jj4gV9RZT8CQiBPc7UOHEeSRjtPwKxwC8fAj4ipNxUu9xpxr7qLsNHuaPJUHtz0RY9MSLHF03Z0RXpnbb6GSpRcxubvMnxNRKDo6JbWBN1LMRGb5iMhfeV5Ej+SfnVr7U7dcNU7UbBZLTIYYlMQHZBeeG8loKUQTjqcJ4DxIrb2jQGlNEzo789Tt/v7riEpdlYWUFRwClHuoHrk+FGNj6wMdK+gpzNz5ep7lb6N6RlwzJIcM25Oe4WGt3ioZpzS2p9TMNIsVvRp+zJHdmzEYWU+LbfP4n51r7vtA2YbGpTi7YHNXarRvBcjtAUtLPPLnuo8wkKV41v8A9JHUU2I7aLPGlvsx32nXpDbaykOjeSEhWOY97hyrj6UsOyXVjkpaiPnVmLDMijBjFAfM+JzPssyXEvllPWGpHH4GipntE2yat2mLLd4mpat6V77dvjJ3GEEcieqiM81E/CoPSlMApkok1zSlKULiZxxHMV03+jXeUtay7Eq7txgKCR4qTurH5b1cyVaOyTUn0HdbLdCohMCWlLv/AKZOFf2VH5U+IbTXM4hImOyWv4FdYpZbTfLha3kIdCpaX2kAlDjYWnKnELHFO7jj/wAahFxD0fazYZr8xxUG+R3bYH8BLjzaTw3sfeOAFDHDjU61cy6zeYUmOFqauLRhPdljfUnIVhJJAyRkc6iW1aMJFgN3tym/brNKanNNrSWnmG0cCjcPNI4HI8KwsHQTmN2RqPPLyW1i6mESNzFD5Zq0p8swGGYsNpBkPfVsN4wlOBxUcckpHP4DrWFc2J9k05cX7MwJ137FTqO15yHccM/3DlyHCvnSs9vUcVGo0AhuY0n2dKuaGuZ+JVn4AVldo5cbsUNuLRFgnv7px2rpHunySDkjqSPCmg7LqkeAS/ybQHmqe0xr3UdvtybrMmSdUWSSCJ7YR2cu3ufb3QMZSPu9OmKtqx3uwSrC3c7O8y5b18lMJJJV4FIGd7PQ8ag+vdOv6Ouj2tLJHU5DewbzCbHvD/vCB94dfHn41pGYMy3yEaq0DKZSqUkOPQScRp6fT7C/MY4+HGtCSNkg222PH4KoRyPjOw641cK11In3obriXLfCPNOcPujwOPcH9r0raMstRmUMstpbbQAlKUjAA8BWl0Zq2NrKxN3OO0uOvfUy/Hc95h1JwpB/55EVE9bakuOqbuvQmk3tyQof5VuKeKYLR5pB/pDyx05eJFVkB2iDnvKtPnGyCMtyw7zIXtb1SbBDUf1VtDoXcpCT3Zjw5MpPVI6n4/dqT6gvrDMZTLLjUeCwnvuZCUBI8+QSK0N3vWn9nOmGrVBPYQGB2Y3OLspzqB94k8z/ACFayw7Prxrxxu6azS5BtIIXGsiFEFY6KePP4c/TlVogEAmzRlriqtSDQXcc9cFEI7FxvWpjc9lsecw8FFMuanDUFw8+IUMHjzGPQdamb20naHpaM4vUmhkyWmEFTkyG9ut7o+0cbwH5VasOFGt0VuLDYajx2k7rbTSQlKB4ADlUc2pcNneoSP8AuLv8qOva9waW1Hr5o6hzGlwdQ+nkoe1tD2j6ojoOntDohNvoCm5k5/KN0jgoZ3c8OPWoYWJ1h1P9J7UI85yYpe7EnuYdhN+Q3RhJ8OHDwzxq69nwzobT5/8Ax7H+oK3U6BFucR2JNjtSY7qd1xp1IUlQ8waOvDCWhtB3Z+aOoL2hxdU+nko1ZbxGlw/Y5ampMGQgpSskKQpChjBPIpINRfTUx3ZXqYaRubijp24uFdmluHgwsnJjqPTieHr58MG/6EvWzxxy56RS7crFkrkWZaipbI6qZPM+nP16bWBctPbTtKLtcx3toT3dQ4eDsR0cs/dUOnT1BoDQBUXafT9+6Kkmhs4ev6Vm1rF2ZUZanbZJVDUo7ymt3fZUep3OnqkioZobVVysV1GhdYOf5SaH+Tp6vcuLI5cfvgdOZ9ecm1tq5jRtlM9xhcqQ64mPGitnCn3Ve6keHUk+Aqs/DkuDc+CssnGyXea9LlqRjTtskTdSKjQ47IA7VLm8l4n7KU+9vfhwaqTVOt9SzIAucN97StqaUE2yEy0FSp7pPcCk9En7g6Hjmsl6DIcfc1brya09IjJLjUZP/RoCfBCftL5DPU+POt3oPT0zUcwa6vcNWUIUbNbnDjskEftVZ+2voegOfDFiNjIhtG9N/wAD7VaR75TsttXVT9Kb29ibebBBcuyG4d5Qyh1zsTn2d4p448vEciMisloovludjTG+zeQrs3kJOC24MEKSfkpJ9KxnpDSfZb9G4NOpS3IHLLZOAT5oUfkVVj6suyNIxpGolpzHbYUiQPEgEtn+t3f4h4VnE7TqgZ+xyWhTZbc5fGaraxvzrjtT1LeZEoIYtyWbQ9LZAKkAnBWkHgnKk8T03uFThplC7/bre22hgMyHJDrXFSyUDurWs8VFW8CKiuyqGmBpdiTcdxc27OOzJDDaS6/IQ7ySUj3U4wcn8s1LdJtuCfcbhNUpLcFsQm1O43koQSo7xHAkDAJ8qhi+1OI23AoPLPzpqynhRswl5tWp8/pUT+kfeO21rMSFZTboKGfRRBWf9cVzdVlbUtRqvcu53IkhVylqUkeCM5A/qhIqta3ZhshrOAWLCdoufxKUpSkJ6UpShCVv9ISw3McirPdfTkD8Q/4ZrQV6R31xn232zhbagofCpxv2XByhIzbaWrunQ10Ou9lUfCt+429IZV49q1jdP8ScfOti6qPqa0sxZSSuJOUpZD3eUzHQkdqQrmMq7o8jVMfo866atWo0QXXd2DekpQnJ4IfHufPin1xV2G1uWnUsiIy4w2xcW1KZTIaK2zxytvgRu8TnhWZ0lAY5tpuTtD68lo9HTdZFsuzGv35rQ7H7o7p5F40VdFLS/ZlqkRu04FcVfeGPTIP8XlViWBot2mOtf7R5PbuHxUvvH+f5VUG0SJIjt2/WtmaSi4QmXBKZS6pSX4aiUZAVxxxUcdAc9Kt7Tt0h3mxwZ8B0OxX2UqbUPDGMHwIIII8RTHnraTDIj13/AGlsHV1hOY9t30via447fIUQLIa7F511HRY7qQCOo7xNVtfNIXrZ67cLjpqNGn6eUFSnbe492TkMgZWWieG71xVjXFXst+tkk8G3UuxVE9FKwpPzKCPjWRfbWm+WSfbFq3EzI7jBV93eSRn86MPIWucDlX4C7PGHNBGdPtc6W68Leu0mXHveorBDu4M/2O1xy68FYA7RQxxQod4KTkcxzFbiy6jf2cxV2VltN8hXlPttsnQWil6epSt0tucznJ49Ry615tXZFgEGDebu3pbUNoh/RizOiLejTI6VbzbjZTjiDx8DWHpSbd1O2G+WqML7b7AuQ2I4Wlp8uO5LhScd9OTvJ4A4VgjhmtdwqDUW1S/7WS0kGxvqtv0rK0Ps1kC4o1VrAolXkjMeKOLNvT0CRyKh49D4njVkVo9Iawtms7X7bblLQptZafjujddjuDmlY6H+dZl1mPIU1ChkCXIzuqIyGkD3nCPLIAHUkedZU8jq1fu3LUgY2lGL6l3dqO/7Ky27Kl4z2LIyUg8iongkepqK7SnLs5oK/LfZhMMexObyAtTi8Y8cAfzqVNog2GESpYbbBytxZypxZ6k81KP/APlRXaROmStA38i3KZjGE5lyQsJWRjogAn5kUqInrG7R3iwTJR/W6g3FZGhV3hvRdiW01BfZ9gZKUb6m143B1wRn5VIYl4akP+yvtOxJWMhl4AFYHMpI4KHoaj2hpdxj6LsSvo9EiP7AzgsPfWY3B9lQAJ9DUgPsGoIakHK0pVxBBQ4ysfmlQrkhO2dk78iuxjsCo3blsKrTW2zeTFuDmqtGBEe6+9LgcmZ6eZGOQX59T4HjU5tkt9Lrtumq35LACkuYx27Z5Lx49CPH1FYWsdZ27RsBuRNDr78hfYxojA3nZDh+ykfzPSnQSOr2PJKnjbTt+apq76kd2ksogPbtkt1iSmZPuEtkqkQnM7oabxg72R6n4YrW3G7rh3hu4ybxqK+RbKj2sQ7qwW3wpQKS4kY4ISMHeVwyQBxr71RJu8U3u63Zpuxw9QS2HExwtLzqHmsFBWrHdQMb6sAk7uOGazpNwGqRPtVluyNT329RkW9T8OIpiJAi7+8tSirOVEnP8vA6gAAtlqt/Pesskk3z1S3luUrsOjL1ruRAumqo0WFZGt2SxbGne1VJURlCnVct0A53ase3vO/S9yirWVNt9k40D9hKkkYHxST8ayLVARarXEgNqKkRWUMpJ6hKQM/lWHaFe0XW7S08W+0RGSfHs097+0oj4VkTyFzmgZV+CtaCMNa7j/i+YUdDhu1qc/ZFwqSPBDqcn+1v1W+0i6var/V7Q8dS1uS92XdCjiUMNHjn1KVHHkPGp7fb9C0tIul2nudnGYgtOLxzUQtYSkeZJAHrVc7Pbe+GLrrC7MNfSl4Wh5LS3VJRHiLXgZCeOM4OPu7vnXIT1TTMd1QPHd5BdlHWOEI30J8N/mpgtxvTtqfix0bjEJzdKGO6X21pJZUVDiePdPHjg1qNpV0/UfZWuEF7s+4j2bIPHecyXD8E7w+Vb5i2ruup2231sOs2xtPaBhsobC+aG+JOcc+PKqH2/wCu0XnU0htpzft9mSphvB4OO575H8QCf4a50ZBty7bsm6/Xmu9IzbEWw3N2tclR2rpnb3BMdJ7rCcEfiPE/3Voq+3XVvurdcOVrUVKPma+K0nu2nFyz2N2WhqUpSoKaUpShCUpShCk2j7spl32MuKQd7tGVA4KVDjw8+o9K7K0fqBvavoNJW6lu8wsIdI4FLwHBf7qx/MjpXCLbimlpcQopUk5BHQ1cmyXaU/pe7sXhgFbZAZnRkn9ojrjzHvJ+XU0x8QxMRidnuSmyHDyiUZHNdN2pZmwWYrr8lspUIjjMqM0+2heMbnIKA9elQzSt2kbKL4mBPVnSV5kOexyeO7DeCykpOc4ScePLB6KqczizLbh6xsCkzWFoDzraDwfRukBYH3k5PD/ZWQ9ZrHedAIg3dTDltVFCnXisANkDJWFfZIOTmsjCOdHIYn5aoVq4pokYJWZ7vkLf3KA1dYK46llIWApDiOaFA5SoeYIBrFtl3Up36PuISxcEDlyS+Pvt+IPUcxVSbMdpv6vFqx3qRJfsDjy49ovchotpWlJxuKJ6csHpyPDlc823w7qwGpTDb7fvJz0PiCOIPmKfPh3RuqP9SYJ2yNv/AIv2VAiTglMqMw+EnIDrYXj0yKqvV9om6Bv8/UUKAqXp+47i5zUZP1kJxIwXQnqgjnjlViixyo/CJe57SOiHNx4D0Khn869Y1qfbeD0q6zJZGR2atxDZz4pSBn41yOdzTQtsuyQtcKh11Ubkhyyz29e6WUmY06gfSMVlXdmsDmoeDiefj+ebU09cLbeoZ1FBmCTHmtpUh04AbbSPc8sHeJ88+FQnU+zybp+a5etDlpC3lFcmyOK3WZWOamvuL9OHpyMd2b3hCdZOWezw5K7ZdEOOXW1vslP0Y8OBVx4AKPAp68PSrckbZWbTbkaofhVI3uifsuyOrfKtu3t/Sb4u0kfVjPsjavsI/pCPvK/IYHU1HdpFycuOgdQexsBcT2J0GStW6F8OO4MZV68B61I53+VpX0Y3kRmwDLUnhkdGvjzPlw+1Wk2qTIsTQF8il1pDi4DgbazxIxjgPD8qowWeL78+JV6b8Dbd5BNETpdv0RYnJEVLkNMBjLrCipTadwcVII4jxxn0rdXNKWNy9wyFlCQXtw5D7PM+pA7wPqOtYOziSzJ0LYuydQsogsoVunO6oIHA+BrYW1IgzJVsAHZY9oYT0CFEhSR5BWfgoUTCryK2J8iiE9kGm5Y+prvabFbU6iuErsWISSsLRgl0KGNwDrvHdwPECqvZdXKlP691c4iI4UYhx3Vd2AweSR4uK6448fl46/vnaa5VCvkKT7Pa9w2W0MNFQuDihgO8OBxyA+z88yPTOgJF0uMa867cYcmZLkGzBWWY2OOVD/OL5Z5gefS8xjYmbTrV1QfJ5Ki97pX7Ld2qn4WNouyz9b6hiaoudvVDssBC/o6PIT9ZJWsY7ZSeicch6VaUWFFhJKIsdlhKjkhpASD8qxJNqlOPqejXeZG3ube6haB6BSeHzryNikyOE28z3kdUNlLIPqUAH86qSTOcbNsrccLWj8kud1cW6bZayl2coYWscURQftr8/BPM+lZkGGxaLe3HQrdaZTxWs8+pUT4k5JNfUSHDtcbsozTUdlGVHHAeZJ/vNUptJ2kp1U79DWyRJi6WTJRGut6YaK0nePuJI+z4nr6e93D4d0jqn/Neq5PO2NtB/uvRfV6ed2tat9oind0japDDDjy0komvb+BgcMpG/wCPI/iFTi7qcYiOw25Et5x5aorbUeO0w04vkUngVFI64rZSbZaLLoNUO1Fhi3sxwuOpKspURhSVb32io4OepNY0Z2PZ4s7WOoCIbYSp1tpRz7O2cdPvqwOHmBVfFEyyCJmW75PiU/DARxmV+eqcgtJr/Ubey7Q3s0Z8LvM/eQ0vOVFwjvunySOXnu1xrq659q8ILaiUtnecOc5V4fD+ZqebVdo0rUl2kXmTlC3PqoUcnIZbHIfnknqTVQqUpaipRKlKOSTzJrZbGMPEIm571kmQ4iUyuy3L8pSlKTUpSlCEpSlCEpSlCErLtdydtcpLzfFPJaOih4ViUroJBqFwgEUK6Q2LbXU6UeREluresMxeVEcTFWeawPD7w+I85rJblbRJ8p6BHns6AYkhyQ20d1U5Y95SE8+zzgkD15+7yVZ7w7aX8jK2VHvt55+Y866B2QbaHdKpahS1rm2B1WQE8XIqjzKR4eKPiPNskYlHWRijxqoSWSGIiOQ9g6oVfl1Z0XedOJsclUBy2LaSlpho8WwB3SgJ4pI6daryHqfUGyR0QXkSr7pTnHlPNLbeiozjdORxSMjpjljHKrATDRJii+aPmtuxpYDjjLCwEPjqUHB3Ff8APCvGJcmLo9GacW6VJkuxXWJX7VKHGjwUDzG8MfCsUYqRh6uUZ6qDxWwcMx46yI3GrjgtpZ9Uu6hgtz7TGiTIrnuutzQU58D3cg+RGazS1epXBciJCT/5KS6v5qwB8jVVSdCyLBONy0PdkWm67qQ9bIxVJYkqHPfSBhvPnkDPSsuJtomRnmIGr4S9NLcHCclhTzLxBwSk8k8f3seVOEbZBWJxd3WB+EoyGM0laG9+75VmNwrfZwqY+6O0IwuVJcyo+WTyHkMDyrwD709birXHEZL2O0nOt7pUBy3Unio+BVw9eVLK1Zri2i4wpbV1J92UXQ8R6Y4J9ABXq9KlXGQuLb1hlls7r0vGSFdUoHIkdSeA8zyUQWiht3DPWqpoIdfPv1ruXmtxFsQi12xPazF5USs725k8XXD6/EngPLR7Q7c1A2b6j3SXHnILpdeXxW4ccyf7uQ6VLINvYt7ZQyk5Ud5a1HeW4rxUTxJqPbUv+zvUP/sXf5U6BlHtJ7uSVO7sOAWHpRH0fonT12ZSQWrfHEkJ/wA4zuDJPiU+8PIEdakN3CmTHurALnspPaJRxK2Ve9jxxgKH7vnWFoBIXoOwJUAQbcwCD17grMtizbXvol4ndAKoiz9tsfYz95PLzGD41CZvbI3E+utXUoTVgPAeiyJYVIYblwURnn0DfaUsZCknmArpkda8UOQL+wph5rvtkdoy53XGVdDw4g+Ch8DXmY8myuKXCaMiEolSoqffaPUt+I/D8vCvC63LTq4X0lOuDENLOQJK3excaP3cnBB/CflUKlx2d/D6U7NFd3H7WSIl2g8IsxuY2OSJYIWB/wConn8QT51gXzVqtMwFz7xGjRIyObipicE+CRjJPkBmq/mbZLnLkPQNFQndRhGEme/HLTTRJwnJBAVxPUJz515QtAO3u4fSetLsi9XhSCluBJKo7MVR+4ggBePAYHrTTG2MVkcW91iflK6wvNIwHd+Q+F4S9R3za897P2c2w6PGDIdaaU49MHQZA4JPpjx3uVWJCToq36ZXZGDARakNFC4y+aknnvJPeJPjzzWLKujMCQ+0wXi69N7JEeIcOFtpsJAAHIbw9OdezsVm3RjqDWU5pDUQbzbTpBQx4ZIHfX05emaScVJI7q4hlqpPHVk0YaONu3Kc9WHBV9bRK2c3GEq9tTndDuvqVBLyt829ZPdLqQPd5keGc88gwHbPtc/Wx9TTDi2bFDXllvkqSvlvkf6o6Djz5Nrm2Z7VnaMNqcg2JlWUNHg5JUOSlj8wnpzPHlQl3uz11f315S0n3G88vP1rajjEQ6x47Z1UrHe8ynq2HsDVAvK43B25SlPunGeCU9Ep8KxaUpRJJqU4AAUCUpSuLqUpShCUpShCUpShCUpShCVmW26yLW92jCspPvoPuqH/AD1rDpXQSDULhAIoVc+zTa1c9MSS/aJAUys5k2985Qvz8j+IfHPKui7FqvSG1iOlKFmFd0p4sLIS+n908nE/84FcHturZcS42tSFpOQpJwRUntGslsON+1laFoIKZDXBST48OvmKnKyLEjZlFDxS43y4c1iNRwXbUwXvTzBQ40t2K0App23oSgAj+kbAzg4wcHFeSn7Pcm5MVTjMlhbxdZZMcPlxDoypAb+8Fgnjy4VT+hv0h71bGW2roUX6COAd3wl9A/e5K/iGfOrTtWrtAa9cQuLcPo25nklS/Zn8/wAl/Amsqbo6eHtMuNb9eK04ekIZey+x1uUeueyyFFecuVimzNLPMbq3W4couOhsnBcWgHCcc90HlmsmGNqWlUKjRbnYr7GjZSUSkdgpCehK+A72QRlRJz61Mxp282zs/ZJMOey3vDs5DfZrWlQwpJUngrPDifAVql/STLKY14tM51lkdmyEoDzLaeW+oJOVqA4DOBShjZmf9BXxFfUJv8OJ/wCBp4GnotFO21al01NYgaj0I8zJfBLQjSgrtQOe7wIOPWtPrHbtar7pm7WNdlukOXKjrYAd3MIUR9rjn8qkur7SvWWhlriFbl5sDnbxnFoKVuBA8Dx7yBy+8KpbWsZq826JqWCnuuoSh8DoeQJ9D3flVl+NYxrJWsFD3mx/fwV3A9HfyZnYaSQg7rC/tohWVpfb7aLXYbXZmbJdpcqLFbYIaCMLUlIBxxzjh4VmHazqDWSpFvsOgJMh6MpJcW/MDZjq47pJAG6eB6+NVVpGOmwWiVqWSjK90txUHmrjjh6nh6A1dum7QdFaHjQZSlou15WX5riEFa0FfFXAcTupwkeZqLcZG9j5HMFBbM3O/Xeu43o84eduHikJO+wt76BWr7TavqANMSr3Z9Ptugd6KjtXFoxkuBfFOABxwocfWsa17Jre6+i6X56ZqeVIT2qUyZJS+lGTurDZOFggZ3SeHLjUqBuklpUe1WeY3HfO6+2tIZZWnPvI3jlBUOBAyOPjxraHTt3uhcXPlRYTbigrcjI31oAGAAs+7jy8TSP5kzxSMU8BT1KiMJE27zXxNfQLBTLtFuTFbS9HaZZcMhbKWewKOzThtvs+h3jnl0Jr0iM3rUEdLQS41DcTl164NpWVKPMtoIyB4ZNay7602f6CcWt+cLlcxzS2r2l8nzPuo+JFVTrn9Ia9XVlxq3rRYYB4FaV5fWP3+nokZ86bD0dNL2pLDW/XilTdIQxdllzrdrwVr6g1lpHZRHWyg+3Xdaf2CFBTyv31ckJ/5wa5x2k7V7lqWX7ReJO8EkmPAZOG2vPHj+I8f5VArtrBx1a0wivKiSp9zipR6nj/ADNRtxxbqytxSlrUclSjkmtWJkWHGzEL8VmSOlxB2pTQcFk3G5yLm92r6uA91A91I8qxKUqBJJqUwAAUCUpSuLqUpShCUpShCUpShCUpShCUpShCUpShCUpShC9Y0p+G52kd1bS/FJxmt7D1i+gBExhLw+8jun5cqjtKYyRzPxKg+Nr/AMgrd0xtmvFkCEWzUkuIgco8g77f9VeU/LFWZZv0lb+0hIm2+13FI5rZUppR+RUPyrlav1C1NnKFKSfFJxUzIx35tBSxE5v4OIXa1l/SQtFwnRos+yyoAecS2Xg8hxDeTjePI4+FaDUWnGdLauuVhcbH0TeUrlw0/ZST+0bHoeI+FcpN3e4NDCJsgDw3yf5109pC+yNr+xlC0uKe1XpJwKBHFx5KRlJx130AjzUiqmKgilYY2igPodx8/RWsNNLE8SE1LfbeNb1tNI2NjVOtIcDcSLRp1CZMgH3C6B9Wg+mMn0Nba6fpKWmNJeat9jlzEoWpCXlvJbSsA43hwJwedRHaHe3dj+xxm1NulvVGqVqdkLHvtIUAXD5YSUoHmomuZnLvcHRhc18jw3yP5V3DQxRsEZFQPU7zzKMRLLI8yA0Lr/Q5BdO3n9JTUDqFCHBtdtSeS3SXVD5kD8qrLU+2O63vfTc9STZiFc2GFbrf9VOE/OqkWtThytRUfFRzX5VoSNb+DQFVMTnfm4lSGbrGQ4CiIyhhP3ld5Xy5Vo5El6U4XH3VuLPVRzXlSlvkc/8AIpjI2s/EJSlKgppSlKEJSlKEJSlKEJSlKEJSlKEJSlKEJSlKEJSlKEJSlKEJSlKEJSlKEJVhbC9of+DnX8ObJe7O1zMRJ+eSW1Hg4f3FYV6b3jVe0oIqKLoNDVTjbNr9e0bX1wuyFqMBo+ywUnkGEE4P8Ryr+LyqD0pQBSyCa3SlKULiUpShCUpShCUpShCUpShCUpShCUpShC//2Q==";
function receiptPdf(b){
  const clean=v=>String(v??"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^\x20-\x7e]/g,"-").replace(/\\/g,"\\\\").replace(/\(/g,"\\(").replace(/\)/g,"\\)");
  const raw=v=>String(v??"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^\x20-\x7e]/g,"-");
  // Wrap instead of truncating: long supplier/service/location/notes
  // values flow over multiple lines (and pages when needed).
  const wrap=(v,max)=>{const words=raw(v).split(/\s+/).filter(Boolean);const out=[];let cur="";
    for(const w of words){const word=w.length>max?w.slice(0,max):w;
      if(cur&&cur.length+1+word.length>max){out.push(cur);cur=word;}
      else cur=cur?cur+" "+word:word;
      let rest=w.length>max?w.slice(max):"";
      while(rest.length>max){out.push(rest.slice(0,max));rest=rest.slice(max);}
      if(rest){if(cur)out.push(cur);cur=rest;}}
    if(cur)out.push(cur);return out.length?out:["-"];};
  const sup=supplierOf(b);
  const invoiceDate=String(b.paid_at||b.created_at||new Date().toISOString()).slice(0,10);
  const rental=rentalOf(b);
  const serviceCents=Math.max(0,(b.subtotal_cents ?? (splitBaseCents(b)-(b.tax_cents||0)))-(rental?rental.cents:0));
  const lines=[
    ["Invoice date / Date de facture",invoiceDate],
    ["Supplier / Fournisseur",sup.name],
    ...(sup.taxNumber?[["Supplier tax number / No de taxe du fournisseur",sup.taxNumber]]:[]),
    ...(sup.address?[["Supplier address / Adresse du fournisseur",sup.address]]:[]),
    ...(sup.place?[["Supplier location / Lieu du fournisseur",sup.place]]:[]),
    ["Candidate / Candidat",b.candidate_name||"-"],
    ["Booking reference / Reference",String(b.id||"-")],
    ["Service / Service",b.service_title||"-"],["Reviewer / Examinateur",b.provider_name||"-"],
    ["Meeting location / Lieu de rencontre",locOf(b).label||"-"],
    ...(locOf(b).notes?[["Location notes / Notes sur le lieu",locOf(b).notes]]:[]),
    ["Session date / Date de la seance",b.scheduled_date||"-"],
    ["Start time / Heure de debut",String(b.scheduled_time||"").slice(0,5)],
    ["Service amount / Montant du service",money(serviceCents)],
    ...(rental?[["Drone rental (included below) / Location de drone (incluse ci-dessous)",`${rental.type} - ${money(rental.cents)}`],
      ["Rental terms / Conditions","In person with registered owner only; not take-home; candidate responsible for damage / En personne avec le proprietaire seulement; pas a emporter; candidat responsable des dommages"]]:[]),
    ["Subtotal before tax (service + rental) / Sous-total avant taxes (service + location)",money(b.subtotal_cents ?? (splitBaseCents(b)-(b.tax_cents||0)))],
    ...taxRows(b),
    ...(platformFeeOf(b)>0?[["Platform booking fee / Frais de plateforme",money(platformFeeOf(b))]]:[]),
    ...(b.payment_method_label?[["Payment method / Mode de paiement",b.payment_method_label]]:[]),
    ["Total paid / Total paye",money(b.total_cents)],
    ["Tax note / Note sur les taxes",sup.taxNumber
      ?"Taxes above were charged by the supplier named on this receipt; Drone Map Canada is the booking marketplace. / Les taxes ci-dessus ont ete facturees par le fournisseur nomme sur ce recu; Drone Map Canada est la place de marche de reservation."
      :"No supplier tax was charged on this booking. / Aucune taxe du fournisseur n'a ete facturee pour cette reservation."]];
  const pages=[];let content="";let y=690;
  const header=(first)=>`0.043 0.106 0.180 rg 0 742 612 50 re f\nq 46 0 0 46 48 744 cm /Im1 Do Q\n1 1 1 rg BT /F2 20 Tf 106 762 Td (Drone Map Canada) Tj ET\n0.063 0.137 0.227 rg BT /F2 22 Tf 48 712 Td (Booking receipt / Recu de reservation${first?"":" (continued / suite)"}) Tj ET\n`;
  const newPage=(first)=>{if(content)pages.push(content);content=header(first);y=690;
    if(first){content+=`0.322 0.420 0.502 rg BT /F1 11 Tf 48 ${y} Td (Payment held safely until your session is completed.) Tj ET\nBT /F1 11 Tf 48 ${y-18} Td (Paiement conserve en securite jusqu'a la fin de votre seance.) Tj ET\n`;y-=46;}};
  newPage(true);
  for(const [k,v] of lines){
    const kLines=wrap(k,34),vLines=wrap(v,38);
    const rows=Math.max(kLines.length,vLines.length);
    const height=rows*15+13;
    if(y-height<64)newPage(false);
    content+=`0.835 0.886 0.937 RG 48 ${y-8} m 564 ${y-8} l S\n`;
    kLines.forEach((line,i)=>{content+=`0.322 0.420 0.502 rg BT /F1 10 Tf 48 ${y-i*15} Td (${clean(line)}) Tj ET\n`;});
    vLines.forEach((line,i)=>{content+=`0.063 0.137 0.227 rg BT /F2 10 Tf 330 ${y-i*15} Td (${clean(line)}) Tj ET\n`;});
    y-=height;
  }
  if(y<96)newPage(false);
  content+=`0.322 0.420 0.502 rg BT /F1 10 Tf 48 ${y-10} Td (Booked and paid through Drone Map Canada (marketplace) - dronemapcanada.ca) Tj ET\nBT /F1 10 Tf 48 ${y-26} Td (Reserve et paye via Drone Map Canada (place de marche) - hello@dronemapcanada.ca) Tj ET\n`;
  pages.push(content);
  const img=Buffer.from(LOGO_JPEG_B64,"base64");
  // Objects: 1 catalog, 2 pages, 3 font, 4 bold, 5 image, then
  // page/content pairs.
  const objs=[`<< /Type /Catalog /Pages 2 0 R >>`,
    `<< /Type /Pages /Kids [${pages.map((_,i)=>`${6+i*2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`,
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>`];
  const parts=[Buffer.from("%PDF-1.4\n")];const offsets=[];let pos=parts[0].length;
  const pushObj=(num,body)=>{offsets[num-1]=pos;const buf=Buffer.isBuffer(body)?body:Buffer.from(body);parts.push(buf);pos+=buf.length;};
  objs.forEach((o,i)=>pushObj(i+1,`${i+1} 0 obj\n${o}\nendobj\n`));
  pushObj(5,Buffer.concat([Buffer.from(`5 0 obj\n<< /Type /XObject /Subtype /Image /Width 256 /Height 256 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.length} >>\nstream\n`),img,Buffer.from("\nendstream\nendobj\n")]));
  pages.forEach((page,i)=>{
    const pageNum=6+i*2,contentNum=pageNum+1;
    pushObj(pageNum,`${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << /Im1 5 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`);
    pushObj(contentNum,`${contentNum} 0 obj\n<< /Length ${Buffer.byteLength(page)} >>\nstream\n${page}endstream\nendobj\n`);
  });
  const xref=pos;const count=5+pages.length*2;
  parts.push(Buffer.from(`xref\n0 ${count+1}\n0000000000 65535 f \n`+offsets.map(o=>String(o).padStart(10,"0")+" 00000 n \n").join("")+`trailer\n<< /Size ${count+1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`));
  return Buffer.concat(parts).toString("base64");
}


// Add-to-calendar (.ics) for a confirmed booking. Floating local time
// (no timezone is stored; the session time is local to the service
// location), so calendar apps show it at the booked local time.
// Privacy: candidate version carries no candidate contact/notes;
// provider version may include them (already in the provider email).
function icsEscape(v){return String(v??"").replace(/\\/g,"\\\\").replace(/;/g,"\\;").replace(/,/g,"\\,").replace(/\r?\n/g,"\\n");}
function icsFold(line){const out=[];let cur="";for(const ch of line){if(Buffer.byteLength(cur+ch)>73){out.push(cur);cur=" "+ch;}else cur+=ch;}out.push(cur);return out.join("\r\n");}
export function bookingIcs(b,{providerView=false}={}){
  const date=String(b.scheduled_date||"").replace(/-/g,"");
  const time=String(b.scheduled_time||"").slice(0,5).replace(":","");
  if(!/^\d{8}$/.test(date)||!/^\d{4}$/.test(time))return null;
  const start=new Date(Date.UTC(+date.slice(0,4),+date.slice(4,6)-1,+date.slice(6,8),+time.slice(0,2),+time.slice(2,4)));
  const end=new Date(start.getTime()+Math.max(15,+b.duration_min||60)*60000);
  const fmt=d=>d.toISOString().replace(/[-:]/g,"").slice(0,15);
  const place=locOf(b).label;
  const desc=[`Booking reference: ${String(b.id||"").slice(0,8)}`,
    providerView?`Candidate: ${b.candidate_name||""}${b.candidate_email?` (${b.candidate_email})`:""}${b.candidate_phone?` ${b.candidate_phone}`:""}`:`Reviewer: ${b.provider_name||""}`,
    ...(providerView&&b.notes?[`Candidate notes: ${b.notes}`]:[]),
    ...(locOf(b).notes?[`Location notes: ${locOf(b).notes}`]:[]),
    ...(rentalOf(b)?[`Drone rental: ${rentalOf(b).type} (${money(rentalOf(b).cents)}) — in person with the registered owner present, during the session only, not take-home. Candidate is responsible for damage.`]:[]),
    ...(b.location_name?[]:["Exact meeting location is provided by the reviewer after booking."]),
    `Manage: ${siteUrl()}${providerView?"/provider":"/bookings"}`,
    "Booked through Drone Map Canada (private marketplace, not Transport Canada)."].join("\n");
  const lines=["BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//Drone Map Canada//Booking//EN","CALSCALE:GREGORIAN","METHOD:PUBLISH","BEGIN:VEVENT",
    `UID:${b.id||date+time}@dronemapcanada.ca`,
    `DTSTAMP:${fmt(new Date())}Z`,`DTSTART:${fmt(start)}`,`DTEND:${fmt(end)}`,
    `SUMMARY:${icsEscape(`${b.service_title||"Drone Map Canada session"} — ${providerView?(b.candidate_name||"candidate"):(b.provider_name||"reviewer")}`)}`,
    ...(place?[`LOCATION:${icsEscape(place)}`]:[]),
    `DESCRIPTION:${icsEscape(desc)}`,"STATUS:CONFIRMED",`IMAGE;VALUE=URI:${siteUrl()}/logo.png`,"BEGIN:VALARM","TRIGGER:-PT24H","ACTION:DISPLAY","DESCRIPTION:Drone Map Canada session tomorrow","END:VALARM","END:VEVENT","END:VCALENDAR"];
  return {filename:"Drone-Map-Canada-booking.ics",content_type:"text/calendar",
    content:Buffer.from(lines.map(icsFold).join("\r\n")+"\r\n").toString("base64")};
}

export function bookingReceiptEmail({ booking }) {
  const b = booking;
  const subject = `Receipt / Reçu: ${b.service_title || "Drone Map Canada booking / réservation Drone Map Canada"}`;
  const html = layout("Booking confirmed — receipt", `
    <p>Thanks${b.candidate_name ? `, ${esc(b.candidate_name)}` : ""}. Your payment is received and held in escrow until your review is completed. A PDF receipt/invoice and a calendar file (.ics) are attached — open the calendar file to add this session to your calendar. The supplier of your service is shown below; Drone Map Canada is the booking marketplace through which you booked and paid.</p>
    ${rows([
      ["Supplier", supplierOf(b).name],
      ...(supplierOf(b).taxNumber ? [["Supplier tax number (GST/HST)", supplierOf(b).taxNumber]] : []),
      ...(supplierOf(b).place ? [["Supplier location", supplierOf(b).place]] : []),
      ["Candidate", b.candidate_name || "—"],
      ["Booking reference", String(b.id || "—").slice(0, 8)],
      ["Service", b.service_title || "—"],
      ["Reviewer", b.provider_name || "—"],
      ...locRows(b,false),
      ...rentalRows(b,false),
      ["Date", b.scheduled_date],
      ["Start time", String(b.scheduled_time || "").slice(0, 5)],
      ["Subtotal before tax (service + rental)", money(b.subtotal_cents ?? (splitBaseCents(b) - (b.tax_cents || 0)))],
      ...taxRows(b),
      ...(platformFeeOf(b) > 0
        ? [["Platform booking fee", money(platformFeeOf(b))]] : []),
      ["Total paid", money(b.total_cents)],
    ])}
    <p style="color:${MUTED}">Escrow: your payment is released only after the session is marked completed. If something goes wrong, you can raise a dispute from My bookings.</p>
    ${b.candidate_id ? btn("View my bookings", "/bookings")
      : `<p style="color:${MUTED}">You booked as a guest — no account needed. If you'd like to track this booking or leave a review later, you can optionally create an account using this same email address and the booking will appear in My bookings.</p>
    ${btn("Create an account (optional)", "/register")}`}`,
  "Réservation confirmée — reçu", `
    <p>Merci${b.candidate_name ? `, ${esc(b.candidate_name)}` : ""}. Votre paiement a été reçu et est conservé en fiducie jusqu'à la fin de votre revue. Un reçu/facture PDF et un fichier calendrier (.ics) sont joints à ce courriel — ouvrez le fichier calendrier pour ajouter cette séance à votre calendrier. Le fournisseur de votre service est indiqué ci-dessous; Drone Map Canada est la place de marché par laquelle vous avez réservé et payé.</p>
    ${rows([
      ["Fournisseur", supplierOf(b).name],
      ...(supplierOf(b).taxNumber ? [["Numéro de taxe du fournisseur (TPS/TVH)", supplierOf(b).taxNumber]] : []),
      ...(supplierOf(b).place ? [["Lieu du fournisseur", supplierOf(b).place]] : []),
      ["Candidat", b.candidate_name || "—"],
      ["Référence de réservation", String(b.id || "—").slice(0, 8)],
      ["Service", b.service_title || "—"],
      ["Examinateur", b.provider_name || "—"],
      ...locRows(b,true),
      ...rentalRows(b,true),
      ["Date", b.scheduled_date],
      ["Heure de début", String(b.scheduled_time || "").slice(0, 5)],
      ["Sous-total avant taxes (service + location)", money(b.subtotal_cents ?? (splitBaseCents(b) - (b.tax_cents || 0)))],
      ...taxRows(b),
      ...(platformFeeOf(b) > 0
        ? [["Frais de réservation de la plateforme", money(platformFeeOf(b))]] : []),
      ["Total payé", money(b.total_cents)],
    ])}
    <p style="color:${MUTED}">Fiducie : votre paiement n'est libéré qu'une fois la séance marquée comme terminée. Si quelque chose tourne mal, vous pouvez soulever un litige à partir de Mes réservations.</p>
    ${b.candidate_id ? btn("Voir mes réservations", "/bookings")
      : `<p style="color:${MUTED}">Vous avez réservé à titre d'invité — aucun compte n'est requis. Si vous souhaitez suivre cette réservation ou laisser un avis plus tard, vous pouvez, si vous le voulez, créer un compte avec cette même adresse courriel et la réservation apparaîtra dans Mes réservations.</p>
    ${btn("Créer un compte (facultatif)", "/register")}`}`);
  const supT = supplierOf(b);
  const text = `Receipt/invoice — Supplier: ${supT.name}${supT.taxNumber ? ` (tax number ${supT.taxNumber})` : ""}. ${b.service_title} with ${b.provider_name}, ${b.scheduled_date} ${String(b.scheduled_time || "").slice(0, 5)}. Total paid ${money(b.total_cents)} (held in escrow until completion).${rentalText(b,false)} ${siteUrl()}/bookings\n\n--- Français ---\nReçu — ${b.service_title} avec ${b.provider_name}, le ${b.scheduled_date} à ${String(b.scheduled_time || "").slice(0, 5)}. Total payé : ${money(b.total_cents)} (conservé en fiducie jusqu'à la fin de la séance).${rentalText(b,true)} ${siteUrl()}/bookings`;
  return { subject, html, text, attachments:[{filename:"Drone-Map-Canada-receipt.pdf",content:receiptPdf(b)},...(bookingIcs(b)?[bookingIcs(b)]:[])] };
}

export function providerBookingEmail({ booking }) {
  const b = booking;
  const subject = `New booking: ${b.service_title || "session"} on ${b.scheduled_date} / Nouvelle réservation : ${b.service_title || "séance"} le ${b.scheduled_date}`;
  const html = layout("You have a new booking", `
    <p>${esc(b.candidate_name || "A pilot")} booked and paid for a session with you. Payment is held in escrow and released after you mark the session completed. A calendar file (.ics) is attached — open it to add this session to your calendar.</p>
    ${rows([
      ["Service", b.service_title || "—"],
      ["Candidate", b.candidate_name || "—"],
      ["Candidate email", b.candidate_email || "—"],
      ["Candidate phone", b.candidate_phone || "—"],
      ["Date", b.scheduled_date],
      ["Start time", String(b.scheduled_time || "").slice(0, 5)],
      ...locRows(b,false),
      ...rentalRows(b,false),
      ...(b.aircraft ? [["Aircraft", b.aircraft]] : []),
      ["Total paid by candidate", money(b.total_cents)],
      ...(platformFeeOf(b) > 0
        ? [["Platform booking fee (retained by platform)", money(platformFeeOf(b))],
           ["Amount split 70/30 (service + tax)", money(splitBaseCents(b))]]
        : [["Split 70% reviewer / 25% province / 5% platform", money(splitBaseCents(b))],
           ["Platform share retained (5%, covers Stripe fees)", money(splitBooking(b).platformCents)]]),
    ])}
    ${b.notes ? `<p><strong>Candidate notes:</strong> ${esc(b.notes)}</p>` : ""}
    ${btn("Open My Dashboard", "/provider")}`,
  "Vous avez une nouvelle réservation", `
    <p>${esc(b.candidate_name || "Un pilote")} a réservé et payé une séance avec vous. Le paiement est conservé en fiducie et libéré une fois que vous aurez marqué la séance comme terminée. Un fichier calendrier (.ics) est joint — ouvrez-le pour ajouter cette séance à votre calendrier.</p>
    ${rows([
      ["Service", b.service_title || "—"],
      ["Candidat", b.candidate_name || "—"],
      ["Courriel du candidat", b.candidate_email || "—"],
      ["Téléphone du candidat", b.candidate_phone || "—"],
      ["Date", b.scheduled_date],
      ["Heure de début", String(b.scheduled_time || "").slice(0, 5)],
      ...locRows(b,true),
      ...rentalRows(b,true),
      ...(b.aircraft ? [["Aéronef", b.aircraft]] : []),
      ["Total payé par le candidat", money(b.total_cents)],
      ...(platformFeeOf(b) > 0
        ? [["Frais de réservation de la plateforme (conservés par la plateforme)", money(platformFeeOf(b))],
           ["Montant réparti 70/30 (service + taxes)", money(splitBaseCents(b))]]
        : [["Répartition 70 % examinateur / 25 % province / 5 % plateforme", money(splitBaseCents(b))],
           ["Part de la plateforme conservée (5 %, couvre les frais Stripe)", money(splitBooking(b).platformCents)]]),
    ])}
    ${b.notes ? `<p><strong>Notes du candidat :</strong> ${esc(b.notes)}</p>` : ""}
    ${btn("Ouvrir votre tableau de bord", "/provider")}`);
  const text = `New booking: ${b.service_title}, ${b.scheduled_date} ${String(b.scheduled_time || "").slice(0, 5)}, candidate ${b.candidate_name || ""}, email ${b.candidate_email || ""}, phone ${b.candidate_phone || ""}.${b.notes ? ` Candidate notes: ${b.notes}` : ""}${rentalText(b,false)} ${siteUrl()}/provider\n\n--- Français ---\nNouvelle réservation : ${b.service_title}, le ${b.scheduled_date} à ${String(b.scheduled_time || "").slice(0, 5)}, candidat : ${b.candidate_name || ""}, courriel : ${b.candidate_email || ""}, téléphone : ${b.candidate_phone || ""}.${b.notes ? ` Notes du candidat : ${b.notes}` : ""}${rentalText(b,true)} ${siteUrl()}/provider`;
  return { subject, html, text, ...(bookingIcs(b,{providerView:true})?{attachments:[bookingIcs(b,{providerView:true})]}:{}) };
}

export function adminBookingEmail({ booking }) {
  const b = booking;
  const subject = `New booking (admin): ${b.service_title || "session"} on ${b.scheduled_date} / Nouvelle réservation (admin) : ${b.service_title || "séance"} le ${b.scheduled_date}`;
  const html = layout("New booking — admin copy", `
    <p>A candidate booked and paid. Payment is held in escrow until the session is marked completed. Candidate contact details below are private — for the assigned reviewer and platform admin only.</p>
    ${rows([
      ["Service", b.service_title || "—"],
      ["Reviewer", b.provider_name || "—"],
      ["Candidate", b.candidate_name || "—"],
      ["Candidate email", b.candidate_email || "—"],
      ["Candidate phone", b.candidate_phone || "—"],
      ["Date", b.scheduled_date],
      ["Start time", String(b.scheduled_time || "").slice(0, 5)],
      ...locRows(b,false),
      ...rentalRows(b,false),
      ["Total paid by candidate", money(b.total_cents)],
    ])}
    ${b.notes ? `<p><strong>Candidate notes:</strong> ${esc(b.notes)}</p>` : ""}
    ${btn("Open admin panel", "/platform?tab=transactions")}`,
  "Nouvelle réservation — copie admin", `
    <p>Un candidat a réservé et payé. Le paiement est conservé en fiducie jusqu'à la fin de la séance. Les coordonnées du candidat ci-dessous sont privées — pour l'examinateur assigné et l'administrateur de la plateforme seulement.</p>
    ${rows([
      ["Service", b.service_title || "—"],
      ["Examinateur", b.provider_name || "—"],
      ["Candidat", b.candidate_name || "—"],
      ["Courriel du candidat", b.candidate_email || "—"],
      ["Téléphone du candidat", b.candidate_phone || "—"],
      ["Date", b.scheduled_date],
      ["Heure de début", String(b.scheduled_time || "").slice(0, 5)],
      ...locRows(b,true),
      ...rentalRows(b,true),
      ["Total payé par le candidat", money(b.total_cents)],
    ])}
    ${b.notes ? `<p><strong>Notes du candidat :</strong> ${esc(b.notes)}</p>` : ""}
    ${btn("Ouvrir le panneau d'administration", "/platform?tab=transactions")}`);
  const text = `New booking (admin): ${b.service_title}, ${b.scheduled_date} ${String(b.scheduled_time || "").slice(0, 5)}, reviewer ${b.provider_name || ""}, candidate ${b.candidate_name || ""}, email ${b.candidate_email || ""}, phone ${b.candidate_phone || ""}.${b.notes ? ` Candidate notes: ${b.notes}` : ""}${rentalText(b,false)} ${siteUrl()}/platform?tab=transactions\n\n--- Français ---\nNouvelle réservation (admin) : ${b.service_title}, le ${b.scheduled_date} à ${String(b.scheduled_time || "").slice(0, 5)}, examinateur : ${b.provider_name || ""}, candidat : ${b.candidate_name || ""}, courriel : ${b.candidate_email || ""}, téléphone : ${b.candidate_phone || ""}.${b.notes ? ` Notes du candidat : ${b.notes}` : ""}${rentalText(b,true)} ${siteUrl()}/platform?tab=transactions`;
  return { subject, html, text };
}

export function payoutReleasedEmail({ payout, booking, share }) {
  const isProvider = share !== "admin";
  const split = booking ? splitBooking(booking) : null;
  const provincePct = split?.provincePct ?? payout.province_pct ?? 25;
  const splitLabel = provincePct === 30 ? "70/30" : "70/25/5";
  const amount = isProvider ? payout.provider_cents : payout.admin_cents;
  const subject = `Payout released / Versement libéré: ${money(amount)}`;
  const html = layout("Your payout is on its way", `
    <p>Your ${isProvider ? "70% reviewer" : `${provincePct}% provincial admin`} share for a completed booking has been released via Stripe. It typically arrives in your bank account within a few business days, depending on your bank.</p>
    ${rows([
      ["Service", booking?.service_title || "—"],
      ["Province", payout.province || booking?.province || "—"],
      [`Booking amount split ${splitLabel} (service + tax${provincePct === 30 ? ", excl. platform fee" : ""})`, money(payout.gross_cents)],
      ...(booking && platformFeeOf(booking) > 0
        ? [["Platform booking fee (retained by platform)", money(platformFeeOf(booking))],
           ["Total paid by candidate", money(booking.total_cents)]]
        : split ? [["Platform share retained (5%, covers Stripe fees)", money(split.platformCents)],
           ["Total paid by candidate", money(booking.total_cents)]] : []),
      ["Your share", money(amount)],
    ])}
    ${btn(isProvider ? "Open My Dashboard" : "Open province desk", isProvider ? "/provider" : "/admin")}`,
  "Votre versement est en route", `
    <p>Votre ${isProvider ? "part d'examinateur de 70 %" : `part d'administrateur provincial de ${provincePct} %`} pour une réservation terminée a été libérée par l'entremise de Stripe. Elle arrive habituellement dans votre compte bancaire dans un délai de quelques jours ouvrables, selon votre institution financière.</p>
    ${rows([
      ["Service", booking?.service_title || "—"],
      ["Province", payout.province || booking?.province || "—"],
      [`Montant de la réservation réparti ${splitLabel} (service + taxes${provincePct === 30 ? ", hors frais de plateforme" : ""})`, money(payout.gross_cents)],
      ...(booking && platformFeeOf(booking) > 0
        ? [["Frais de réservation de la plateforme (conservés par la plateforme)", money(platformFeeOf(booking))],
           ["Total payé par le candidat", money(booking.total_cents)]]
        : split ? [["Part de la plateforme conservée (5 %, couvre les frais Stripe)", money(split.platformCents)],
           ["Total payé par le candidat", money(booking.total_cents)]] : []),
      ["Votre part", money(amount)],
    ])}
    ${btn(isProvider ? "Ouvrir votre tableau de bord" : "Ouvrir le bureau provincial", isProvider ? "/provider" : "/admin")}`);
  const text = `Payout released: ${money(amount)} for ${booking?.service_title || "a completed booking"}. ${siteUrl()}${isProvider ? "/provider" : "/admin"}\n\n--- Français ---\nVersement libéré : ${money(amount)} pour ${booking?.service_title || "une réservation terminée"}. ${siteUrl()}${isProvider ? "/provider" : "/admin"}`;
  return { subject, html, text };
}

export function payoutSetupEmail({ name, role, province, url }) {
  const isAdmin = role === "province_admin";
  const share = isAdmin ? "25% provincial admin share" : "70% reviewer share";
  const shareFr = isAdmin ? "part d'administrateur provincial de 25 %" : "part d'examinateur de 70 %";
  const subject = "Set up payouts: link your bank account to Drone Map Canada / Configurez vos versements : liez votre compte bancaire à Drone Map Canada";
  const html = layout("Link your financial institution to get paid", `
    <p>Hi${name ? ` ${esc(name)}` : ""} — you're set up as a
    ${isAdmin ? `provincial admin${province ? ` for ${esc(province)}` : ""}` : "reviewer"}
    on Drone Map Canada. One last step before we can pay you your ${share}:
    link your bank account through Stripe, our secure payment partner.</p>
    <p>Stripe will ask for your identity details and your financial
    institution / bank account information. Drone Map Canada never sees or
    stores your bank details.</p>
    ${url ? `<p style="margin:24px 0"><a href="${esc(url)}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px;display:inline-block">Link my bank account securely</a></p>
    <p style="color:${MUTED}">Sign in, then use the “Set up payouts” button in your
    ${isAdmin ? "province desk" : "reviewer dashboard"} — Stripe's secure setup opens from there.</p>`
    : btn("Set up payouts", isAdmin ? "/admin" : "/provider")}
    <p style="color:${MUTED}">Payouts are released as soon as a session is
    marked completed, then sent to your bank automatically.</p>`,
  "Liez votre institution financière pour être payé", `
    <p>Bonjour${name ? ` ${esc(name)}` : ""} — vous êtes configuré comme
    ${isAdmin ? `administrateur provincial${province ? ` pour ${esc(province)}` : ""}` : "examinateur"}
    sur Drone Map Canada. Il ne reste qu'une étape avant que nous puissions vous verser votre ${shareFr} :
    liez votre compte bancaire par l'entremise de Stripe, notre partenaire de paiement sécurisé.</p>
    <p>Stripe vous demandera vos renseignements d'identité ainsi que les
    renseignements sur votre institution financière / votre compte bancaire. Drone Map Canada ne voit ni ne
    conserve jamais vos coordonnées bancaires.</p>
    ${url ? `<p style="margin:24px 0"><a href="${esc(url)}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px;display:inline-block">Lier mon compte bancaire en toute sécurité</a></p>
    <p style="color:${MUTED}">Connectez-vous, puis utilisez le bouton « Configurer les versements » dans votre
    ${isAdmin ? "bureau provincial" : "tableau de bord d'examinateur"} — la configuration sécurisée de Stripe s'ouvrira à partir de là.</p>`
    : btn("Configurer les versements", isAdmin ? "/admin" : "/provider")}
    <p style="color:${MUTED}">Les versements sont libérés dès qu'une séance est
    marquée comme terminée, puis envoyés automatiquement à votre institution financière.</p>`);
  const text = `Link your bank account to get paid your ${share} on Drone Map Canada: sign in at ${url || siteUrl() + (isAdmin ? "/admin" : "/provider")} and use the Set up payouts button (secure Stripe setup).\n\n--- Français ---\nLiez votre compte bancaire pour recevoir votre ${shareFr} sur Drone Map Canada : connectez-vous à ${url || siteUrl() + (isAdmin ? "/admin" : "/provider")} et utilisez le bouton « Configurer les versements » (configuration sécurisée de Stripe).`;
  return { subject, html, text };
}

function inviteGreeting(name, companyName) {
  const clean = (v) => String(v || "").trim().replace(/\s+/g, " ").slice(0, 160);
  const first = clean(name).split(" ")[0] || "";
  const company = clean(companyName);
  return {
    first, company,
    en: first && company ? `Hi ${first} from ${company}`
      : first ? `Hi ${first}`
      : company ? `Hi ${company} team` : "Hi there",
    fr: first && company ? `Bonjour ${first} de ${company}`
      : first ? `Bonjour ${first}`
      : company ? `Bonjour à l'équipe de ${company}` : "Bonjour",
    subjectName: first || company || "",
  };
}

export function providerInviteEmail({ name, companyName, city, province, url }) {
  const greet = inviteGreeting(name, companyName);
  const subject = `${greet.subjectName ? `${greet.subjectName}, your` : "Your"} Drone Map Canada reviewer invite / Votre invitation d'examinateur Drone Map Canada`;
  const claimUrl = url || `${siteUrl()}/register`;
  const claimBtn = (label, fr = false) => `<p style="margin:24px 0"><a href="${esc(fr ? withLangFr(claimUrl) : claimUrl)}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px;display:inline-block">${esc(label)}</a></p>`;
  const html = layout("Your reviewer profile is ready to claim", `
    <p>${esc(greet.en)} — a reviewer profile${city ? ` in ${esc(city)}, ${esc(province || "")}` : ""}
    has been created for you on Drone Map Canada. Pilots can find you on the
    map and book a session with you.</p>
    <p><strong>To claim it:</strong> use the button below and create your account
    with this email address — your profile and dashboard link to you automatically,
    and a short checklist guides you through the rest (certificate, services,
    bank payouts). You receive 70% of each booking total after completion.</p>
    ${claimBtn("Claim my profile & create account")}
    <p style="color:${MUTED}">Add hello@dronemapcanada.ca to your contacts so our emails don't land in junk. This invite link expires in 30 days. Need help? Just reply to this email.</p>`,
  "Votre profil d'examinateur est prêt à être réclamé", `
    <p>${esc(greet.fr)} — un profil d'examinateur${city ? ` à ${esc(city)}, ${esc(province || "")}` : ""}
    a été créé pour vous sur Drone Map Canada. Les pilotes peuvent vous trouver sur la
    carte et réserver une séance avec vous.</p>
    <p><strong>Pour le réclamer :</strong> utilisez le bouton ci-dessous et créez votre compte
    avec cette adresse courriel — votre profil et votre tableau de bord seront automatiquement liés à votre compte,
    et une courte liste vous guidera pour la suite (certificat, services,
    versements bancaires). Vous recevez 70 % du total de chaque réservation une fois la séance terminée.</p>
    ${claimBtn("Réclamer mon profil et créer un compte", true)}
    <p style="color:${MUTED}">Ajoutez hello@dronemapcanada.ca à vos contacts pour que nos courriels n'aboutissent pas dans les indésirables. Ce lien d'invitation expire dans 30 jours. Besoin d'aide? Répondez simplement à ce courriel.</p>`);
  const text = `${greet.en},\n\nClaim your Drone Map Canada reviewer profile: ${claimUrl} — create your account with this email address and your profile links automatically. Link expires in 30 days; add hello@dronemapcanada.ca to your contacts.\n\n--- Français ---\n${greet.fr},\n\nRéclamez votre profil d'examinateur Drone Map Canada : ${withLangFr(claimUrl)} — créez votre compte avec cette adresse courriel et votre profil sera lié automatiquement. Le lien expire dans 30 jours; ajoutez hello@dronemapcanada.ca à vos contacts.`;
  return { subject, html, text, listUnsubscribe: true };
}

export function inviteEmail({ name, companyName, role, province, url, existing, referrerName }) {
  const greet = inviteGreeting(name, companyName);
  // A "candidate" invite is a customer account (booking reviews) —
  // never call it a pilot invite: Hire a Pilot is a separate network
  // with its own pilot account type.
  const what = role === "province_admin"
    ? `provincial admin${province ? ` for ${province}` : ""}`
    : role === "platform_admin" ? "platform admin"
    : role === "provider" ? "reviewer"
    : role === "pilot" ? "pilot" : "customer";
  const whatFr = role === "province_admin"
    ? `administrateur provincial${province ? ` pour ${province}` : ""}`
    : role === "platform_admin" ? "administrateur de la plateforme"
    : role === "provider" ? "examinateur"
    : role === "pilot" ? "pilote" : "client";
  const subject = `${greet.subjectName ? `${greet.subjectName}, your` : "Your"} Drone Map Canada ${what} invite / Votre invitation Drone Map Canada`;
  const next = role === "platform_admin"
    ? `<p>When you ${existing ? "sign in" : "create your account"} with this email address, you'll have full platform admin access to Drone Map Canada.</p>`
    : role === "province_admin"
    ? `<p>When you ${existing ? "sign in" : "create your account"} with this email address, your province desk${province ? ` for ${esc(province)}` : ""} is assigned to you automatically. You'll then get a secure link to connect your bank account so your 25% provincial share can be paid to you.</p>`
    : role === "provider"
    ? `<p>When you ${existing ? "sign in" : "create your account"} with this email address, a short checklist guides you through your reviewer profile, services, and bank payouts. Pilots can then find you on the map and book — you receive 70% of each booking total after completion.</p>`
    : role === "pilot"
    ? `<p>${existing ? "Sign in" : "Create your account"} with this email address, then build your free Hire a Pilot profile — add the drone services you offer, your service city, and your own prices so companies can request a quote from you.</p>`
    : `<p>${existing ? "Sign in" : "Create your account"} with this email address to find a verified Canadian drone flight reviewer near you, book a time, and pay securely — your payment is held in escrow until your session is completed.</p>`;
  const nextFr = role === "platform_admin"
    ? `<p>Lorsque vous ${existing ? "vous connecterez" : "créerez votre compte"} avec cette adresse courriel, vous aurez un accès complet d'administrateur de la plateforme à Drone Map Canada.</p>`
    : role === "province_admin"
    ? `<p>Lorsque vous ${existing ? "vous connecterez" : "créerez votre compte"} avec cette adresse courriel, votre bureau provincial${province ? ` pour ${esc(province)}` : ""} vous sera attribué automatiquement. Vous recevrez ensuite un lien sécurisé pour lier votre compte bancaire afin que votre part provinciale de 25 % puisse vous être payée.</p>`
    : role === "provider"
    ? `<p>Lorsque vous ${existing ? "vous connecterez" : "créerez votre compte"} avec cette adresse courriel, une courte liste vous guidera pour votre profil d'examinateur, vos services et vos versements bancaires. Les pilotes pourront ensuite vous trouver sur la carte et réserver — vous recevez 70 % du total de chaque réservation une fois la séance terminée.</p>`
    : role === "pilot"
    ? `<p>${existing ? "Connectez-vous" : "Créez votre compte"} avec cette adresse courriel, puis créez votre profil gratuit Embaucher un pilote — ajoutez les services de drone que vous offrez, votre ville de service et vos propres prix afin que les entreprises puissent vous demander une soumission.</p>`
    : `<p>${existing ? "Connectez-vous" : "Créez votre compte"} avec cette adresse courriel pour trouver un examinateur canadien vérifié en revue de vol de drone près de chez vous, réserver un moment et payer en toute sécurité — votre paiement est conservé en fiducie jusqu'à la fin de votre séance.</p>`;
  const html = layout(`You're invited${greet.subjectName ? `, ${greet.subjectName}` : ""}`, `
    <p>${esc(greet.en)},</p>
    <p>You've been invited to join <strong>Drone Map Canada</strong> as a <strong>${esc(what)}</strong>.${referrerName ? ` <strong>${esc(referrerName)}</strong>, a reviewer on Drone Map Canada, referred you.` : ""}</p>
    ${next}
    <p style="margin:24px 0"><a href="${esc(url)}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px;display:inline-block">${existing ? "Sign in to Drone Map Canada" : "Accept invite & create account"}</a></p>
    <p style="color:${MUTED}">Use this email address when you sign up so your invite is applied automatically.${existing ? "" : " This invite link expires in 30 days."} Add hello@dronemapcanada.ca to your contacts so our emails don't land in junk. Need help? Just reply to this email. If you weren't expecting this invitation, you can ignore it.</p>`,
  `Vous êtes invité${greet.subjectName ? `, ${greet.subjectName}` : ""}`, `
    <p>${esc(greet.fr)},</p>
    <p>Vous avez été invité à vous joindre à <strong>Drone Map Canada</strong> — rôle : <strong>${esc(whatFr)}</strong>.${referrerName ? ` <strong>${esc(referrerName)}</strong>, examinateur sur Drone Map Canada, vous a recommandé.` : ""}</p>
    ${nextFr}
    <p style="margin:24px 0"><a href="${esc(withLangFr(url))}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px;display:inline-block">${existing ? "Se connecter à Drone Map Canada" : "Accepter l'invitation et créer un compte"}</a></p>
    <p style="color:${MUTED}">Utilisez cette adresse courriel lorsque vous vous inscrirez afin que votre invitation soit appliquée automatiquement.${existing ? "" : " Ce lien d'invitation expire dans 30 jours."} Ajoutez hello@dronemapcanada.ca à vos contacts pour que nos courriels n'aboutissent pas dans les indésirables. Besoin d'aide? Répondez simplement à ce courriel. Si vous ne vous attendiez pas à cette invitation, vous pouvez l'ignorer.</p>`);
  const text = `${greet.en},\n\nYou're invited to join Drone Map Canada as a ${what}.${referrerName ? ` ${referrerName}, a reviewer on Drone Map Canada, referred you.` : ""} ${existing ? "Sign in" : "Create your account"} with this email address: ${url}${existing ? "" : " (link expires in 30 days)"} Add hello@dronemapcanada.ca to your contacts.\n\n--- Français ---\n${greet.fr},\n\nVous êtes invité à vous joindre à Drone Map Canada — rôle : ${whatFr}.${referrerName ? ` ${referrerName}, examinateur sur Drone Map Canada, vous a recommandé.` : ""} ${existing ? "Connectez-vous" : "Créez votre compte"} avec cette adresse courriel : ${withLangFr(url)}${existing ? "" : " (le lien expire dans 30 jours)"} Ajoutez hello@dronemapcanada.ca à vos contacts.`;
  return { subject, html, text, listUnsubscribe: true };
}

// Signed, expiring review link emailed after completion: candidate
// (incl. guests) can review without an account; review stays pending
// until platform admin screens it. Token = HMAC over booking+email+exp.
export function reviewLinkFor(booking) {
  const secret = env("REVIEW_LINK_SECRET") || env("CRON_SECRET") ||
    env("SUPABASE_SERVICE_ROLE_KEY");
  if (!secret || !booking?.id || !booking?.candidate_email) return null;
  const exp = Math.floor(Date.now() / 1000) + 90 * 24 * 3600;
  const payload = `${booking.id}.${String(booking.candidate_email).toLowerCase()}.${exp}`;
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return `/review?booking=${encodeURIComponent(booking.id)}&exp=${exp}&token=${sig}`;
}
export function verifyReviewToken(booking, exp, token) {
  const secret = env("REVIEW_LINK_SECRET") || env("CRON_SECRET") ||
    env("SUPABASE_SERVICE_ROLE_KEY");
  if (!secret || !booking?.candidate_email || !exp || !token) return false;
  if (Number(exp) < Math.floor(Date.now() / 1000)) return false;
  const payload = `${booking.id}.${String(booking.candidate_email).toLowerCase()}.${exp}`;
  const expected = Buffer.from(
    crypto.createHmac("sha256", secret).update(payload).digest("hex"));
  const got = Buffer.from(String(token));
  return got.length === expected.length && crypto.timingSafeEqual(expected, got);
}
export const adminEmail = () =>
  env("ADMIN_EMAIL") || env("EMAIL_REPLY_TO") || "admin@dronemapcanada.ca";

// New-provider alert to platform admin + province desk: someone
// started reviewer onboarding or created a profile and still needs
// verification / Stripe setup before they are bookable.
export function newProviderAlertEmail({ stage, name, email, city, province, missing }) {
  const created = stage === "profile_created";
  const missEn = { profile: "Reviewer profile not created yet",
    claim: "Profile not claimed by an account yet",
    certificate: "Certificate number / PDF not added yet",
    verify: "Credentials not verified yet",
    services: "No services yet", services_active: "Services still paused",
    availability: "Availability not set yet",
    stripe: "Stripe payout setup not complete",
    tax: "Tax legal name / number incomplete",
    suspended: "Profile suspended" };
  const missFr = { profile: "Profil d'examinateur pas encore créé",
    claim: "Profil pas encore réclamé par un compte",
    certificate: "Numéro / PDF du certificat pas encore ajouté",
    verify: "Qualifications pas encore vérifiées",
    services: "Aucun service pour le moment",
    services_active: "Services encore en pause",
    availability: "Disponibilités pas encore définies",
    stripe: "Configuration des versements Stripe incomplète",
    tax: "Nom légal / numéro de taxe incomplet",
    suspended: "Profil suspendu" };
  const list = (map) => (missing || []).map((m) => map[m] || m);
  const where = [city, province].filter(Boolean).join(", ") || "Province not chosen yet";
  const subject = created
    ? `New provider profile: ${name || email} (${where}) — verification needed / Nouveau profil de fournisseur : ${name || email} (${where}) — vérification requise`
    : `New provider started onboarding: ${name || email} / Nouveau fournisseur a commencé son inscription : ${name || email}`;
  const html = layout(created ? "A new provider needs verification" : "A new provider started onboarding", `
    <p>${created
      ? "A reviewer just created their provider profile. They are <strong>not bookable yet</strong> — please check their credentials, then verify them in Admin → People & onboarding → Onboarding."
      : "Someone just started reviewer onboarding but has <strong>not created their profile yet</strong>. They now appear in Admin → People & onboarding → Onboarding so you can follow up."}</p>
    ${rows([
      ["Name", name || "—"], ["Email", email || "—"],
      ["Location", where],
      ["Still needed", list(missEn).join("; ") || "—"],
    ])}
    ${btn("Open Admin → Onboarding", "/platform?tab=onboarding")}
    <p style="color:${MUTED}">Provincial admins receive this for their own province; the platform admin receives every new provider.</p>`,
  created ? "Un nouveau fournisseur doit être vérifié" : "Un nouveau fournisseur a commencé son inscription", `
    <p>${created
      ? "Un examinateur vient de créer son profil de fournisseur. Il ne peut <strong>pas encore recevoir de réservations</strong> — vérifiez ses qualifications, puis approuvez-le dans Administration → Personnes et inscription → Inscription."
      : "Quelqu'un vient de commencer son inscription comme examinateur, mais n'a <strong>pas encore créé son profil</strong>. Il apparaît maintenant dans Administration → Personnes et inscription → Inscription, pour que vous puissiez faire un suivi."}</p>
    ${rows([
      ["Nom", name || "—"], ["Courriel", email || "—"],
      ["Lieu", where],
      ["Reste à faire", list(missFr).join("; ") || "—"],
    ])}
    ${btn("Ouvrir Administration → Inscription", "/platform?tab=onboarding")}
    <p style="color:${MUTED}">Les administrateurs provinciaux reçoivent cet avis pour leur province; l'administrateur de la plateforme reçoit chaque nouveau fournisseur.</p>`);
  const text = `${created ? "New provider profile" : "New provider started onboarding"}: ${name || ""} <${email || ""}> (${where}). Still needed: ${list(missEn).join("; ")}. Admin: ${siteUrl()}/platform?tab=onboarding\n\n--- Français ---\n${created ? "Nouveau profil de fournisseur" : "Nouveau fournisseur a commencé son inscription"} : ${name || ""} <${email || ""}> (${where}). Reste à faire : ${list(missFr).join("; ")}. Administration : ${siteUrl()}/platform?tab=onboarding`;
  return { subject, html, text };
}

// Admin/provincial-admin reminder to an incomplete provider, sent
// server-side from hello@dronemapcanada.ca (reply-to admin@) — never
// via the admin's own mail client. Steps are derived server-side
// from the live onboarding record, not client input.
export function onboardingReminderEmail({ name, missing, path: nextPath }) {
  const stepsEn = {
    profile: "Create your reviewer profile: sign in and tap Become a reviewer / My Dashboard → Start onboarding.",
    claim: "Claim your reviewer profile: sign in with this email address and open My Dashboard → Start onboarding so the profile links to your account.",
    certificate: "Add your pilot certificate number and PDF in My Dashboard → Profile → Pilot certificate. Why: this lets us verify your flight-reviewer rating before listings go live. It stays private — never public, only you and the platform admin can view it. On your phone, choose the PDF from Files or a scan; you can save the number first and return for the PDF.",
    verify: "Verification is pending on our side — we will verify your credentials; no action needed from you unless we reply asking for documents.",
    suspended: "Your profile is currently suspended — please reply to this email so we can resolve it with you.",
    services: "Add your services and set your own prices in My Dashboard → Services — no services are added automatically. If you are an authorized ROC-A examiner, tick the ROC-A Examiner checkbox there and add the ROC-A Exam at your price.",
    services_active: "Switch your services on in My Dashboard → Services — they are still paused, so candidates cannot book you yet.",
    availability: "Set your available days and hours in My Dashboard → Availability, then save.",
    stripe: "Link your bank for payouts in My Dashboard → Overview → Payout setup. Why: Stripe verifies your identity and pays your 70% share directly to your bank. You enter identity and bank transit/account numbers directly with Stripe — Drone Map Canada never sees or stores your full bank details. About 5 minutes, no Stripe account of your own, and you can pause and resume from your checklist.",
    tax: "Complete your tax details in My Dashboard → Profile → Taxes: legal/company name and tax number are required to charge GST/HST/PST.",
  };
  const stepsFr = {
    profile: "Créez votre profil d'examinateur : connectez-vous et touchez Devenir examinateur / Mon tableau de bord → Commencer l'inscription.",
    claim: "Réclamez votre profil d'examinateur : connectez-vous avec cette adresse courriel et ouvrez Mon tableau de bord → Commencer l'inscription pour lier le profil à votre compte.",
    certificate: "Ajoutez votre numéro de certificat de pilote et le PDF dans Mon tableau de bord → Profil → Certificat de pilote. Pourquoi : cela nous permet de vérifier votre qualification d'évaluateur de vol avant la mise en ligne de vos annonces. Cela reste privé — jamais public; seuls vous et l'administrateur de la plateforme pouvez le voir. Sur votre téléphone, choisissez le PDF dans Fichiers ou une numérisation; vous pouvez enregistrer le numéro d'abord et revenir pour le PDF.",
    verify: "La vérification est en cours de notre côté — nous vérifierons vos qualifications; aucune action requise de votre part, sauf si nous vous demandons des documents.",
    suspended: "Votre profil est actuellement suspendu — répondez à ce courriel pour que nous puissions régler la situation avec vous.",
    services: "Ajoutez vos services et fixez vos propres prix dans Mon tableau de bord → Services — aucun service n'est ajouté automatiquement. Si vous êtes un examinateur ROC-A autorisé, cochez la case Examinateur ROC-A et ajoutez l'examen ROC-A à votre prix.",
    services_active: "Activez vos services dans Mon tableau de bord → Services — ils sont encore en pause, les candidats ne peuvent donc pas encore réserver avec vous.",
    availability: "Définissez vos jours et heures de disponibilité dans Mon tableau de bord → Disponibilités, puis enregistrez.",
    stripe: "Liez votre compte bancaire pour les versements dans Mon tableau de bord → Aperçu → Configuration des versements. Pourquoi : Stripe vérifie votre identité et verse votre part de 70 % directement dans votre compte bancaire. Vous saisissez vos renseignements d'identité et vos numéros de transit et de compte directement chez Stripe — Drone Map Canada ne voit ni ne conserve jamais vos coordonnées bancaires complètes. Environ 5 minutes, sans compte Stripe personnel; vous pouvez faire une pause et reprendre depuis votre liste.",
    tax: "Complétez vos renseignements fiscaux dans Mon tableau de bord → Profil → Taxes : le nom légal/de l'entreprise et le numéro de taxe sont requis pour facturer la TPS, la TVH ou la TVP.",
  };
  const list = (map) => (missing || []).map((m) => map[m]).filter(Boolean);
  const en = list(stepsEn), fr = list(stepsFr);
  const needsProfile = (missing || []).some((m) => m === "profile" || m === "claim");
  const path = nextPath || (needsProfile ? "/onboarding" : "/provider");
  const first = String(name || "").trim().split(/\s+/)[0];
  const subject = "Finish setting up your Drone Map Canada reviewer profile / Terminez la configuration de votre profil d'examinateur Drone Map Canada";
  const html = layout("You're almost bookable" + (first ? `, ${first}` : ""), `
    <p>Thanks for joining Drone Map Canada. Your progress is saved — pick up where you left off, one step at a time. These are the steps still needed before candidates can book and pay you:</p>
    <ol style="line-height:1.7">${en.map((x) => `<li>${esc(x)}</li>`).join("")}</ol>
    ${btn(needsProfile ? "Finish onboarding" : "Open My Dashboard", path)}
    <p style="color:${MUTED}">Stuck or unsure? Reply to this email or write to hello@dronemapcanada.ca — response goal: within one business day.</p>`,
  "Vous êtes presque prêt à recevoir des réservations" + (first ? `, ${first}` : ""), `
    <p>Merci de vous être joint à Drone Map Canada. Votre progression est enregistrée — reprenez où vous vous étiez arrêté, une étape à la fois. Voici les étapes restantes avant que les candidats puissent réserver et vous payer :</p>
    <ol style="line-height:1.7">${fr.map((x) => `<li>${esc(x)}</li>`).join("")}</ol>
    ${btn(needsProfile ? "Terminer l'inscription" : "Ouvrir votre tableau de bord", path)}
    <p style="color:${MUTED}">Bloqué ou incertain? Répondez à ce courriel ou écrivez à hello@dronemapcanada.ca — objectif de réponse : dans un jour ouvrable.</p>`);
  const text = `Hi${first ? ` ${first}` : ""}, a few steps are still needed before candidates can book you on Drone Map Canada:\n- ${en.join("\n- ")}\nContinue: ${siteUrl()}${path} — stuck or unsure? Reply or write to hello@dronemapcanada.ca (response goal: within one business day).\n\n--- Français ---\nBonjour${first ? ` ${first}` : ""}, il reste quelques étapes avant que les candidats puissent réserver avec vous sur Drone Map Canada :\n- ${fr.join("\n- ")}\nContinuer : ${siteUrl()}${path} — bloqué ou incertain? Répondez ou écrivez à hello@dronemapcanada.ca (objectif de réponse : dans un jour ouvrable).`;
  return { subject, html, text, listUnsubscribe: true };
}


export function disputeAlertEmail({ booking, reason, source, payoutStatus }) {
  const b = booking;
  const subject = `Dispute raised: ${b.service_title || "booking"} — admin action needed / Litige soulevé : ${b.service_title || "réservation"} — action de l'administrateur requise`;
  const html = layout("A dispute needs your attention", `
    <p>A dispute was raised (${esc(source || "candidate")}). Payout release is
    held while the booking is disputed${payoutStatus === "paid"
      ? " — note this payout had already been released, so a reversal/refund may need to be handled manually in Stripe" : ""}.</p>
    ${rows([
      ["Service", b.service_title || "—"],
      ["Candidate", b.candidate_name || b.candidate_email || "—"],
      ["Candidate email", b.candidate_email || "—"],
      ["Candidate phone", b.candidate_phone || "—"],
      ...(b.notes ? [["Candidate notes", b.notes]] : []),
      ["Reviewer", b.provider_name || "—"],
      ["Province", b.province || "—"],
      ["Scheduled", `${b.scheduled_date || ""} ${String(b.scheduled_time || "").slice(0, 5)}`],
      ["Total paid", money(b.total_cents)],
      ["Reason", reason || "—"],
    ])}
    ${btn("Open admin panel", "/platform?tab=transactions")}
    <p style="color:${MUTED}">Review the booking and completion record, contact the candidate and reviewer, then refund, reassign, or release as appropriate. Reply to this email to reach Drone Map Canada support.</p>`,
  "Un litige requiert votre attention", `
    <p>Un litige a été soulevé (${esc(source || "candidate")}). La libération du versement est
    suspendue pendant que la réservation fait l'objet d'un litige${payoutStatus === "paid"
      ? " — notez que ce versement avait déjà été libéré, de sorte qu'une annulation ou un remboursement pourrait devoir être traité manuellement dans Stripe" : ""}.</p>
    ${rows([
      ["Service", b.service_title || "—"],
      ["Candidat", b.candidate_name || b.candidate_email || "—"],
      ["Courriel du candidat", b.candidate_email || "—"],
      ["Téléphone du candidat", b.candidate_phone || "—"],
      ...(b.notes ? [["Notes du candidat", b.notes]] : []),
      ["Examinateur", b.provider_name || "—"],
      ["Province", b.province || "—"],
      ["Prévu le", `${b.scheduled_date || ""} ${String(b.scheduled_time || "").slice(0, 5)}`],
      ["Total payé", money(b.total_cents)],
      ["Raison", reason || "—"],
    ])}
    ${btn("Ouvrir le panneau d'administration", "/platform?tab=transactions")}
    <p style="color:${MUTED}">Examinez la réservation et le dossier de fin de séance, communiquez avec le candidat et l'examinateur, puis remboursez, réassignez ou libérez les fonds, selon le cas. Répondez à ce courriel pour joindre le soutien de Drone Map Canada.</p>`);
  const text = `Dispute raised: ${b.service_title} (${b.candidate_email || ""} / ${b.provider_name || ""}). Reason: ${reason || ""}. Admin: ${siteUrl()}/platform?tab=transactions\n\n--- Français ---\nLitige soulevé : ${b.service_title} (${b.candidate_email || ""} / ${b.provider_name || ""}). Raison : ${reason || ""}. Administration : ${siteUrl()}/platform?tab=transactions`;
  return { subject, html, text };
}
export function disputeCandidateEmail({ booking, reason }) {
  const b = booking;
  const subject = `We received your dispute: ${b.service_title || "your booking"} / Nous avons reçu votre litige : ${b.service_title || "votre réservation"}`;
  const html = layout("Your dispute is with our team", `
    <p>Thanks${b.candidate_name ? `, ${esc(b.candidate_name)}` : ""}. We received your dispute and the platform admin has been brought in. Payout release is held while we review the booking and completion record.</p>
    ${rows([["Service", b.service_title || "—"],["Reviewer", b.provider_name || "—"],
      ["Scheduled", `${b.scheduled_date || ""} ${String(b.scheduled_time || "").slice(0, 5)}`],
      ["Total paid", money(b.total_cents)],["Your reason", reason || "—"]])}
    <p style="color:${MUTED}">We'll email you once we've reviewed it. If you have anything else to add, just reply to this email.</p>
    ${btn("View my bookings", "/bookings")}`,
  "Votre litige est entre les mains de notre équipe", `
    <p>Merci${b.candidate_name ? `, ${esc(b.candidate_name)}` : ""}. Nous avons reçu votre litige et l'administrateur de la plateforme a été mis au courant. La libération du versement est suspendue pendant que nous examinons la réservation et le dossier de fin de séance.</p>
    ${rows([["Service", b.service_title || "—"],["Examinateur", b.provider_name || "—"],
      ["Prévu le", `${b.scheduled_date || ""} ${String(b.scheduled_time || "").slice(0, 5)}`],
      ["Total payé", money(b.total_cents)],["Votre raison", reason || "—"]])}
    <p style="color:${MUTED}">Nous vous enverrons un courriel une fois l'examen terminé. Si vous avez quoi que ce soit à ajouter, répondez simplement à ce courriel.</p>
    ${btn("Voir mes réservations", "/bookings")}`);
  const text = `We received your dispute for ${b.service_title}. The platform admin is reviewing it; payout is held. ${siteUrl()}/bookings\n\n--- Français ---\nNous avons reçu votre litige pour ${b.service_title}. L'administrateur de la plateforme l'examine; le versement est suspendu. ${siteUrl()}/bookings`;
  return { subject, html, text };
}

export function disputeResolvedEmail({ booking, resolution, refundCents, note }) {
  const b = booking;
  const refunded = resolution === "refund";
  const subject = refunded
    ? `Dispute resolved — refund issued: ${b.service_title || "your booking"} / Litige résolu — remboursement émis : ${b.service_title || "votre réservation"}`
    : `Dispute resolved: ${b.service_title || "your booking"} / Litige résolu : ${b.service_title || "votre réservation"}`;
  const en = refunded
    ? `We reviewed the dispute and issued a refund of ${money(refundCents)} to the original payment method through Stripe. Timing depends on Stripe and your financial institution.`
    : "We reviewed the dispute and resolved it in favour of releasing the booking payment. The booking is no longer disputed.";
  const fr = refunded
    ? `Nous avons examiné le litige et émis un remboursement de ${money(refundCents)} vers le mode de paiement original au moyen de Stripe. Le délai dépend de Stripe et de votre institution financière.`
    : "Nous avons examiné le litige et décidé de libérer le paiement de la réservation. La réservation ne fait plus l'objet d'un litige.";
  const html = layout("Your dispute has been resolved", `
    <p>${esc(en)}</p>
    ${rows([["Service", b.service_title || "—"],["Reviewer", b.provider_name || "—"],
      ["Scheduled", `${b.scheduled_date || ""} ${String(b.scheduled_time || "").slice(0, 5)}`],
      ...(refunded ? [["Refund", money(refundCents)]] : []),
      ...(note ? [["Admin note", note]] : [])])}
    <p style="color:${MUTED}">Questions? Reply to this email to reach Drone Map Canada support.</p>
    ${btn("View my bookings", "/bookings")}`,
  "Votre litige a été résolu", `
    <p>${esc(fr)}</p>
    ${rows([["Service", b.service_title || "—"],["Examinateur", b.provider_name || "—"],
      ["Prévu le", `${b.scheduled_date || ""} ${String(b.scheduled_time || "").slice(0, 5)}`],
      ...(refunded ? [["Remboursement", money(refundCents)]] : []),
      ...(note ? [["Note de l'administrateur", note]] : [])])}
    <p style="color:${MUTED}">Des questions? Répondez à ce courriel pour joindre le soutien de Drone Map Canada.</p>
    ${btn("Voir mes réservations", "/bookings")}`);
  const text = `${en} ${note || ""} ${siteUrl()}/bookings\n\n--- Français ---\n${fr} ${note || ""} ${siteUrl()}/bookings`;
  return { subject, html, text };
}

export function completionEmail({ booking, value }) {
  const b = booking;
  const subject = `Session completed: ${b.service_title || "your flight review"} / Séance terminée : ${b.service_title || "votre revue de vol"}`;
  const html = layout("Your reviewer submitted the completion details", `
    <p>${esc(b.provider_name || "Your reviewer")} marked your session completed
    and the payment has been released from escrow. Please review the details
    below. If anything is wrong, contact us or raise a dispute in My bookings.</p>
    ${rows([
      ["Service", b.service_title || "—"],
      ["Reviewer", b.provider_name || "—"],
      ["Date conducted", value.date],
      ["Time", `${value.start} – ${value.end}`],
      ["Result", value.result === "pass" ? "Pass" : "Fail"],
      ...(value.tc ? [["TC Flight Review Reference", value.tc]] : []),
      ...(value.pilotCert ? [["Candidate pilot certificate #", value.pilotCert]] : []),
      ...(value.tcAccount ? [["Candidate TC account #", value.tcAccount]] : []),
      ...(value.notes ? [["Reviewer notes", value.notes]] : []),
    ])}
    ${reviewLinkFor(b) ? `<p>How was your session? Leave a review using your personal link below — no account needed. Reviews are screened by our team before they appear publicly.</p>${btn("Leave a review", reviewLinkFor(b))}` : ""}
    ${b.candidate_id ? btn("View in My bookings", "/bookings")
      : `<p style="color:${MUTED}">You booked as a guest — no account needed. If anything is wrong, reply to this email and our team (including the platform admin) will help.</p>`}`,
  "Votre examinateur a soumis les détails de fin de séance", `
    <p>${esc(b.provider_name || "Votre examinateur")} a marqué votre séance comme terminée
    et le paiement a été libéré de la fiducie. Veuillez examiner les détails
    ci-dessous. Si quoi que ce soit est incorrect, communiquez avec nous ou soulevez un litige dans Mes réservations.</p>
    ${rows([
      ["Service", b.service_title || "—"],
      ["Examinateur", b.provider_name || "—"],
      ["Date de la séance", value.date],
      ["Heure", `${value.start} – ${value.end}`],
      ["Résultat", value.result === "pass" ? "Réussite" : "Échec"],
      ...(value.tc ? [["Référence de la revue de vol de Transports Canada (TC)", value.tc]] : []),
      ...(value.pilotCert ? [["Nº de certificat de pilote du candidat", value.pilotCert]] : []),
      ...(value.tcAccount ? [["Nº de compte TC du candidat", value.tcAccount]] : []),
      ...(value.notes ? [["Notes de l'examinateur", value.notes]] : []),
    ])}
    ${reviewLinkFor(b) ? `<p>Comment s'est déroulée votre séance? Laissez un avis à l'aide de votre lien personnel ci-dessous — aucun compte n'est requis. Les avis sont examinés par notre équipe avant d'être publiés.</p>${btn("Laisser un avis", reviewLinkFor(b))}` : ""}
    ${b.candidate_id ? btn("Voir dans Mes réservations", "/bookings")
      : `<p style="color:${MUTED}">Vous avez réservé à titre d'invité — aucun compte n'est requis. Si quoi que ce soit est incorrect, répondez à ce courriel et notre équipe (y compris l'administrateur de la plateforme) vous aidera.</p>`}`);
  const text = `Session completed: ${b.service_title} on ${value.date} ${value.start}-${value.end}, result ${value.result}${value.tc ? `, TC ref ${value.tc}` : ""}. Details: ${siteUrl()}/bookings\n\n--- Français ---\nSéance terminée : ${b.service_title}, le ${value.date}, de ${value.start} à ${value.end}, résultat : ${value.result === "pass" ? "réussite" : "échec"}${value.tc ? `, référence TC ${value.tc}` : ""}. Détails : ${siteUrl()}/bookings`;
  return { subject, html, text };
}

// Private notice to the flight school company (and platform admin) when
// a flight review is completed/submitted under that school. School
// details never go to the candidate. Bilingual like every other email.
export function schoolCompletionEmail({ booking, value, school }) {
  const b = booking;
  const subject = `Flight review submitted under ${school.name}: TC ref ${value.tc || "—"} / Revue de vol soumise sous ${school.name} : référence TC ${value.tc || "—"}`;
  const html = layout("Flight review submitted under your school", `
    <p>A flight review booked through Drone Map Canada was completed and
    submitted under <b>${esc(school.name)}</b>. Transport Canada does not
    send submission results back to the school, so this notice is your
    record of the submission.</p>
    ${rows([
      ["Flight school (submitted under)", school.name],
      ["TC Flight Review Reference", value.tc || "—"],
      ["Service", b.service_title || "—"],
      ["Candidate", b.candidate_name || b.candidate_email || "—"],
      ...(b.candidate_email ? [["Candidate email", b.candidate_email]] : []),
      ["Reviewer", b.provider_name || "—"],
      ...locRows(b,false),
      ...rentalRows(b,false),
      ["Date conducted", value.date],
      ["Time", `${value.start} – ${value.end}`],
      ["Result", value.result === "pass" ? "Pass" : "Fail"],
      ...(value.pilotCert ? [["Candidate pilot certificate #", value.pilotCert]] : []),
      ...(value.tcAccount ? [["Candidate TC account #", value.tcAccount]] : []),
    ])}
    <p style="color:${MUTED}">Private notice for the school company and the Drone Map Canada platform admin only. Reply to this email to reach Drone Map Canada support.</p>`,
  "Revue de vol soumise sous votre école", `
    <p>Une revue de vol réservée par l'entremise de Drone Map Canada a été
    terminée et soumise sous <b>${esc(school.name)}</b>. Transports Canada
    ne renvoie pas les résultats de soumission à l'école; cet avis est donc
    votre dossier de la soumission.</p>
    ${rows([
      ["École de pilotage (soumise sous)", school.name],
      ["Référence de la revue de vol de Transports Canada (TC)", value.tc || "—"],
      ["Service", b.service_title || "—"],
      ["Candidat", b.candidate_name || b.candidate_email || "—"],
      ...(b.candidate_email ? [["Courriel du candidat", b.candidate_email]] : []),
      ["Examinateur", b.provider_name || "—"],
      ...locRows(b,true),
      ...rentalRows(b,true),
      ["Date de la séance", value.date],
      ["Heure", `${value.start} – ${value.end}`],
      ["Résultat", value.result === "pass" ? "Réussite" : "Échec"],
      ...(value.pilotCert ? [["Nº de certificat de pilote du candidat", value.pilotCert]] : []),
      ...(value.tcAccount ? [["Nº de compte TC du candidat", value.tcAccount]] : []),
    ])}
    <p style="color:${MUTED}">Avis privé destiné uniquement à l'entreprise de l'école et à l'administrateur de la plateforme Drone Map Canada. Répondez à ce courriel pour joindre le soutien de Drone Map Canada.</p>`);
  const text = `Flight review submitted under ${school.name}: ${b.service_title} for ${b.candidate_name || b.candidate_email || "candidate"} with ${b.provider_name || "reviewer"} on ${value.date} ${value.start}-${value.end}, result ${value.result}, TC Flight Review Reference ${value.tc || "—"}. Private notice for the school company and platform admin.\n\n--- Français ---\nRevue de vol soumise sous ${school.name} : ${b.service_title} pour ${b.candidate_name || b.candidate_email || "le candidat"} avec ${b.provider_name || "l'examinateur"}, le ${value.date}, de ${value.start} à ${value.end}, résultat : ${value.result === "pass" ? "réussite" : "échec"}, référence de la revue de vol TC ${value.tc || "—"}. Avis privé pour l'entreprise de l'école et l'administrateur de la plateforme.`;
  return { subject, html, text };
}

export function bookingReassignedEmail({ booking, oldProviderName, newProviderName, audience, reason }) {
  const b = booking;
  const when = `${b.scheduled_date} ${String(b.scheduled_time || "").slice(0, 5)}`;
  const subject = audience === "candidate"
    ? `Your reviewer has changed: ${b.service_title || "your session"} on ${b.scheduled_date} / Votre examinateur a changé : ${b.service_title || "votre séance"} le ${b.scheduled_date}`
    : audience === "new_provider"
    ? `Booking assigned to you: ${b.service_title || "session"} on ${b.scheduled_date} / Réservation qui vous est assignée : ${b.service_title || "séance"} le ${b.scheduled_date}`
    : `Booking reassigned: ${b.service_title || "session"} on ${b.scheduled_date} / Réservation réassignée : ${b.service_title || "séance"} le ${b.scheduled_date}`;
  const titleFr = audience === "candidate" ? "Votre examinateur a changé"
    : audience === "new_provider" ? "Réservation qui vous est assignée"
    : "Réservation réassignée";
  const intro = audience === "candidate"
    ? `<p>Your session has been reassigned from <strong>${esc(oldProviderName || "your previous reviewer")}</strong> to <strong>${esc(newProviderName)}</strong>. Your date, time, and payment stay the same — payment remains held in escrow until the session is completed, and the new reviewer will provide the exact meeting location.</p>`
    : audience === "new_provider"
    ? `<p>A paid booking has been assigned to you${oldProviderName ? ` (previously with ${esc(oldProviderName)})` : ""}. Payment is held in escrow and your 70% share is released after you mark the session completed. Please contact the candidate to confirm the exact meeting location.</p>`
    : `<p>This booking has been reassigned to <strong>${esc(newProviderName)}</strong> and removed from your dashboard. Its payment follows the new reviewer, so no payout will be released to you for this booking.</p>`;
  const introFr = audience === "candidate"
    ? `<p>Votre séance a été réassignée de <strong>${esc(oldProviderName || "votre examinateur précédent")}</strong> à <strong>${esc(newProviderName)}</strong>. Votre date, votre heure et votre paiement demeurent les mêmes — le paiement reste conservé en fiducie jusqu'à la fin de la séance, et le nouvel examinateur vous indiquera le lieu de rencontre exact.</p>`
    : audience === "new_provider"
    ? `<p>Une réservation payée vous a été assignée${oldProviderName ? ` (auparavant avec ${esc(oldProviderName)})` : ""}. Le paiement est conservé en fiducie et votre part de 70 % sera libérée une fois que vous aurez marqué la séance comme terminée. Veuillez communiquer avec le candidat pour confirmer le lieu de rencontre exact.</p>`
    : `<p>Cette réservation a été réassignée à <strong>${esc(newProviderName)}</strong> et retirée de votre tableau de bord. Son paiement suit le nouvel examinateur, de sorte qu'aucun versement ne vous sera libéré pour cette réservation.</p>`;
  const html = layout(subject.split(":")[0], `
    ${intro}
    ${rows([
      ["Service", b.service_title || "—"],
      ["Candidate", b.candidate_name || "—"],
      ...(audience === "new_provider" ? [
        ["Candidate email", b.candidate_email || "—"],
        ["Candidate phone", b.candidate_phone || "—"],
        ...(b.notes ? [["Candidate notes", b.notes]] : []),
      ] : []),
      ["Reviewer", newProviderName || "—"],
      ["Date", b.scheduled_date],
      ["Start time", String(b.scheduled_time || "").slice(0, 5)],
      ...locRows(b,false),
      ...rentalRows(b,false),
      ["Total paid (unchanged)", money(b.total_cents)],
      ...(reason ? [["Reason", reason]] : []),
    ])}
    ${btn(audience === "candidate" ? "View my bookings" : "Open My Dashboard",
          audience === "candidate" ? "/bookings" : "/provider")}
    <p style="color:${MUTED}">Questions? Just reply to this email.</p>`,
  titleFr, `
    ${introFr}
    ${rows([
      ["Service", b.service_title || "—"],
      ["Candidat", b.candidate_name || "—"],
      ...(audience === "new_provider" ? [
        ["Courriel du candidat", b.candidate_email || "—"],
        ["Téléphone du candidat", b.candidate_phone || "—"],
        ...(b.notes ? [["Notes du candidat", b.notes]] : []),
      ] : []),
      ["Examinateur", newProviderName || "—"],
      ["Date", b.scheduled_date],
      ["Heure de début", String(b.scheduled_time || "").slice(0, 5)],
      ...locRows(b,true),
      ...rentalRows(b,true),
      ["Total payé (inchangé)", money(b.total_cents)],
      ...(reason ? [["Raison", reason]] : []),
    ])}
    ${btn(audience === "candidate" ? "Voir mes réservations" : "Ouvrir votre tableau de bord",
          audience === "candidate" ? "/bookings" : "/provider")}
    <p style="color:${MUTED}">Des questions? Répondez simplement à ce courriel.</p>`);
  const text = `${subject}. ${b.service_title || "Session"} with ${newProviderName}, ${when}, ${[b.city, b.province].filter(Boolean).join(", ")}. Total paid unchanged: ${money(b.total_cents)}. ${siteUrl()}${audience === "candidate" ? "/bookings" : "/provider"}\n\n--- Français ---\n${titleFr} : ${b.service_title || "Séance"} avec ${newProviderName}, le ${when}, ${[b.city, b.province].filter(Boolean).join(", ")}. Total payé inchangé : ${money(b.total_cents)}. ${siteUrl()}${audience === "candidate" ? "/bookings" : "/provider"}`;
  return { subject, html, text };
}

// New in-account message notification: no message body in email,
// just who it's from and a link to the inbox (bell icon).
export function newMessageEmail({ name, fromLabel, conversationId }) {
  const path = `/messages${conversationId ? `?c=${conversationId}` : ""}`;
  const subject = "New message on Drone Map Canada / Nouveau message sur Drone Map Canada";
  const html = layout("You have a new message", `
    <p>Hi${name ? ` ${esc(name)}` : ""},</p>
    <p><strong>${esc(fromLabel || "Drone Map Canada")}</strong> sent you a message in your Drone Map Canada account. Sign in and open My Messages to read and reply — the bell icon shows notifications.</p>
    ${btn("Read your message", path)}
    <p style="color:${MUTED}">For your privacy, the message itself stays in your account — it isn't included in this email.</p>`,
  "Vous avez un nouveau message", `
    <p>Bonjour${name ? ` ${esc(name)}` : ""},</p>
    <p><strong>${esc(fromLabel || "Drone Map Canada")}</strong> vous a envoyé un message dans votre compte Drone Map Canada. Connectez-vous et ouvrez Mes messages pour le lire et répondre — l'icône de cloche affiche les notifications.</p>
    ${btn("Lire votre message", path)}
    <p style="color:${MUTED}">Pour votre confidentialité, le message reste dans votre compte — il n'est pas inclus dans ce courriel.</p>`);
  const text = `You have a new message from ${fromLabel || "Drone Map Canada"} in your Drone Map Canada account: ${siteUrl()}${path}\n\n--- Français ---\nVous avez un nouveau message de ${fromLabel || "Drone Map Canada"} dans votre compte Drone Map Canada : ${siteUrl()}${path}`;
  return { subject, html, text };
}
