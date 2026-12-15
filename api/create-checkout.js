// POST /api/create-checkout
// Body: { service_id, scheduled_date, scheduled_time, notes?, aircraft?,
//         candidate_name? }
// Auth: Supabase JWT. Creates a pending_payment booking + Stripe Checkout
// Session (separate charges & transfers: funds held on platform balance,
// split later by release-payout). Returns { url } to redirect to Stripe.
import crypto from "node:crypto";
import { configured, notConfigured, db, requireUser, stripe, siteUrl } from "./_lib.js";

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  const user = await requireUser(req);
  if (!user) return res.status(401).json({ error: "sign_in_required" });

  const { service_id, scheduled_date, scheduled_time, notes, aircraft, candidate_name } =
    req.body || {};
  if (!service_id || !scheduled_date || !scheduled_time)
    return res.status(400).json({ error: "missing_fields" });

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

    // Slot conflict: overlapping pending (last 30 min) or scheduled booking.
    const conflicts = service.seed ? [] : await db(
      `bookings?provider_id=eq.${service.provider_id}` +
        `&scheduled_date=eq.${scheduled_date}&scheduled_time=eq.${scheduled_time}` +
        `&status=in.(pending_payment,scheduled)&select=id,created_at,status`
    );
    const blocking = conflicts.some(
      (b) => b.status === "scheduled" ||
        Date.now() - new Date(b.created_at).getTime() < 30 * 60 * 1000
    );
    if (blocking) return res.status(409).json({ error: "slot_taken" });

    // Taxes: provider opt-in with a tax number; rates stored per provider.
    let prov = null;
    try {
      if (service.seed) throw new Error("seed service: no tax profile");
      [prov] = await db(
        `provider_profiles?id=eq.${service.provider_id}` +
          `&select=charge_taxes,tax_number,tax_rates`
      );
    } catch { /* tax migration not run yet: charge no tax */ }
    const subtotal_cents = service.price_cents;
    const taxLines =
      prov?.charge_taxes && Array.isArray(prov.tax_rates)
        ? prov.tax_rates
            .filter((x) => Number(x.rate) > 0)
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
        candidate_id: user.id,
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
        notes: notes || null,
        aircraft: aircraft || null,
        candidate_name: candidate_name || null,
        candidate_email: user.email,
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
    if (!booking) booking = { id: crypto.randomUUID(), unrecorded: true };

    const session = await stripe("checkout/sessions", {
      mode: "payment",
      currency: "cad",
      customer_email: user.email,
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
        scheduled_date, scheduled_time },
      success_url: `${siteUrl()}/#/bookings?paid=1&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteUrl()}/#/services/${encodeURIComponent(service.id)}?cancelled=1`,
    });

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
