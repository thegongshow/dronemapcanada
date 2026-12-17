// POST /api/create-checkout
// Body: { service_id, scheduled_date, scheduled_time, notes?, aircraft?,
//         candidate_name?, candidate_phone, guest_name?, guest_email? }
// Candidate email + phone are required; contact details and notes are
// private to the assigned reviewer and platform admin (see _bookings).
// Auth: Supabase JWT, or guest checkout with guest_name + guest_email
// (account creation is optional; the booking is claimed by email if the
// guest later creates/signs into an account with the same address).
// Creates a pending_payment booking + Stripe Checkout
// Session (separate charges & transfers: funds held on platform balance,
// split later by release-payout). Returns { url } to redirect to Stripe.
import crypto from "node:crypto";
import { configured, notConfigured, db, requireUser, stripe, siteUrl } from "./_lib.js";
import { guestBotCheck, turnstileSiteKey } from "./_bot.js";

const LOGO_PNG_B64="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";
export default async function handler(req, res) {
  if (req.method==="GET" && (req.query?.logo || req.url?.includes("logo=1"))) {
    res.setHeader("Content-Type","image/png");
    res.setHeader("Cache-Control","public, max-age=86400");
    return res.status(200).send(Buffer.from(LOGO_PNG_B64,"base64"));
  }
  if (!configured()) return notConfigured(res);
  // Public Turnstile site key for the guest booking form (empty = the
  // invisible honeypot/rate-limit fallback is in use).
  if (req.method === "GET" && (req.query?.turnstile || req.url?.includes("turnstile=1")))
    return res.status(200).json({ site_key: turnstileSiteKey() });
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  const user = await requireUser(req);
  const { service_id, scheduled_date, scheduled_time, notes, aircraft, candidate_name,
          candidate_phone, guest_name, guest_email, lang } = req.body || {};
  if (!service_id || !scheduled_date || !scheduled_time)
    return res.status(400).json({ error: "missing_fields" });
  const guestName = String(guest_name || candidate_name || "").trim().slice(0, 120);
  const guestEmail = String(guest_email || "").trim().toLowerCase().slice(0, 254);
  const candidateEmail = String(user?.email || guestEmail).trim().toLowerCase();
  const candidateName = String(candidate_name || guestName || "").trim().slice(0, 120);
  if (!user && (!guestName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail)))
    return res.status(400).json({ error: "guest_details_required",
      message: "Enter your name and a valid email to book as a guest." });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidateEmail))
    return res.status(400).json({ error: "candidate_email_required",
      message: "A valid email address is required to book." });
  const candidatePhone = String(candidate_phone || "").trim().slice(0, 32);
  const phoneDigits = candidatePhone.replace(/\D/g, "");
  if (!/^\+?[0-9\s().-]+$/.test(candidatePhone) ||
      phoneDigits.length < 10 || phoneDigits.length > 15)
    return res.status(400).json({ error: "candidate_phone_required",
      message: "Enter a valid phone number so your reviewer can reach you." });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(scheduled_date) ||
      isNaN(Date.parse(scheduled_date + "T12:00:00Z")) ||
      !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(scheduled_time))
    return res.status(400).json({ error: "invalid_schedule" });
  // Reject dates clearly in the past (one-day grace for time zones).
  const grace = new Date(Date.now() - 36 * 3600 * 1000).toISOString().slice(0, 10);
  if (scheduled_date < grace)
    return res.status(400).json({ error: "invalid_schedule",
      message: "That date has passed. Please choose another day." });

  // Bot protection for guest checkout (Turnstile when configured,
  // otherwise honeypot + timing + rate limits). Signed-in customers
  // are never challenged.
  if (!user) {
    const bot = await guestBotCheck(req, { email: guestEmail });
    if (bot) return res.status(bot.status).json(
      { error: bot.error, message: bot.message });
  }

  try {
    let service = null;
    try {
      [service] = await db(
        `services?id=eq.${encodeURIComponent(service_id)}&is_active=eq.true&select=*`
      );
    } catch (e) { console.warn("service lookup failed, trying seed catalogue", e.message); }
    // Seed catalogue fallback: until providers/services are seeded in the DB,
    // the front end lists these slug-id services (Robin Bloch / Scott Stren).
    if (!service) service = SEED_SERVICES[service_id] || null;
    if (!service) return res.status(404).json({ error: "service_not_found" });

    // Resolve the reviewer's account from their provider profile.
    // Services created before the reviewer claimed their profile (or
    // seed-catalogue services) carry provider_user_id null; copying
    // that onto the booking makes it invisible to the reviewer under
    // RLS. The profile's user_id is the source of truth.
    if (!service.provider_user_id) {
      try {
        let prof = null;
        if (service.provider_id) {
          [prof] = await db(
            `provider_profiles?id=eq.${service.provider_id}` +
            `&select=id,user_id,display_name`);
        } else if (service.provider_name) {
          const rows = await db(
            `provider_profiles?display_name=eq.${encodeURIComponent(service.provider_name)}` +
            `&province=eq.${encodeURIComponent(service.province)}` +
            `&select=id,user_id,display_name`);
          if (rows?.length === 1) prof = rows[0];
        }
        if (prof) {
          service.provider_id = prof.id;
          service.provider_user_id = prof.user_id || null;
          service.provider_name = service.provider_name || prof.display_name;
          service.seed = false;
        }
      } catch (e) { console.warn("provider resolve skipped", e.message); }
    }

    // Stripe Connect onboarding gates payout release, not checkout: funds are
    // held on the platform balance (escrow) until release-payout, which
    // requires an onboarded account. Missing table/row must not block payment.
    if (service.provider_user_id) {
      try {
        await db(`provider_payout_accounts?user_id=eq.${service.provider_user_id}&select=stripe_onboarding_complete`);
      } catch (e) { console.warn("payout account check skipped", e.message); }
    }

    if (user && service.provider_user_id && user.id === service.provider_user_id)
      return res.status(400).json({ error: "self_booking",
        message: "You can't book your own service." });

    // Booking hours are 7:00 a.m.-7:00 p.m. for every reviewer.
    {
      const [bh, bm] = scheduled_time.slice(0, 5).split(":").map(Number);
      const bStart = bh * 60 + bm;
      if (bStart < 7 * 60 || bStart + (service.duration_min || 60) > 19 * 60)
        return res.status(409).json({ error: "provider_unavailable",
          message: "Bookings are available between 7:00 a.m. and 7:00 p.m." });
    }
    // Slot conflict: overlapping pending (last 30 min) or scheduled booking.
    const toMin = (t) => { const [h, m] = String(t).slice(0, 5).split(":").map(Number); return h * 60 + m; };
    const startMin = toMin(scheduled_time);
    const endMin = startMin + (service.duration_min || 60);
    const conflicts = service.seed ? [] : await db(
      `bookings?provider_id=eq.${service.provider_id}` +
        `&scheduled_date=eq.${scheduled_date}` +
        `&status=in.(pending_payment,scheduled)&select=id,created_at,status,scheduled_time,duration_min`
    );
    const blocking = conflicts.some((b) => {
      const bs = toMin(b.scheduled_time), be = bs + (b.duration_min || 60);
      const overlaps = startMin < be && bs < endMin;
      return overlaps && (b.status === "scheduled" ||
        Date.now() - new Date(b.created_at).getTime() < 65 * 60 * 1000);
    });
    if (blocking) return res.status(409).json({ error: "slot_taken" });

    // Taxes: provider opt-in with a tax number; rates stored per provider.
    let prov = null;
    try {
      if (service.seed) throw new Error("seed service: no tax profile");
      [prov] = await db(
        `provider_profiles?id=eq.${service.provider_id}` +
          `&select=display_name,city,province,legal_name,charge_taxes,tax_number,tax_rates,availability,verified,suspended`
      );
    } catch { /* tax migration not run yet: charge no tax */ }
    // Availability is a hard rule: only days the reviewer ticked in
    // Studio are bookable, and booking hours are 7:00 a.m.-7:00 p.m.
    // An unticked day, a session outside 7-7, or no days set = not
    // available. Stored legacy hours are ignored.
    if (prov && (prov.suspended || prov.verified === false))
      return res.status(409).json({ error: "provider_unavailable",
        message: "This reviewer is not accepting bookings right now." });
    if (prov && Array.isArray(prov.availability)) {
      const weekday = new Date(scheduled_date + "T12:00:00Z").getUTCDay();
      const slot = prov.availability.find((a) => Number(a.day) === weekday);
      if (!slot || startMin < 7 * 60 || endMin > 19 * 60)
        return res.status(409).json({ error: "provider_unavailable",
          message: "This reviewer is not available at that day/time." });
    }
    const subtotal_cents = service.price_cents;
    const taxLines =
      prov?.charge_taxes && prov?.tax_number && Array.isArray(prov.tax_rates)
        ? prov.tax_rates
            .filter((x) => Number(x.rate) > 0 && Number(x.rate) <= 30)
            .map((x) => ({
              label: x.label,
              rate: Number(x.rate),
              cents: Math.round((subtotal_cents * Number(x.rate)) / 100),
            }))
        : [];
    const tax_cents = taxLines.reduce((a, l) => a + l.cents, 0);
    // Customer pays service+tax only — no platform booking fee on top.
    // On completion that total splits 70% provider / 25% province /
    // 5% platform; the platform share covers Stripe processing and
    // any remainder accrues to the platform.
    // Supplier snapshot for the customer invoice/receipt: the
    // provider (or their school/company) is the supplier of the
    // service; Drone Map Canada is the booking marketplace only.
    // Snapshot at booking time so later profile edits never rewrite
    // an issued receipt. Tax number shown only when tax is charged.
    const supplier = {
      supplier_name: (prov?.legal_name || prov?.display_name ||
        service.provider_name || "").trim().slice(0, 160) || null,
      supplier_tax_number: taxLines.length ? (prov?.tax_number || null) : null,
      supplier_city: prov?.city || service.city || null,
      supplier_province: service.province || prov?.province || null,
    };
    const split_base_cents = subtotal_cents + tax_cents;
    const platform_fee_cents = 0;
    const total_cents = split_base_cents;

    const bookingBody = {
        status: "pending_payment",
        candidate_id: user?.id || null,
        service_id: service.id,
        provider_id: service.provider_id,
        provider_user_id: service.provider_user_id,
        service_title: service.title,
        provider_name: service.provider_name,
        province: service.province,
        city: service.city,
        scheduled_date,
        scheduled_time,
        duration_min: service.duration_min,
        subtotal_cents,
        tax_cents,
        tax_breakdown: taxLines,
        platform_fee_cents,
        total_cents,
        notes: notes ? String(notes).slice(0, 1000) : null,
        aircraft: aircraft ? String(aircraft).slice(0, 200) : null,
        candidate_name: candidateName || null,
        candidate_email: candidateEmail,
        candidate_phone: candidatePhone,
        ...supplier,
    };
    let booking = null;
    const attempts = [bookingBody];
    // Before the platform_fee_cents migration runs, retry without it.
    // New bookings store 0 there (no customer platform fee).
    const { platform_fee_cents: _pf, ...noFee } = bookingBody;
    attempts.push(noFee);
    const { subtotal_cents: _s, tax_cents: _t, tax_breakdown: _b, ...noTax } = noFee;
    attempts.push(noTax);
    // Seed service: service_id is a slug, not a DB row. Drop only it
    // first so provider_id/provider_user_id (resolved above) survive —
    // the reviewer/province visibility depends on them.
    const { service_id: _sidOnly, ...noServiceFk } = noTax;
    attempts.push(noServiceFk);
    const { service_id: _sid, provider_id: _pid, provider_user_id: _puid, ...noFk } = noTax;
    attempts.push(noFk);
    const { status: _st, ...noStatus } = noFk;
    attempts.push(noStatus);
    // Before the candidate_phone migration runs, retry each shape
    // without it so checkout never breaks (contact then lives only in
    // the provider/admin notification path once the column exists).
    const allAttempts = attempts.flatMap((body) => {
      const { candidate_phone: _cp, ...noPhone } = body;
      const { supplier_name: _sn, supplier_tax_number: _stn,
        supplier_city: _sc, supplier_province: _sp, ...noSupplier } = noPhone;
      // Full snapshot first; fall back without it only if the
      // supplier-invoicing migration has not run yet.
      return [body, noPhone, noSupplier];
    });
    for (const body of allAttempts) {
      try {
        [booking] = await db("bookings", { method: "POST", prefer: "return=representation", body });
        if (booking) break;
      } catch (e) { console.warn("booking insert attempt failed", e.message); }
    }
    if (!booking) {
      // Never take payment for a booking we could not record (e.g. guest
      // checkout before the guest-bookings migration is run).
      return res.status(503).json({ error: "booking_unavailable",
        message: user
          ? "Booking is temporarily unavailable. Please try again shortly."
          : "Guest booking is temporarily unavailable. Please create an account or try again shortly." });
    }

    let session;
    try {
    const fr = lang === "fr";
    const sessionParams = {
      mode: "payment",
      submit_type: "book",
      locale: fr ? "fr-CA" : "en",
      excluded_payment_method_types: ["wechat_pay"],
      // No payment-method allowlist: Stripe Checkout uses the Dashboard
      // payment-method settings, so card plus Apple Pay / Google Pay
      // wallets show automatically on supported devices/browsers.
      // (Current API versions reject payment_method_types, and a
      // card-only allowed_payment_method_types would hide wallets.)
      // Themed to match the site: dark navy + sky, light rounded card.
      branding_settings: {
        display_name: "Drone Map Canada",
        background_color: "#0b1b2e",
        button_color: "#0284c7",
        border_style: "rounded",
        font_family: "inter",
        icon: { type: "url", url: `${siteUrl()}/logo.png` },
      },
      custom_text: {
        submit: { message: fr
          ? "Votre paiement est conservé en sécurité et l’évaluateur est payé après votre séance."
          : "Your payment is held safely — the reviewer is paid after your session." },
        after_submit: { message: fr
          ? "Merci! Nous confirmons votre paiement — votre réservation sera confirmée à l’écran suivant."
          : "Thank you! We are confirming your payment — your booking confirmation appears on the next screen." },
      },
      /* Stripe requires 30min-24h from ITS creation time; exactly 30
         is already under the minimum when the request lands. */
      expires_at: Math.floor(Date.now() / 1000) + 60 * 60,
      customer_email: candidateEmail,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "cad",
            unit_amount: split_base_cents,
            product_data: {
              name: service.title,
              description: `${service.provider_name || ""} · ${service.city || ""}, ${service.province || ""} · ${scheduled_date} ${scheduled_time.slice(0, 5)}`.trim(),
              images: [`${siteUrl()}/logo.png`],
            },
          },
        },
      ],
      payment_intent_data: { transfer_group: `booking_${booking.id}` },
      metadata: { booking_id: booking.id, platform_fee_cents: "0",
        split: "provider_70_province_25_platform_5",
        split_base_cents: String(split_base_cents), service_id: String(service.id),
        service_title: service.title, provider_name: service.provider_name || "",
        scheduled_date, scheduled_time, guest: user ? "false" : "true" },
      success_url: user
        ? `${siteUrl()}/bookings?paid=1&session_id={CHECKOUT_SESSION_ID}`
        : `${siteUrl()}/booking-confirmed?session_id={CHECKOUT_SESSION_ID}` +
          `&email=${encodeURIComponent(candidateEmail)}&name=${encodeURIComponent(candidateName)}`,
      cancel_url: `${siteUrl()}/services/${serviceSlug(service)}?cancelled=1`,
    };
    try {
      session = await stripe("checkout/sessions", sessionParams,
        { idempotencyKey: `checkout_booking_${booking.id}` });
    } catch (e1) {
      /* Branding/custom text and the payment-method allowlist are
         version-sensitive Checkout params; if the account API version
         rejects them, never block payment — retry once plain, letting
         Stripe use Dashboard payment methods (different idempotency
         key: params changed). */
      if (!/branding|custom_text|font|icon|payment_method|unknown parameter|no longer supported/i.test(e1.message)) throw e1;
      console.warn("checkout params rejected, retrying plain:", e1.message);
      delete sessionParams.branding_settings;
      delete sessionParams.custom_text;
      delete sessionParams.excluded_payment_method_types;
      session = await stripe("checkout/sessions", sessionParams,
        { idempotencyKey: `checkout_booking_${booking.id}_plain` });
    }
    } catch (e) {
      // Don't leave a pending booking squatting the slot with no
      // payable session attached.
      try { await db(`bookings?id=eq.${booking.id}&status=eq.pending_payment`,
        { method: "PATCH", body: { status: "cancelled" } }); } catch {}
      throw e;
    }

    if (!booking.unrecorded) {
      try {
        await db(`bookings?id=eq.${booking.id}`, {
          method: "PATCH",
          body: { stripe_checkout_session_id: session.id },
        });
      } catch (e) { console.warn("booking session patch failed", e.message); }
    }

    return res.status(200).json({ url: session.url, booking_id: booking.id });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "checkout_failed" });
  }
}

// Clean service URL slug (title-provider-city), matching index.html;
// old ID links still resolve client-side and canonicalize to this.
function serviceSlug(service){
  const slug=String([service.title,service.provider_name,service.city].filter(Boolean).join(" "))
    .normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase()
    .replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"");
  return slug||encodeURIComponent(service.id);
}

// Mirrors the front-end seed catalogue in index.html (prices in cents).
const SEED_PROVIDERS = {
  "robin-bloch": { provider_name: "Robin Bloch", city: "Kelowna", province: "BC" },
  "scott-stren": { provider_name: "Scott Stren", city: "Toronto", province: "ON" },
};
const SEED_OFFERINGS = {
  "roc-a": { title: "ROC-A Exam", price_cents: 4500, duration_min: 40 },
  "l1-review": { title: "Level 1 Complex Flight Review", price_cents: 45000, duration_min: 150 },
  "l1-prep": { title: "Level 1 Prep Training", price_cents: 17500, duration_min: 60 },
  "adv-review": { title: "Advanced Flight Review", price_cents: 25000, duration_min: 90 },
  "adv-prep": { title: "Advanced Prep Training", price_cents: 17500, duration_min: 60 },
};
const SEED_SERVICES = {};
for (const [pid, prov] of Object.entries(SEED_PROVIDERS))
  for (const [key, off] of Object.entries(SEED_OFFERINGS)) {
    const id = `${pid}-${key}`;
    SEED_SERVICES[id] = { id, seed: true, provider_id: null, provider_user_id: null,
      ...prov, ...off,
      duration_min: pid === "scott-stren" && key === "adv-review" ? 120 : off.duration_min };
  }
