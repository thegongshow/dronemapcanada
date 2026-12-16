// POST /api/confirm-booking
// Return-from-checkout fallback: if the Stripe webhook was delayed,
// misconfigured, or failed signature verification, the candidate's
// browser calls this on landing back at #/bookings?paid=1 (and on any
// later bookings view while a booking is still pending_payment). The
// server re-verifies payment directly with Stripe (never trusts the
// client), checks the booking belongs to the signed-in candidate (or
// the caller is platform admin; guests may confirm only by presenting
// their own Stripe Checkout session_id from the success redirect), then
// applies the same idempotent
// pending_payment -> scheduled transition.
// Body: { session_id? } — without one, recent paid Checkout Sessions
// are matched against the candidate's own pending bookings by booking
// id metadata, stored checkout session id, or candidate email.
// Every non-confirmation returns a machine-readable `reason` so a
// stuck booking is diagnosable from the browser console / response.
import { configured, notConfigured, db, requireUser, stripeGet } from "./_lib.js";
import { confirmPaidBooking } from "./_confirm.js";

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  const { session_id } = req.body || {};
  if (!user && !session_id)
    return res.status(401).json({ error: "sign_in_required" });

  try {
    // Platform admin may confirm any booking (e.g. testing on own site,
    // or a booking whose candidate_id doesn't match the admin account).
    let isAdmin = false;
    if (user) {
      try {
        const [prof] = await db(`profiles?id=eq.${user.id}&select=role`);
        isAdmin = prof?.role === "platform_admin";
      } catch (e) { console.warn("confirm-booking role check failed", e.message); }
    }

    let sessions = [];
    if (session_id) {
      sessions = [await stripeGet(`checkout/sessions/${encodeURIComponent(session_id)}`)];
    } else {
      const list = await stripeGet("checkout/sessions?limit=100");
      sessions = (list.data || []).filter((s) => s.payment_status === "paid");
    }
    if (!sessions.length)
      return res.status(200).json({ confirmed: false, reason: "no_paid_sessions" });

    // Scope pending bookings: admin = all, signed-in candidate = theirs
    // (plus guest bookings under their email, claimed on sign-in), guest
    // = only the booking tied to the presented Checkout session.
    let pending;
    if (isAdmin) {
      pending = await db(
        "bookings?status=eq.pending_payment&select=id,candidate_id,candidate_email,stripe_checkout_session_id");
    } else if (user) {
      const email = String(user.email || "").toLowerCase();
      pending = await db(
        `bookings?or=(candidate_id.eq.${user.id}` +
        (email ? `,candidate_email.eq.${encodeURIComponent(email)}` : "") +
        `)&status=eq.pending_payment&select=id,candidate_id,candidate_email,stripe_checkout_session_id`);
    } else {
      const metaId = sessions[0]?.metadata?.booking_id;
      const ors = [`stripe_checkout_session_id.eq.${encodeURIComponent(session_id)}`];
      if (/^[0-9a-f-]{36}$/i.test(metaId || "")) ors.push(`id.eq.${metaId}`);
      pending = await db(
        `bookings?or=(${ors.join(",")})&status=eq.pending_payment&select=id,candidate_id,candidate_email,stripe_checkout_session_id`);
    }
    pending = pending || [];
    if (!pending.length) {
      // Already confirmed by the webhook is success for the guest page.
      const metaId = sessions[0]?.metadata?.booking_id;
      if (session_id && sessions[0]?.payment_status === "paid" &&
          /^[0-9a-f-]{36}$/i.test(metaId || "")) {
        const [now] = await db(`bookings?id=eq.${metaId}&select=id,status`);
        if (now?.status === "scheduled")
          return res.status(200).json({ confirmed: true, already: true, booking_id: now.id });
      }
      return res.status(200).json({ confirmed: false, reason: "no_pending" });
    }

    const reasons = [];
    for (const session of sessions) {
      if (session.payment_status !== "paid") { reasons.push("session_unpaid"); continue; }
      const metaId = session.metadata?.booking_id;
      // Linkage only by booking metadata or stored session id — never
      // by email alone (a cheaper/older paid session must not confirm
      // a different pending booking).
      const booking =
        pending.find((b) => metaId && b.id === metaId) ||
        pending.find((b) => b.stripe_checkout_session_id &&
          b.stripe_checkout_session_id === session.id);
      if (!booking) { reasons.push(metaId ? "booking_not_pending_or_not_yours" : "no_booking_match"); continue; }
      if (!isAdmin && booking.candidate_id && booking.candidate_id !== user?.id) {
        reasons.push("candidate_mismatch"); continue;
      }
      const updated = await confirmPaidBooking({
        bookingId: booking.id, sessionId: session.id,
        paymentIntent: session.payment_intent,
        amountTotal: session.amount_total, currency: session.currency,
      });
      if (updated)
        return res.status(200).json({ confirmed: true, booking_id: booking.id });
      // Patch matched nothing or was rejected: re-read to say why.
      const [now] = await db(
        `bookings?id=eq.${booking.id}&select=id,status,candidate_id`);
      if (now?.status === "scheduled")
        return res.status(200).json({ confirmed: true, already: true, booking_id: booking.id });
      reasons.push(`patch_no_match_status_${now?.status || "missing"}`);
    }
    console.warn("confirm-booking no confirmation", { user: user?.id || "guest", isAdmin, reasons });
    return res.status(200).json({ confirmed: false, reason: "no_paid_session",
      details: [...new Set(reasons)], pending: pending.length });
  } catch (e) {
    console.error("confirm-booking failed", e);
    return res.status(500).json({ error: "confirm_failed", detail: String(e.message || e).slice(0, 300) });
  }
}
