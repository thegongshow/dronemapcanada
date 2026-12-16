// Transactional email for Drone Map Canada via Resend.
// Env: RESEND_API_KEY, EMAIL_FROM (default below), SITE_URL.
// Graceful no-op when RESEND_API_KEY is unset — callers never fail on email.
import crypto from "node:crypto";
import { env, siteUrl } from "./_lib.js";
import { splitBaseCents, platformFeeOf } from "./_fees.js";

const TEAL = "#12355b", SIGNAL = "#0284c7", BG = "#0b1b2e",
  INK = "#10233a", MUTED = "#526a80", BORDER = "#d5e2ee";

export const emailConfigured = () => Boolean(env("RESEND_API_KEY"));
const from = () => env("EMAIL_FROM") || "Drone Map Canada <hello@dronemapcanada.ca>";
const replyTo = () => env("EMAIL_REPLY_TO") || "admin@dronemapcanada.ca";
export const money = (cents) =>
  `$${((cents || 0) / 100).toFixed(2)} CAD`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function layout(title, bodyHtml) {
  return `<!doctype html><html><body style="margin:0;background:${BG};font-family:'Public Sans',Arial,sans-serif;color:${INK}">
<div style="max-width:600px;margin:0 auto;padding:32px 20px">
  <div style="background:${TEAL};border-radius:20px 20px 0 0;padding:28px 32px">
    <img src="${siteUrl()}/logo.svg" alt="" width="40" height="40" style="display:inline-block;vertical-align:middle;border-radius:10px">
    <span style="color:#fff;font-weight:800;font-size:22px;margin-left:10px">Drone Map Canada</span>
    <div style="color:#bae6fd;font-size:13px;margin-top:6px">Drone flight reviews &amp; RPAS training</div>
  </div>
  <div style="background:#fff;border:1px solid ${BORDER};border-top:none;border-radius:0 0 20px 20px;padding:32px">
    <h1 style="margin:0 0 16px;font-size:24px;line-height:1.2">${esc(title)}</h1>
    ${bodyHtml}
  </div>
  <p style="color:${MUTED};font-size:12px;text-align:center;margin:20px 0 0">
    Drone Map Canada · <a href="${siteUrl()}" style="color:${TEAL}">dronemapcanada.ca</a><br>
    Payments are held in escrow until your review is completed.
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
export async function sendEmail({ to, subject, html, text, attachments }) {
  if (!emailConfigured() || !to) return { sent: false, skipped: "not_configured" };
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env("RESEND_API_KEY")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: from(), to: [to], reply_to: replyTo(), subject, html, text, ...(attachments?.length?{attachments}:{}) }),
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
  const subject = "Welcome to Drone Map Canada — your reviewer studio is ready";
  const html = layout("Welcome aboard" + (name ? `, ${name}` : ""), `
    <p>Your reviewer profile${city ? ` in ${esc(city)}, ${esc(province || "")}` : ""} is set up on Drone Map Canada.
    Pilots across Canada can now find you on the map, book a time, and pay securely — funds are held in escrow and released to you after the session is completed.</p>
    <p><strong>Next steps:</strong></p>
    <ol style="line-height:1.7">
      <li>Review your services and prices in your studio.</li>
      <li>Set your weekly availability.</li>
      <li>Complete Stripe payout setup so we can pay you (70% of each booking total, including 70% of any tax collected).</li>
      <li>Add your tax number in Studio → Profile → Taxes if you charge GST/HST/PST.</li>
    </ol>
    ${btn("Open your studio", "/provider")}
    <p style="color:${MUTED}">Questions? Just reply to this email.</p>`);
  const text = `Welcome to Drone Map Canada${name ? `, ${name}` : ""}. Your reviewer studio is ready: ${siteUrl()}/provider — review services/prices, set availability, and complete Stripe payout setup.`;
  return { subject, html, text };
}

function taxRows(booking) {
  const lines = Array.isArray(booking.tax_breakdown) ? booking.tax_breakdown : [];
  return lines.map((l) => [`${l.label} (${l.rate}%)`, money(l.cents)]);
}


function receiptPdf(b){
  const clean=v=>String(v??"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^\x20-\x7e]/g,"-").replace(/\\/g,"\\\\").replace(/\(/g,"\\(").replace(/\)/g,"\\)");
  const lines=[
    ["Service",b.service_title||"-"],["Reviewer",b.provider_name||"-"],
    ["Location",[b.city,b.province].filter(Boolean).join(", ")||"-"],
    ["Date",b.scheduled_date||"-"],["Start time",String(b.scheduled_time||"").slice(0,5)],
    ["Subtotal",money(b.subtotal_cents ?? (splitBaseCents(b)-(b.tax_cents||0)))],
    ...taxRows(b),
    ...(platformFeeOf(b)>0?[["Platform booking fee",money(platformFeeOf(b))]]:[]),
    ["Total paid",money(b.total_cents)]];
  let y=690; let content=`0.043 0.106 0.180 rg 0 742 612 50 re f\n0.008 0.518 0.780 rg 48 756 34 24 re f\n1 1 1 rg BT /F2 11 Tf 58 764 Td (D) Tj ET\nBT /F2 20 Tf 96 762 Td (Drone Map Canada) Tj ET\n0.063 0.137 0.227 rg BT /F2 22 Tf 48 712 Td (Booking receipt) Tj ET\n0.322 0.420 0.502 rg BT /F1 11 Tf 48 ${y} Td (Payment held in escrow until your session is completed.) Tj ET\n`;
  y-=28;
  for(const [k,v] of lines){content+=`0.835 0.886 0.937 RG 48 ${y-8} m 564 ${y-8} l S\n0.322 0.420 0.502 rg BT /F1 11 Tf 48 ${y} Td (${clean(k)}) Tj ET\n0.063 0.137 0.227 rg BT /F2 11 Tf 390 ${y} Td (${clean(v).slice(0,42)}) Tj ET\n`;y-=30;}
  content+=`0.322 0.420 0.502 rg BT /F1 10 Tf 48 ${y-10} Td (Drone Map Canada - dronemapcanada.ca - hello@dronemapcanada.ca) Tj ET\n`;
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

export function bookingReceiptEmail({ booking }) {
  const b = booking;
  const subject = `Receipt: ${b.service_title || "Drone Map Canada booking"}`;
  const html = layout("Booking confirmed — receipt", `
    <p>Thanks${b.candidate_name ? `, ${esc(b.candidate_name)}` : ""}. Your payment is received and held in escrow until your review is completed. A branded PDF receipt is attached.</p>
    ${rows([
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
    ${btn("Create an account (optional)", "/register")}`}`);
  const text = `Receipt — ${b.service_title} with ${b.provider_name}, ${b.scheduled_date} ${String(b.scheduled_time || "").slice(0, 5)}. Total paid ${money(b.total_cents)} (held in escrow until completion). ${siteUrl()}/bookings`;
  return { subject, html, text, attachments:[{filename:"Drone-Map-Canada-receipt.pdf",content:receiptPdf(b)}] };
}

export function providerBookingEmail({ booking }) {
  const b = booking;
  const subject = `New booking: ${b.service_title || "session"} on ${b.scheduled_date}`;
  const html = layout("You have a new booking", `
    <p>${esc(b.candidate_name || "A pilot")} booked and paid for a session with you. Payment is held in escrow and released after you mark the session completed.</p>
    ${rows([
      ["Service", b.service_title || "—"],
      ["Candidate", b.candidate_name || b.candidate_email || "—"],
      ["Date", b.scheduled_date],
      ["Start time", String(b.scheduled_time || "").slice(0, 5)],
      ["Location", [b.city, b.province].filter(Boolean).join(", ") || "—"],
      ...(b.aircraft ? [["Aircraft", b.aircraft]] : []),
      ["Total paid by candidate", money(b.total_cents)],
      ...(platformFeeOf(b) > 0
        ? [["Platform booking fee (retained by platform)", money(platformFeeOf(b))],
           ["Amount split 70/30 (service + tax)", money(splitBaseCents(b))]] : []),
    ])}
    ${b.notes ? `<p><strong>Candidate notes:</strong> ${esc(b.notes)}</p>` : ""}
    ${btn("Open your studio", "/provider")}`);
  const text = `New booking: ${b.service_title}, ${b.scheduled_date} ${String(b.scheduled_time || "").slice(0, 5)}, candidate ${b.candidate_name || b.candidate_email || ""}. ${siteUrl()}/provider`;
  return { subject, html, text };
}

export function payoutReleasedEmail({ payout, booking, share }) {
  const isProvider = share !== "admin";
  const amount = isProvider ? payout.provider_cents : payout.admin_cents;
  const subject = `Payout released: ${money(amount)}`;
  const html = layout("Your payout is on its way", `
    <p>Your ${isProvider ? "70% reviewer" : "30% provincial admin"} share for a completed booking has been released via Stripe. It typically arrives in your bank account within a few business days, depending on your bank.</p>
    ${rows([
      ["Service", booking?.service_title || "—"],
      ["Province", payout.province || booking?.province || "—"],
      ["Booking amount split 70/30 (service + tax, excl. platform fee)", money(payout.gross_cents)],
      ...(booking && platformFeeOf(booking) > 0
        ? [["Platform booking fee (retained by platform)", money(platformFeeOf(booking))],
           ["Total paid by candidate", money(booking.total_cents)]] : []),
      ["Your share", money(amount)],
    ])}
    ${btn(isProvider ? "Open your studio" : "Open province desk", isProvider ? "/provider" : "/admin")}`);
  const text = `Payout released: ${money(amount)} for ${booking?.service_title || "a completed booking"}. ${siteUrl()}${isProvider ? "/provider" : "/admin"}`;
  return { subject, html, text };
}

export function payoutSetupEmail({ name, role, province, url }) {
  const isAdmin = role === "province_admin";
  const share = isAdmin ? "30% provincial admin share" : "70% reviewer share";
  const subject = "Set up payouts: link your bank account to Drone Map Canada";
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
    ${isAdmin ? "province desk" : "reviewer studio"} — Stripe's secure setup opens from there.</p>`
    : btn("Set up payouts", isAdmin ? "/admin" : "/provider")}
    <p style="color:${MUTED}">Payouts are released as soon as a session is
    marked completed, then sent to your bank automatically.</p>`);
  const text = `Link your bank account to get paid your ${share} on Drone Map Canada: sign in at ${url || siteUrl() + (isAdmin ? "/admin" : "/provider")} and use the Set up payouts button (secure Stripe setup).`;
  return { subject, html, text };
}

export function providerInviteEmail({ name, city, province }) {
  const subject = "You're invited to Drone Map Canada — claim your reviewer profile";
  const html = layout("Your reviewer profile is ready to claim", `
    <p>Hi${name ? ` ${esc(name)}` : ""} — a reviewer profile${city ? ` in ${esc(city)}, ${esc(province || "")}` : ""}
    has been created for you on Drone Map Canada. Pilots can find you on the
    map, book a session, and pay securely into escrow.</p>
    <p><strong>To claim it:</strong> create your account with this email address,
    and your profile, services, and studio link to you automatically. Then
    we'll email you a secure link to connect your bank account so your 70%
    payout share (including its share of any tax collected) can be paid to you.</p>
    ${btn("Create my account", "/register")}`);
  const text = `Claim your Drone Map Canada reviewer profile by signing up with this email: ${siteUrl()}/register — then we'll send a secure link to connect your bank account for payouts.`;
  return { subject, html, text };
}

export function inviteEmail({ name, role, province, url, existing }) {
  const what = role === "province_admin"
    ? `provincial admin${province ? ` for ${province}` : ""}`
    : role === "platform_admin" ? "platform admin"
    : role === "provider" ? "reviewer" : "pilot";
  const subject = `You're invited to join Drone Map Canada as a ${what}`;
  const next = role === "platform_admin"
    ? `<p>When you ${existing ? "sign in" : "create your account"} with this email address, you'll have full platform admin access to Drone Map Canada.</p>`
    : role === "province_admin"
    ? `<p>When you ${existing ? "sign in" : "create your account"} with this email address, your province desk${province ? ` for ${esc(province)}` : ""} is assigned to you automatically. You'll then get a secure link to connect your bank account so your 30% provincial share can be paid to you.</p>`
    : role === "provider"
    ? `<p>When you ${existing ? "sign in" : "create your account"} with this email address, you'll be guided through setting up your reviewer profile, services, and prices. Pilots can then find you on the map, book, and pay securely into escrow — you receive 70% of each booking total (including 70% of any tax collected) after completion.</p>`
    : `<p>${existing ? "Sign in" : "Create your account"} with this email address to find a verified Canadian drone flight reviewer near you, book a time, and pay securely — your payment is held in escrow until your session is completed.</p>`;
  const html = layout(`You're invited${name ? `, ${name}` : ""}`, `
    <p>You've been invited to join <strong>Drone Map Canada</strong> as a <strong>${esc(what)}</strong>.</p>
    ${next}
    <p style="margin:24px 0"><a href="${esc(url)}" style="background:${TEAL};color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px;display:inline-block">${existing ? "Sign in to Drone Map Canada" : "Accept invite & create account"}</a></p>
    <p style="color:${MUTED}">Use this email address when you sign up so your invite is applied automatically. If you weren't expecting this invitation, you can ignore this email.</p>`);
  const text = `You're invited to join Drone Map Canada as a ${what}. ${existing ? "Sign in" : "Create your account"} with this email address: ${url}`;
  return { subject, html, text };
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

export function disputeAlertEmail({ booking, reason, source, payoutStatus }) {
  const b = booking;
  const subject = `Dispute raised: ${b.service_title || "booking"} — admin action needed`;
  const html = layout("A dispute needs your attention", `
    <p>A dispute was raised (${esc(source || "candidate")}). Payout release is
    held while the booking is disputed${payoutStatus === "paid"
      ? " — note this payout had already been released, so a reversal/refund may need to be handled manually in Stripe" : ""}.</p>
    ${rows([
      ["Service", b.service_title || "—"],
      ["Candidate", b.candidate_name || b.candidate_email || "—"],
      ["Candidate email", b.candidate_email || "—"],
      ["Reviewer", b.provider_name || "—"],
      ["Province", b.province || "—"],
      ["Scheduled", `${b.scheduled_date || ""} ${String(b.scheduled_time || "").slice(0, 5)}`],
      ["Total paid", money(b.total_cents)],
      ["Reason", reason || "—"],
    ])}
    ${btn("Open admin panel", "/platform?tab=transactions")}
    <p style="color:${MUTED}">Review the booking and completion record, contact the candidate and reviewer, then refund, reassign, or release as appropriate. Reply to this email to reach Drone Map Canada support.</p>`);
  const text = `Dispute raised: ${b.service_title} (${b.candidate_email || ""} / ${b.provider_name || ""}). Reason: ${reason || ""}. Admin: ${siteUrl()}/platform?tab=transactions`;
  return { subject, html, text };
}
export function disputeCandidateEmail({ booking, reason }) {
  const b = booking;
  const subject = `We received your dispute: ${b.service_title || "your booking"}`;
  const html = layout("Your dispute is with our team", `
    <p>Thanks${b.candidate_name ? `, ${esc(b.candidate_name)}` : ""}. We received your dispute and the platform admin has been brought in. Payout release is held while we review the booking and completion record.</p>
    ${rows([["Service", b.service_title || "—"],["Reviewer", b.provider_name || "—"],
      ["Scheduled", `${b.scheduled_date || ""} ${String(b.scheduled_time || "").slice(0, 5)}`],
      ["Total paid", money(b.total_cents)],["Your reason", reason || "—"]])}
    <p style="color:${MUTED}">We'll email you once we've reviewed it. If you have anything else to add, just reply to this email.</p>
    ${btn("View my bookings", "/bookings")}`);
  const text = `We received your dispute for ${b.service_title}. The platform admin is reviewing it; payout is held. ${siteUrl()}/bookings`;
  return { subject, html, text };
}

export function completionEmail({ booking, value }) {
  const b = booking;
  const subject = `Session completed: ${b.service_title || "your flight review"} `;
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
      : `<p style="color:${MUTED}">You booked as a guest — no account needed. If anything is wrong, reply to this email and our team (including the platform admin) will help.</p>`}`);
  const text = `Session completed: ${b.service_title} on ${value.date} ${value.start}-${value.end}, result ${value.result}${value.tc ? `, TC ref ${value.tc}` : ""}. Details: ${siteUrl()}/bookings`;
  return { subject, html, text };
}

export function bookingReassignedEmail({ booking, oldProviderName, newProviderName, audience, reason }) {
  const b = booking;
  const when = `${b.scheduled_date} ${String(b.scheduled_time || "").slice(0, 5)}`;
  const subject = audience === "candidate"
    ? `Your reviewer has changed: ${b.service_title || "your session"} on ${b.scheduled_date}`
    : audience === "new_provider"
    ? `Booking assigned to you: ${b.service_title || "session"} on ${b.scheduled_date}`
    : `Booking reassigned: ${b.service_title || "session"} on ${b.scheduled_date}`;
  const intro = audience === "candidate"
    ? `<p>Your session has been reassigned from <strong>${esc(oldProviderName || "your previous reviewer")}</strong> to <strong>${esc(newProviderName)}</strong>. Your date, time, and payment stay the same — payment remains held in escrow until the session is completed, and the new reviewer will provide the exact meeting location.</p>`
    : audience === "new_provider"
    ? `<p>A paid booking has been assigned to you${oldProviderName ? ` (previously with ${esc(oldProviderName)})` : ""}. Payment is held in escrow and your 70% share is released after you mark the session completed. Please contact the candidate to confirm the exact meeting location.</p>`
    : `<p>This booking has been reassigned to <strong>${esc(newProviderName)}</strong> and removed from your studio. Its payment follows the new reviewer, so no payout will be released to you for this booking.</p>`;
  const html = layout(subject.split(":")[0], `
    ${intro}
    ${rows([
      ["Service", b.service_title || "—"],
      ["Candidate", b.candidate_name || b.candidate_email || "—"],
      ["Reviewer", newProviderName || "—"],
      ["Date", b.scheduled_date],
      ["Start time", String(b.scheduled_time || "").slice(0, 5)],
      ["Location", [b.city, b.province].filter(Boolean).join(", ") || "—"],
      ["Total paid (unchanged)", money(b.total_cents)],
      ...(reason ? [["Reason", reason]] : []),
    ])}
    ${btn(audience === "candidate" ? "View my bookings" : "Open your studio",
          audience === "candidate" ? "/bookings" : "/provider")}
    <p style="color:${MUTED}">Questions? Just reply to this email.</p>`);
  const text = `${subject}. ${b.service_title || "Session"} with ${newProviderName}, ${when}, ${[b.city, b.province].filter(Boolean).join(", ")}. Total paid unchanged: ${money(b.total_cents)}. ${siteUrl()}${audience === "candidate" ? "/bookings" : "/provider"}`;
  return { subject, html, text };
}
