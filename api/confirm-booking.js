// POST /api/confirm-booking
// Return-from-checkout fallback: if the Stripe webhook was delayed,
// misconfigured, or failed signature verification, the candidate's
// browser calls this on landing back at #/bookings?paid=1. The server
// re-verifies payment directly with Stripe (never trusts the client),
// checks the booking belongs to the signed-in candidate, then applies
// the same idempotent pending_payment -> scheduled transition.
// Body: { session_id? } — without one, recent paid Checkout Sessions
// are matched against the candidate's own pending bookings.
import { configured, notConfigured, db, requireUser, stripeGet } from "./_lib.js";
import { confirmPaidBooking } from "./_confirm.js";

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  if (!user) return res.status(401).json({ error: "sign_in_required" });

  try {
    const { session_id } = req.body || {};
    let sessions = [];
    if (session_id) {
      sessions = [await stripeGet(`checkout/sessions/${encodeURIComponent(session_id)}`)];
    } else {
      const pending = await db(
        `bookings?candidate_id=eq.${user.id}&status=eq.pending_payment&select=id`);
      if (!pending?.length) return res.status(200).json({ confirmed: false, reason: "no_pending" });
      const ids = new Set(pending.map((b) => b.id));
      const list = await stripeGet("checkout/sessions?limit=100");
      sessions = (list.data || []).filter(
        (s) => s.payment_status === "paid" && ids.has(s.metadata?.booking_id));
    }

    for (const session of sessions) {
      if (session.payment_status !== "paid") continue;
      const bookingId = session.metadata?.booking_id;
      if (!bookingId) continue;
      const [booking] = await db(
        `bookings?id=eq.${encodeURIComponent(bookingId)}&select=id,candidate_id,status`);
      if (!booking || booking.candidate_id !== user.id) continue;
      if (booking.status === "scheduled")
        return res.status(200).json({ confirmed: true, already: true, booking_id: bookingId });
      const updated = await confirmPaidBooking({
        bookingId, sessionId: session.id, paymentIntent: session.payment_intent,
      });
      if (updated)
        return res.status(200).json({ confirmed: true, booking_id: bookingId });
    }
    return res.status(200).json({ confirmed: false, reason: "no_paid_session" });
  } catch (e) {
    console.error("confirm-booking failed", e);
    return res.status(500).json({ error: "confirm_failed" });
  }
}
