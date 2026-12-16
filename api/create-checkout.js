// POST /api/create-checkout
// Body: { service_id, scheduled_date, scheduled_time, notes?, aircraft?,
//         candidate_name?, guest_name?, guest_email? }
// Auth: Supabase JWT, or guest checkout with guest_name + guest_email
// (account creation is optional; the booking is claimed by email if the
// guest later creates/signs into an account with the same address).
// Creates a pending_payment booking + Stripe Checkout
// Session (separate charges & transfers: funds held on platform balance,
// split later by release-payout). Returns { url } to redirect to Stripe.
import crypto from "node:crypto";
import { configured, notConfigured, db, requireUser, stripe, siteUrl } from "./_lib.js";

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  const user = await requireUser(req);
  const { service_id, scheduled_date, scheduled_time, notes, aircraft, candidate_name,
          guest_name, guest_email } = req.body || {};
  if (!service_id || !scheduled_date || !scheduled_time)
    return res.status(400).json({ error: "missing_fields" });
  const guestName = String(guest_name || candidate_name || "").trim().slice(0, 120);
  const guestEmail = String(guest_email || "").trim().toLowerCase().slice(0, 254);
  const candidateEmail = String(user?.email || guestEmail).trim().toLowerCase();
  const candidateName = String(candidate_name || guestName || "").trim().slice(0, 120);
  if (!user && (!guestName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail)))
    return res.status(400).json({ error: "guest_details_required",
      message: "Enter your name and a valid email to book as a guest." });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(scheduled_date) ||
      isNaN(Date.parse(scheduled_date + "T12:00:00Z")) ||
      !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(scheduled_time))
    return res.status(400).json({ error: "invalid_schedule" });
  // Reject dates clearly in the past (one-day grace for time zones).
  const grace = new Date(Date.now() - 36 * 3600 * 1000).toISOString().slice(0, 10);
  if (scheduled_date < grace)
    return res.status(400).json({ error: "invalid_schedule",
      message: "That date has passed. Please choose another day." });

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
        Date.now() - new Date(b.created_at).getTime() < 30 * 60 * 1000);
    });
    if (blocking) return res.status(409).json({ error: "slot_taken" });

    // Taxes: provider opt-in with a tax number; rates stored per provider.
    let prov = null;
    try {
      if (service.seed) throw new Error("seed service: no tax profile");
      [prov] = await db(
        `provider_profiles?id=eq.${service.provider_id}` +
          `&select=charge_taxes,tax_number,tax_rates,availability,verified,suspended`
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
    const total_cents = subtotal_cents + tax_cents;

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
        total_cents,
        notes: notes ? String(notes).slice(0, 1000) : null,
        aircraft: aircraft ? String(aircraft).slice(0, 200) : null,
        candidate_name: candidateName || null,
        candidate_email: candidateEmail,
    };
    let booking = null;
    const attempts = [bookingBody];
    const { subtotal_cents: _s, tax_cents: _t, tax_breakdown: _b, ...noTax } = bookingBody;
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
    for (const body of attempts) {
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
    session = await stripe("checkout/sessions", {
      mode: "payment",
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      currency: "cad",
      customer_email: candidateEmail,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "cad",
            unit_amount: total_cents,
            product_data: { name: service.title },
          },
        },
      ],
      payment_intent_data: { transfer_group: `booking_${booking.id}` },
      metadata: { booking_id: booking.id, service_id: String(service.id),
        service_title: service.title, provider_name: service.provider_name || "",
        scheduled_date, scheduled_time, guest: user ? "false" : "true" },
      success_url: user
        ? `${siteUrl()}/#/bookings?paid=1&session_id={CHECKOUT_SESSION_ID}`
        : `${siteUrl()}/#/booking-confirmed?session_id={CHECKOUT_SESSION_ID}` +
          `&email=${encodeURIComponent(candidateEmail)}&name=${encodeURIComponent(candidateName)}`,
      cancel_url: `${siteUrl()}/#/services/${encodeURIComponent(service.id)}?cancelled=1`,
    }, { idempotencyKey: `checkout_booking_${booking.id}` });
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
