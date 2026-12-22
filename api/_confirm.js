// Shared paid-booking transition used by the Stripe webhook and by
// /api/confirm-booking (return-from-checkout fallback). Idempotent: only
// a pending_payment booking transitions to scheduled, exactly once, so
// whichever path fires first wins and the other is a no-op.
import { db, stripeGet } from "./_lib.js";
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
export async function confirmPaidBooking(args) {
  const detailed = await confirmPaidBookingDetailed(args);
  return detailed.booking;
}

// Detailed outcome so the webhook can distinguish "already confirmed"
// (safe duplicate) from paid-but-unmatched/cancelled/mismatched
// (auto-refund + alert) instead of treating every null the same.
export async function confirmPaidBookingDetailed({ bookingId, sessionId, paymentIntent,
  amountTotal, currency }) {
  // Never confirm on identity alone: the paid amount must match the
  // booking total in CAD (guards email/session mix-ups and tampering).
  if (amountTotal != null || currency) {
    const filter = bookingId && UUID.test(bookingId)
      ? `id=eq.${bookingId}`
      : sessionId ? `stripe_checkout_session_id=eq.${encodeURIComponent(sessionId)}` : null;
    if (!filter) return { booking: null, state: "missing" };
    const [b] = await db(`bookings?${filter}&select=id,total_cents,status`);
    if (!b) return { booking: null, state: "missing" };
    if (currency && String(currency).toLowerCase() !== "cad")
      return { booking: null, state: "currency_mismatch", existing: b };
    if (amountTotal != null && Number(amountTotal) !== Number(b.total_cents)) {
      console.warn("confirm amount mismatch", b.id, amountTotal, b.total_cents);
      return { booking: null, state: "amount_mismatch", existing: b };
    }
    bookingId = b.id;
  }
  let updated = null;
  if (bookingId && UUID.test(bookingId))
    updated = await patchBooking(`id=eq.${bookingId}`, paymentIntent);
  if (!updated?.length && sessionId)
    updated = await patchBooking(
      `stripe_checkout_session_id=eq.${encodeURIComponent(sessionId)}`, paymentIntent);
  if (!updated?.length) {
    // Already scheduled/completed = duplicate delivery, never refund.
    // Cancelled/disputed = paid after cancellation, caller refunds.
    let existing = null;
    try {
      const filter = bookingId && UUID.test(bookingId)
        ? `id=eq.${bookingId}`
        : sessionId ? `stripe_checkout_session_id=eq.${encodeURIComponent(sessionId)}` : null;
      if (filter) [existing] = await db(`bookings?${filter}&select=id,status,total_cents`);
    } catch {}
    const state = ["scheduled", "completed"].includes(existing?.status)
      ? "already_confirmed"
      : existing ? `unmatched_${existing.status || "unknown"}` : "missing";
    return { booking: null, state, existing };
  }

  const booking = updated[0];
  // Best-effort charge/payment-method snapshot for the receipt.
  if (paymentIntent && !booking.payment_method_label) {
    try {
      const pi = await stripeGet(
        `payment_intents/${encodeURIComponent(paymentIntent)}?expand[]=latest_charge`);
      const charge = typeof pi.latest_charge === "object" ? pi.latest_charge : null;
      const details = charge?.payment_method_details || {};
      const card = details.card || {};
      const label = details.type === "card" && card.brand
        ? `${card.brand} card${card.last4 ? ` ending ${card.last4}` : ""}`
        : details.type || null;
      if (charge?.id || label) {
        booking.stripe_charge_id = booking.stripe_charge_id || charge?.id || null;
        booking.payment_method_label = label;
        await db(`bookings?id=eq.${booking.id}`, { method: "PATCH",
          body: { ...(charge?.id ? { stripe_charge_id: charge.id } : {}),
            ...(label ? { payment_method_label: label } : {}) } })
          .catch(async () => {
            if (charge?.id) await db(`bookings?id=eq.${booking.id}`,
              { method: "PATCH", body: { stripe_charge_id: charge.id } })
              .catch(() => {});
          });
      }
    } catch (e) { console.warn("payment method snapshot skipped", e.message); }
  }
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
      await sendEmail({ to: booking.candidate_email, idempotencyKey: `booking_receipt_${booking.id}`, ...bookingReceiptEmail({ booking }) });
    let providerEmail = null;
    if (booking.provider_user_id) {
      const [pp] = await db(`profiles?id=eq.${booking.provider_user_id}&select=email`);
      providerEmail = pp?.email || null;
      if (providerEmail)
        await sendEmail({ to: providerEmail, idempotencyKey: `booking_provider_${booking.id}`, ...providerBookingEmail({ booking }) });
    }
    // Admin copy with private candidate contact + notes (skip if the
    // reviewer already received it at the same address).
    const adminEmail = process.env.ADMIN_EMAIL || process.env.EMAIL_REPLY_TO ||
      "admin@dronemapcanada.ca";
    if (adminEmail && adminEmail.toLowerCase() !== String(providerEmail || "").toLowerCase())
      await sendEmail({ to: adminEmail, idempotencyKey: `booking_admin_${booking.id}`, ...adminBookingEmail({ booking }) });
  } catch (e) { console.warn("booking emails failed", e.message); }

  return { booking, state: "confirmed" };
}
