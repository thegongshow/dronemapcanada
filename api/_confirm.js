// Shared paid-booking transition used by the Stripe webhook and by
// /api/confirm-booking (return-from-checkout fallback). Idempotent: only
// a pending_payment booking transitions to scheduled, exactly once, so
// whichever path fires first wins and the other is a no-op.
import { db } from "./_lib.js";
import { sendEmail, bookingReceiptEmail, providerBookingEmail, adminBookingEmail } from "./_email.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function patchBooking(filter, paymentIntent) {
  const full = {
    status: "scheduled",
    paid_at: new Date().toISOString(),
    ...(paymentIntent ? { stripe_payment_intent_id: paymentIntent } : {}),
  };
  // Legacy rows may sit at 'pending' instead of 'pending_payment'; both
  // are unpaid states and this only runs for a Stripe-verified paid
  // session, so transitioning either is safe and idempotent.
  const unpaid = "status=in.(pending_payment,pending)";
  try {
    return await db(`bookings?${filter}&${unpaid}`, {
      method: "PATCH", prefer: "return=representation", body: full,
    });
  } catch (e) {
    // Legacy schema may lack paid_at / stripe_payment_intent_id: the
    // status transition itself must not die on optional columns. If the
    // status-only patch also throws (e.g. a legacy CHECK constraint
    // rejecting 'scheduled'), let it propagate so callers surface it —
    // see supabase/migrations/2026-12-15-booking-status-constraints.sql.
    console.warn("booking confirm full patch failed, status-only retry", e.message);
    return db(`bookings?${filter}&${unpaid}`, {
      method: "PATCH", prefer: "return=representation", body: { status: "scheduled" },
    });
  }
}

// Returns the transitioned booking row, or null if no pending booking
// matched (already confirmed, cancelled, or unrecorded).
export async function confirmPaidBooking({ bookingId, sessionId, paymentIntent,
  amountTotal, currency }) {
  // Never confirm on identity alone: the paid amount must match the
  // booking total in CAD (guards email/session mix-ups and tampering).
  if (amountTotal != null || currency) {
    const filter = bookingId && UUID.test(bookingId)
      ? `id=eq.${bookingId}`
      : sessionId ? `stripe_checkout_session_id=eq.${encodeURIComponent(sessionId)}` : null;
    if (!filter) return null;
    const [b] = await db(`bookings?${filter}&select=id,total_cents`);
    if (!b) return null;
    if (currency && String(currency).toLowerCase() !== "cad") return null;
    if (amountTotal != null && Number(amountTotal) !== Number(b.total_cents)) {
      console.warn("confirm amount mismatch", b.id, amountTotal, b.total_cents);
      return null;
    }
    bookingId = b.id;
  }
  let updated = null;
  if (bookingId && UUID.test(bookingId))
    updated = await patchBooking(`id=eq.${bookingId}`, paymentIntent);
  if (!updated?.length && sessionId)
    updated = await patchBooking(
      `stripe_checkout_session_id=eq.${encodeURIComponent(sessionId)}`, paymentIntent);
  if (!updated?.length) return null;

  const booking = updated[0];
  try {
    if (booking.service_id && UUID.test(booking.service_id)) {
      const [s] = await db(`services?id=eq.${booking.service_id}&select=bookings_count`);
      if (s) await db(`services?id=eq.${booking.service_id}`, {
        method: "PATCH", body: { bookings_count: (s.bookings_count || 0) + 1 },
      });
    }
  } catch (e) { console.warn("bookings_count update failed", e.message); }

  // Receipt + provider notification (no-op until RESEND_API_KEY is set).
  try {
    if (booking.candidate_email)
      await sendEmail({ to: booking.candidate_email, ...bookingReceiptEmail({ booking }) });
    let providerEmail = null;
    if (booking.provider_user_id) {
      const [pp] = await db(`profiles?id=eq.${booking.provider_user_id}&select=email`);
      providerEmail = pp?.email || null;
      if (providerEmail)
        await sendEmail({ to: providerEmail, ...providerBookingEmail({ booking }) });
    }
    // Admin copy with private candidate contact + notes (skip if the
    // reviewer already received it at the same address).
    const adminEmail = process.env.ADMIN_EMAIL || process.env.EMAIL_REPLY_TO ||
      "admin@dronemapcanada.ca";
    if (adminEmail && adminEmail.toLowerCase() !== String(providerEmail || "").toLowerCase())
      await sendEmail({ to: adminEmail, ...adminBookingEmail({ booking }) });
  } catch (e) { console.warn("booking emails failed", e.message); }

  return booking;
}
