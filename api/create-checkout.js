// POST /api/create-checkout
// Body: { service_id, scheduled_date, scheduled_time, notes?, aircraft?,
//         candidate_name? }
// Auth: Supabase JWT. Creates a pending_payment booking + Stripe Checkout
// Session (separate charges & transfers: funds held on platform balance,
// split later by release-payout). Returns { url } to redirect to Stripe.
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
    const [service] = await db(
      `services?id=eq.${service_id}&is_active=eq.true&select=*`
    );
    if (!service) return res.status(404).json({ error: "service_not_found" });

    // Provider must have finished Stripe Connect onboarding to be paid.
    const [acct] = await db(
      `provider_payout_accounts?user_id=eq.${service.provider_user_id}&select=stripe_onboarding_complete`
    );
    if (!acct?.stripe_onboarding_complete)
      return res.status(409).json({ error: "provider_not_payable" });

    // Slot conflict: overlapping pending (last 30 min) or scheduled booking.
    const conflicts = await db(
      `bookings?provider_id=eq.${service.provider_id}` +
        `&scheduled_date=eq.${scheduled_date}&scheduled_time=eq.${scheduled_time}` +
        `&status=in.(pending_payment,scheduled)&select=id,created_at,status`
    );
    const blocking = conflicts.some(
      (b) => b.status === "scheduled" ||
        Date.now() - new Date(b.created_at).getTime() < 30 * 60 * 1000
    );
    if (blocking) return res.status(409).json({ error: "slot_taken" });

    const [booking] = await db("bookings", {
      method: "POST",
      prefer: "return=representation",
      body: {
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
        total_cents: service.price_cents,
        notes: notes || null,
        aircraft: aircraft || null,
        candidate_name: candidate_name || null,
        candidate_email: user.email,
      },
    });

    const session = await stripe("checkout/sessions", {
      mode: "payment",
      currency: "cad",
      customer_email: user.email,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "cad",
            unit_amount: service.price_cents,
            product_data: { name: service.title },
          },
        },
      ],
      payment_intent_data: { transfer_group: `booking_${booking.id}` },
      metadata: { booking_id: booking.id },
      success_url: `${siteUrl()}/#/bookings?paid=1`,
      cancel_url: `${siteUrl()}/#/services/${service.id}?cancelled=1`,
    });

    await db(`bookings?id=eq.${booking.id}`, {
      method: "PATCH",
      body: { stripe_checkout_session_id: session.id },
    });

    return res.status(200).json({ url: session.url, booking_id: booking.id });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "checkout_failed" });
  }
}
