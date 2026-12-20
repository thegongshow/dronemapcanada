// Transactional email for Drone Map Canada via Resend.
// Every email is fully bilingual: English first, then Canadian French,
// since no language preference is stored for recipients.
// Env: RESEND_API_KEY, EMAIL_FROM (default below), SITE_URL.
// Graceful no-op when RESEND_API_KEY is unset — callers never fail on email.
import crypto from "node:crypto";
import { env, siteUrl } from "./_lib.js";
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
    <img src="${siteUrl()}/logo.png" alt="Drone Map Canada" width="40" height="40" style="display:inline-block;vertical-align:middle;border-radius:10px">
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
    <span lang="en-CA">Payments are held in escrow until your review is completed.</span><br>
    <span lang="fr-CA">Les paiements sont conservés en fiducie jusqu'à la fin de votre revue.</span><br>
    <span lang="en-CA">Drone Map Canada is a private marketplace. It is not Transport Canada and is not affiliated with, endorsed by, or approved by Transport Canada.</span><br>
    <span lang="fr-CA">Drone Map Canada est une place de marché privée. Ce n'est pas Transports Canada et elle n'est ni affiliée à Transports Canada, ni approuvée ou cautionnée par celui-ci.</span><br>
    <span lang="en-CA">Questions? Reply to this email or write to admin@dronemapcanada.ca.</span><br>
    <span lang="fr-CA">Des questions? Répondez à ce courriel ou écrivez à admin@dronemapcanada.ca.</span>
  </p>
</div></body></html>`;
}
const btn = (label, path) =>
  `<p style="margin:24px 0"><a href="${siteUrl()}${path}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px;display:inline-block">${esc(label)}</a></p>`;
const rows = (pairs) =>
  `<table style="width:100%;border-collapse:collapse;margin:16px 0">${pairs
    .map(([k, v]) => `<tr><td style="padding:8px 0;border-bottom:1px solid ${BORDER};color:${MUTED}">${esc(k)}</td><td style="padding:8px 0;border-bottom:1px solid ${BORDER};text-align:right;font-weight:600">${esc(v)}</td></tr>`)
    .join("")}</table>`;

// Low-level send. Returns {sent} / {skipped} — never throws.
export async function sendEmail({ to, subject, html, text, attachments, listUnsubscribe }) {
  if (!emailConfigured() || !to) return { sent: false, skipped: "not_configured" };
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env("RESEND_API_KEY")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: from(), to: [to], reply_to: replyTo(), subject, html, text,
        ...(listUnsubscribe ? { headers: {
          "List-Unsubscribe": "<mailto:admin@dronemapcanada.ca?subject=Unsubscribe>" } } : {}),
        ...(attachments?.length?{attachments}:{}) }),
    });
    if (!r.ok) {
      console.error("resend", r.status, await r.text());
      return { sent: false, error: r.status };
    }
    const data = await r.json().catch(() => ({}));
    return { sent: true, id: data.id };
  } catch (e) {
    console.error("resend", e);
    return { sent: false, error: String(e) };
  }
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
      <li><strong>Services &amp; availability:</strong> add the services you offer and set your own prices in My Dashboard → Services — no services are added automatically. If you are an authorized ROC-A examiner, tick the ROC-A Examiner checkbox there and add the ROC-A Exam at your price. Confirm your weekly availability days (preset Monday–Friday, 7 a.m.–7 p.m.).</li>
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
      <li><strong>Services et disponibilités :</strong> ajoutez les services que vous offrez et fixez vos propres prix dans Mon tableau de bord → Services — aucun service n’est ajouté automatiquement. Si vous êtes un examinateur ROC-A autorisé, cochez la case Examinateur ROC-A et ajoutez l’examen ROC-A à votre prix. Confirmez vos jours de disponibilité hebdomadaires (préréglés du lundi au vendredi, de 7 h à 19 h).</li>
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
    place: [b.supplier_city || b.city, b.supplier_province || b.province]
      .filter(Boolean).join(", "),
  };
}
function taxRows(booking) {
  const lines = Array.isArray(booking.tax_breakdown) ? booking.tax_breakdown : [];
  return lines.map((l) => [`${l.label} (${l.rate}%)`, money(l.cents)]);
}


function receiptPdf(b){
  const clean=v=>String(v??"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^\x20-\x7e]/g,"-").replace(/\\/g,"\\\\").replace(/\(/g,"\\(").replace(/\)/g,"\\)");
  // PDF labels are bilingual; clean() strips accents for the Type1 font.
  const sup=supplierOf(b);
  const lines=[
    ["Supplier / Fournisseur",sup.name],
    ...(sup.taxNumber?[["Tax number / No de taxe",sup.taxNumber]]:[]),
    ...(sup.place?[["Supplier location / Lieu du fournisseur",sup.place]]:[]),
    ["Candidate / Candidat",b.candidate_name||"-"],
    ["Booking reference / Reference",String(b.id||"-").slice(0,8)],
    ["Service / Service",b.service_title||"-"],["Reviewer / Examinateur",b.provider_name||"-"],
    ["Location / Lieu",[b.city,b.province].filter(Boolean).join(", ")||"-"],
    ["Date / Date",b.scheduled_date||"-"],["Start time / Heure de debut",String(b.scheduled_time||"").slice(0,5)],
    ["Subtotal / Sous-total",money(b.subtotal_cents ?? (splitBaseCents(b)-(b.tax_cents||0)))],
    ...taxRows(b),
    ...(platformFeeOf(b)>0?[["Platform booking fee / Frais de plateforme",money(platformFeeOf(b))]]:[]),
    ["Total paid / Total paye",money(b.total_cents)]];
  let y=690; let content=`0.043 0.106 0.180 rg 0 742 612 50 re f\n0.008 0.518 0.780 rg 48 756 34 24 re f\n1 1 1 rg BT /F2 11 Tf 58 764 Td (D) Tj ET\nBT /F2 20 Tf 96 762 Td (Drone Map Canada) Tj ET\n0.063 0.137 0.227 rg BT /F2 22 Tf 48 712 Td (Booking receipt / Recu de reservation) Tj ET\n0.322 0.420 0.502 rg BT /F1 11 Tf 48 ${y} Td (Payment held in escrow until your session is completed.) Tj ET\nBT /F1 11 Tf 48 ${y-18} Td (Paiement conserve en fiducie jusqu'a la fin de votre seance.) Tj ET\n`;
  y-=46;
  for(const [k,v] of lines){content+=`0.835 0.886 0.937 RG 48 ${y-8} m 564 ${y-8} l S\n0.322 0.420 0.502 rg BT /F1 11 Tf 48 ${y} Td (${clean(k)}) Tj ET\n0.063 0.137 0.227 rg BT /F2 11 Tf 390 ${y} Td (${clean(v).slice(0,42)}) Tj ET\n`;y-=30;}
  content+=`0.322 0.420 0.502 rg BT /F1 10 Tf 48 ${y-10} Td (Booked and paid through Drone Map Canada (marketplace) - dronemapcanada.ca) Tj ET\nBT /F1 10 Tf 48 ${y-26} Td (Reserve et paye via Drone Map Canada (place de marche) - hello@dronemapcanada.ca) Tj ET\n`;
  const objs=[
   `<< /Type /Catalog /Pages 2 0 R >>`,
   `<< /Type /Pages /Kids [3 0 R] /Count 1 >>`,
   `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`,
   `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`,
   `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>`,
   `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`];
  let out="%PDF-1.4\n"; const offsets=[];
  objs.forEach((o,i)=>{offsets.push(Buffer.byteLength(out));out+=`${i+1} 0 obj\n${o}\nendobj\n`;});
  const xref=Buffer.byteLength(out);
  out+=`xref\n0 ${objs.length+1}\n0000000000 65535 f \n`+offsets.map(o=>String(o).padStart(10,"0")+" 00000 n \n").join("")+`trailer\n<< /Size ${objs.length+1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out).toString("base64");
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
  const place=[b.city,b.province].filter(Boolean).join(", ");
  const desc=[`Booking reference: ${String(b.id||"").slice(0,8)}`,
    providerView?`Candidate: ${b.candidate_name||""}${b.candidate_email?` (${b.candidate_email})`:""}${b.candidate_phone?` ${b.candidate_phone}`:""}`:`Reviewer: ${b.provider_name||""}`,
    ...(providerView&&b.notes?[`Candidate notes: ${b.notes}`]:[]),
    "Exact meeting location is provided by the reviewer after booking.",
    `Manage: ${siteUrl()}${providerView?"/provider":"/bookings"}`,
    "Booked through Drone Map Canada (private marketplace, not Transport Canada)."].join("\n");
  const lines=["BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//Drone Map Canada//Booking//EN","CALSCALE:GREGORIAN","METHOD:PUBLISH","BEGIN:VEVENT",
    `UID:${b.id||date+time}@dronemapcanada.ca`,
    `DTSTAMP:${fmt(new Date())}Z`,`DTSTART:${fmt(start)}`,`DTEND:${fmt(end)}`,
    `SUMMARY:${icsEscape(`${b.service_title||"Drone Map Canada session"} — ${providerView?(b.candidate_name||"candidate"):(b.provider_name||"reviewer")}`)}`,
    ...(place?[`LOCATION:${icsEscape(place)}`]:[]),
    `DESCRIPTION:${icsEscape(desc)}`,"STATUS:CONFIRMED","BEGIN:VALARM","TRIGGER:-PT24H","ACTION:DISPLAY","DESCRIPTION:Drone Map Canada session tomorrow","END:VALARM","END:VEVENT","END:VCALENDAR"];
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
      ["Location", [b.city, b.province].filter(Boolean).join(", ") || "—"],
      ["Date", b.scheduled_date],
      ["Start time", String(b.scheduled_time || "").slice(0, 5)],
      ["Subtotal", money(b.subtotal_cents ?? (splitBaseCents(b) - (b.tax_cents || 0)))],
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
      ["Lieu", [b.city, b.province].filter(Boolean).join(", ") || "—"],
      ["Date", b.scheduled_date],
      ["Heure de début", String(b.scheduled_time || "").slice(0, 5)],
      ["Sous-total", money(b.subtotal_cents ?? (splitBaseCents(b) - (b.tax_cents || 0)))],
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
  const text = `Receipt/invoice — Supplier: ${supT.name}${supT.taxNumber ? ` (tax number ${supT.taxNumber})` : ""}. ${b.service_title} with ${b.provider_name}, ${b.scheduled_date} ${String(b.scheduled_time || "").slice(0, 5)}. Total paid ${money(b.total_cents)} (held in escrow until completion). ${siteUrl()}/bookings\n\n--- Français ---\nReçu — ${b.service_title} avec ${b.provider_name}, le ${b.scheduled_date} à ${String(b.scheduled_time || "").slice(0, 5)}. Total payé : ${money(b.total_cents)} (conservé en fiducie jusqu'à la fin de la séance). ${siteUrl()}/bookings`;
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
      ["Location", [b.city, b.province].filter(Boolean).join(", ") || "—"],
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
      ["Lieu", [b.city, b.province].filter(Boolean).join(", ") || "—"],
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
  const text = `New booking: ${b.service_title}, ${b.scheduled_date} ${String(b.scheduled_time || "").slice(0, 5)}, candidate ${b.candidate_name || ""}, email ${b.candidate_email || ""}, phone ${b.candidate_phone || ""}.${b.notes ? ` Candidate notes: ${b.notes}` : ""} ${siteUrl()}/provider\n\n--- Français ---\nNouvelle réservation : ${b.service_title}, le ${b.scheduled_date} à ${String(b.scheduled_time || "").slice(0, 5)}, candidat : ${b.candidate_name || ""}, courriel : ${b.candidate_email || ""}, téléphone : ${b.candidate_phone || ""}.${b.notes ? ` Notes du candidat : ${b.notes}` : ""} ${siteUrl()}/provider`;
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
      ["Location", [b.city, b.province].filter(Boolean).join(", ") || "—"],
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
      ["Lieu", [b.city, b.province].filter(Boolean).join(", ") || "—"],
      ["Total payé par le candidat", money(b.total_cents)],
    ])}
    ${b.notes ? `<p><strong>Notes du candidat :</strong> ${esc(b.notes)}</p>` : ""}
    ${btn("Ouvrir le panneau d'administration", "/platform?tab=transactions")}`);
  const text = `New booking (admin): ${b.service_title}, ${b.scheduled_date} ${String(b.scheduled_time || "").slice(0, 5)}, reviewer ${b.provider_name || ""}, candidate ${b.candidate_name || ""}, email ${b.candidate_email || ""}, phone ${b.candidate_phone || ""}.${b.notes ? ` Candidate notes: ${b.notes}` : ""} ${siteUrl()}/platform?tab=transactions\n\n--- Français ---\nNouvelle réservation (admin) : ${b.service_title}, le ${b.scheduled_date} à ${String(b.scheduled_time || "").slice(0, 5)}, examinateur : ${b.provider_name || ""}, candidat : ${b.candidate_name || ""}, courriel : ${b.candidate_email || ""}, téléphone : ${b.candidate_phone || ""}.${b.notes ? ` Notes du candidat : ${b.notes}` : ""} ${siteUrl()}/platform?tab=transactions`;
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
  const claimBtn = (label) => `<p style="margin:24px 0"><a href="${esc(claimUrl)}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px;display:inline-block">${esc(label)}</a></p>`;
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
    ${claimBtn("Réclamer mon profil et créer un compte")}
    <p style="color:${MUTED}">Ajoutez hello@dronemapcanada.ca à vos contacts pour que nos courriels n'aboutissent pas dans les indésirables. Ce lien d'invitation expire dans 30 jours. Besoin d'aide? Répondez simplement à ce courriel.</p>`);
  const text = `${greet.en},\n\nClaim your Drone Map Canada reviewer profile: ${claimUrl} — create your account with this email address and your profile links automatically. Link expires in 30 days; add hello@dronemapcanada.ca to your contacts.\n\n--- Français ---\n${greet.fr},\n\nRéclamez votre profil d'examinateur Drone Map Canada : ${claimUrl} — créez votre compte avec cette adresse courriel et votre profil sera lié automatiquement. Le lien expire dans 30 jours; ajoutez hello@dronemapcanada.ca à vos contacts.`;
  return { subject, html, text, listUnsubscribe: true };
}

export function inviteEmail({ name, companyName, role, province, url, existing, referrerName }) {
  const greet = inviteGreeting(name, companyName);
  const what = role === "province_admin"
    ? `provincial admin${province ? ` for ${province}` : ""}`
    : role === "platform_admin" ? "platform admin"
    : role === "provider" ? "reviewer" : "pilot";
  const whatFr = role === "province_admin"
    ? `administrateur provincial${province ? ` pour ${province}` : ""}`
    : role === "platform_admin" ? "administrateur de la plateforme"
    : role === "provider" ? "examinateur" : "pilote";
  const subject = `${greet.subjectName ? `${greet.subjectName}, your` : "Your"} Drone Map Canada ${what} invite / Votre invitation Drone Map Canada`;
  const next = role === "platform_admin"
    ? `<p>When you ${existing ? "sign in" : "create your account"} with this email address, you'll have full platform admin access to Drone Map Canada.</p>`
    : role === "province_admin"
    ? `<p>When you ${existing ? "sign in" : "create your account"} with this email address, your province desk${province ? ` for ${esc(province)}` : ""} is assigned to you automatically. You'll then get a secure link to connect your bank account so your 25% provincial share can be paid to you.</p>`
    : role === "provider"
    ? `<p>When you ${existing ? "sign in" : "create your account"} with this email address, a short checklist guides you through your reviewer profile, services, and bank payouts. Pilots can then find you on the map and book — you receive 70% of each booking total after completion.</p>`
    : `<p>${existing ? "Sign in" : "Create your account"} with this email address to find a verified Canadian drone flight reviewer near you, book a time, and pay securely — your payment is held in escrow until your session is completed.</p>`;
  const nextFr = role === "platform_admin"
    ? `<p>Lorsque vous ${existing ? "vous connecterez" : "créerez votre compte"} avec cette adresse courriel, vous aurez un accès complet d'administrateur de la plateforme à Drone Map Canada.</p>`
    : role === "province_admin"
    ? `<p>Lorsque vous ${existing ? "vous connecterez" : "créerez votre compte"} avec cette adresse courriel, votre bureau provincial${province ? ` pour ${esc(province)}` : ""} vous sera attribué automatiquement. Vous recevrez ensuite un lien sécurisé pour lier votre compte bancaire afin que votre part provinciale de 25 % puisse vous être payée.</p>`
    : role === "provider"
    ? `<p>Lorsque vous ${existing ? "vous connecterez" : "créerez votre compte"} avec cette adresse courriel, une courte liste vous guidera pour votre profil d'examinateur, vos services et vos versements bancaires. Les pilotes pourront ensuite vous trouver sur la carte et réserver — vous recevez 70 % du total de chaque réservation une fois la séance terminée.</p>`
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
    <p style="margin:24px 0"><a href="${esc(url)}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px;display:inline-block">${existing ? "Se connecter à Drone Map Canada" : "Accepter l'invitation et créer un compte"}</a></p>
    <p style="color:${MUTED}">Utilisez cette adresse courriel lorsque vous vous inscrirez afin que votre invitation soit appliquée automatiquement.${existing ? "" : " Ce lien d'invitation expire dans 30 jours."} Ajoutez hello@dronemapcanada.ca à vos contacts pour que nos courriels n'aboutissent pas dans les indésirables. Besoin d'aide? Répondez simplement à ce courriel. Si vous ne vous attendiez pas à cette invitation, vous pouvez l'ignorer.</p>`);
  const text = `${greet.en},\n\nYou're invited to join Drone Map Canada as a ${what}.${referrerName ? ` ${referrerName}, a reviewer on Drone Map Canada, referred you.` : ""} ${existing ? "Sign in" : "Create your account"} with this email address: ${url}${existing ? "" : " (link expires in 30 days)"} Add hello@dronemapcanada.ca to your contacts.\n\n--- Français ---\n${greet.fr},\n\nVous êtes invité à vous joindre à Drone Map Canada — rôle : ${whatFr}.${referrerName ? ` ${referrerName}, examinateur sur Drone Map Canada, vous a recommandé.` : ""} ${existing ? "Connectez-vous" : "Créez votre compte"} avec cette adresse courriel : ${url}${existing ? "" : " (le lien expire dans 30 jours)"} Ajoutez hello@dronemapcanada.ca à vos contacts.`;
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
    stripe: "Stripe payout setup not complete",
    tax: "Tax legal name / number incomplete",
    suspended: "Profile suspended" };
  const missFr = { profile: "Profil d'examinateur pas encore créé",
    claim: "Profil pas encore réclamé par un compte",
    certificate: "Numéro / PDF du certificat pas encore ajouté",
    verify: "Qualifications pas encore vérifiées",
    services: "Aucun service pour le moment",
    services_active: "Services encore en pause",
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
    certificate: "Add your pilot certificate number and PDF in Mon tableau de bord → Profile → Pilot certificate (private — only you and the platform admin can see it) so we can verify you.",
    verify: "Verification is pending on our side — we will verify your credentials; no action needed from you unless we reply asking for documents.",
    suspended: "Your profile is currently suspended — please reply to this email so we can resolve it with you.",
    services: "Add your services and set your own prices in My Dashboard → Services — no services are added automatically. If you are an authorized ROC-A examiner, tick the ROC-A Examiner checkbox there and add the ROC-A Exam at your price.",
    services_active: "Switch your services on in My Dashboard → Services — they are still paused, so candidates cannot book you yet.",
    stripe: "Link your bank for payouts in My Dashboard → Overview → Payout setup (Stripe, under Drone Map Canada — you do not need your own Stripe account).",
    tax: "Complete your tax details in Mon tableau de bord → Profile → Taxes: legal/company name and tax number are required to charge GST/HST/PST.",
  };
  const stepsFr = {
    profile: "Créez votre profil d'examinateur : connectez-vous et touchez Devenir examinateur / Mon tableau de bord → Commencer l'inscription.",
    claim: "Réclamez votre profil d'examinateur : connectez-vous avec cette adresse courriel et ouvrez Mon tableau de bord → Commencer l'inscription pour lier le profil à votre compte.",
    certificate: "Ajoutez votre numéro de certificat de pilote et le PDF dans Mon tableau de bord → Profil → Certificat de pilote (privé — seuls vous et l'administrateur de la plateforme pouvez le voir) afin que nous puissions vous vérifier.",
    verify: "La vérification est en cours de notre côté — nous vérifierons vos qualifications; aucune action requise de votre part, sauf si nous vous demandons des documents.",
    suspended: "Votre profil est actuellement suspendu — répondez à ce courriel pour que nous puissions régler la situation avec vous.",
    services: "Ajoutez vos services et fixez vos propres prix dans Mon tableau de bord → Services — aucun service n'est ajouté automatiquement. Si vous êtes un examinateur ROC-A autorisé, cochez la case Examinateur ROC-A et ajoutez l'examen ROC-A à votre prix.",
    services_active: "Activez vos services dans Mon tableau de bord → Services — ils sont encore en pause, les candidats ne peuvent donc pas encore réserver avec vous.",
    stripe: "Liez votre compte bancaire pour les versements dans Mon tableau de bord → Aperçu → Configuration des versements (Stripe, sous Drone Map Canada — vous n'avez pas besoin de votre propre compte Stripe).",
    tax: "Complétez vos renseignements fiscaux dans Mon tableau de bord → Profil → Taxes : le nom légal/de l'entreprise et le numéro de taxe sont requis pour facturer la TPS, la TVH ou la TVP.",
  };
  const list = (map) => (missing || []).map((m) => map[m]).filter(Boolean);
  const en = list(stepsEn), fr = list(stepsFr);
  const needsProfile = (missing || []).some((m) => m === "profile" || m === "claim");
  const path = nextPath || (needsProfile ? "/onboarding" : "/provider");
  const first = String(name || "").trim().split(/\s+/)[0];
  const subject = "Finish setting up your Drone Map Canada reviewer profile / Terminez la configuration de votre profil d'examinateur Drone Map Canada";
  const html = layout("You're almost bookable" + (first ? `, ${first}` : ""), `
    <p>Thanks for joining Drone Map Canada. A few steps are still needed before candidates can book and pay you:</p>
    <ol style="line-height:1.7">${en.map((x) => `<li>${esc(x)}</li>`).join("")}</ol>
    ${btn(needsProfile ? "Finish onboarding" : "Open My Dashboard", path)}
    <p style="color:${MUTED}">Questions or stuck on a step? Just reply to this email and we will help.</p>`,
  "Vous êtes presque prêt à recevoir des réservations" + (first ? `, ${first}` : ""), `
    <p>Merci de vous être joint à Drone Map Canada. Il reste quelques étapes avant que les candidats puissent réserver et vous payer :</p>
    <ol style="line-height:1.7">${fr.map((x) => `<li>${esc(x)}</li>`).join("")}</ol>
    ${btn(needsProfile ? "Terminer l'inscription" : "Ouvrir votre tableau de bord", path)}
    <p style="color:${MUTED}">Des questions ou un blocage? Répondez simplement à ce courriel et nous vous aiderons.</p>`);
  const text = `Hi${first ? ` ${first}` : ""}, a few steps are still needed before candidates can book you on Drone Map Canada:\n- ${en.join("\n- ")}\nContinue: ${siteUrl()}${path} — questions? Just reply.\n\n--- Français ---\nBonjour${first ? ` ${first}` : ""}, il reste quelques étapes avant que les candidats puissent réserver avec vous sur Drone Map Canada :\n- ${fr.join("\n- ")}\nContinuer : ${siteUrl()}${path} — des questions? Répondez simplement.`;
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
      ["Location", [b.city, b.province].filter(Boolean).join(", ") || "—"],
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
      ["Lieu", [b.city, b.province].filter(Boolean).join(", ") || "—"],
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
      ["Location", [b.city, b.province].filter(Boolean).join(", ") || "—"],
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
      ["Lieu", [b.city, b.province].filter(Boolean).join(", ") || "—"],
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
