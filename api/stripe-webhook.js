// POST /api/stripe-webhook
// Stripe webhook receiver. Verifies signature with STRIPE_WEBHOOK_SECRET
// (HMAC-SHA256 over "<timestamp>.<raw body>"), then applies idempotent
// state transitions. Configure endpoint in Stripe dashboard for:
// checkout.session.completed, checkout.session.async_payment_succeeded,
// checkout.session.async_payment_failed, checkout.session.expired,
// account.updated, charge.dispute.created, charge.dispute.closed,
// charge.refunded. Accounts v2 updates arrive as thin events
// (v2.core.account.updated etc.) from a separate event destination with
// its own signing secret — set STRIPE_WEBHOOK_SECRET_V2 for that one;
// either secret verifies here.
import crypto from "node:crypto";
import { configured, env, db } from "./_lib.js";
import { confirmPaidBooking } from "./_confirm.js";
import { fetchConnectStatus } from "./_connect.js";
import { sendEmail, disputeAlertEmail, adminEmail } from "./_email.js";
import { splitBooking } from "./_fees.js";

// Vercel: need the raw body for signature verification.
export const config = { api: { bodyParser: false } };

async function rawBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function verifySignature(payload, header, secret) {
  // Header: t=<ts>,v1=<sig>[,v1=<sig>...][,v0=...]. Stripe may send
  // multiple v1 values (e.g. during secret rotation) — accept any match.
  let t = null;
  const sigs = [];
  for (const part of (header || "").split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === "t") t = v;
    else if (k === "v1") sigs.push(v);
  }
  const ts = Number(t);
  if (!t || !sigs.length || !Number.isFinite(ts)) return false;
  if (Math.abs(Date.now() / 1000 - ts) > 300) return false;
  const expected = Buffer.from(
    crypto.createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex"));
  return sigs.some((s) => {
    const b = Buffer.from(s);
    return b.length === expected.length && crypto.timingSafeEqual(expected, b);
  });
}

export default async function handler(req, res) {
  if (!configured() || !(env("STRIPE_WEBHOOK_SECRET") || env("STRIPE_WEBHOOK_SECRET_V2")))
    return res.status(501).json({ error: "not_configured" });
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  const payload = await rawBody(req);
  const secrets = [env("STRIPE_WEBHOOK_SECRET"), env("STRIPE_WEBHOOK_SECRET_V2")]
    .filter(Boolean);
  if (!secrets.some((s) =>
    verifySignature(payload, req.headers["stripe-signature"], s)))
    return res.status(400).json({ error: "bad_signature" });

  let event;
  try { event = JSON.parse(payload); }
  catch { return res.status(400).json({ error: "bad_payload" }); }
  const obj = event.data?.object || {};
  const liveKey = String(env("STRIPE_SECRET_KEY") || "").startsWith("sk_live_");
  const testKey = String(env("STRIPE_SECRET_KEY") || "").startsWith("sk_test_");
  if ((liveKey && event.livemode === false) ||
      (testKey && event.livemode === true))
    return res.status(200).json({ received: true, ignored: "livemode_mismatch" });

  try {
    if (event.id) {
      try {
        const inserted = await db("payment_events", { method: "POST",
          body: { id: event.id, event_type: event.type },
          prefer: "resolution=ignore-duplicates,return=representation" });
        if (!inserted?.length)
          return res.status(200).json({ received: true, duplicate: true });
      } catch (e) {
        // Pre-migration table shape/absent: proceed, but dedupe is a
        // pre-advertising run item (2026-12-20-payment-events-dedupe.sql).
        console.error("webhook dedupe unavailable", e.message);
      }
    }
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        if (obj.payment_status === "paid") {
          // Match by metadata booking_id, falling back to the stored
          // stripe_checkout_session_id. Idempotent transition; a DB
          // error throws so Stripe retries instead of acking a lost
          // confirmation (the confirm-booking fallback also covers it).
          const booking = await confirmPaidBooking({
            bookingId: obj.metadata?.booking_id,
            sessionId: obj.id,
            paymentIntent: obj.payment_intent,
            amountTotal: obj.amount_total, currency: obj.currency,
          });
          console.log("checkout.session.completed", obj.id,
            booking ? `booking ${booking.id} scheduled` : "no pending booking matched");
          if (!booking)
            await sendEmail({ to: adminEmail(), ...disputeAlertEmail({
              booking: { id: obj.metadata?.booking_id || obj.id,
                service_title: "Paid checkout with no matching booking",
                total_cents: obj.amount_total || 0 },
              reason: `Paid Stripe checkout ${obj.id} did not match a pending booking (amount/currency mismatch or missing booking). Check Stripe and bookings manually.`,
              source: "Stripe" }) });
        }
        break;
      }
      case "checkout.session.expired": {
        const bookingId = obj.metadata?.booking_id;
        let rows = [];
        if (bookingId)
          rows = await db(`bookings?id=eq.${encodeURIComponent(bookingId)}&status=in.(pending_payment,pending)`, {
            method: "PATCH", prefer: "return=representation",
            body: { status: "cancelled" } });
        if (!rows?.length)
          await db(`bookings?stripe_checkout_session_id=eq.${encodeURIComponent(obj.id)}&status=in.(pending_payment,pending)`, {
            method: "PATCH", body: { status: "cancelled" } });
        break;
      }
      case "checkout.session.async_payment_failed": {
        const bookingId = obj.metadata?.booking_id;
        const filter = bookingId
          ? `id=eq.${encodeURIComponent(bookingId)}`
          : `stripe_checkout_session_id=eq.${encodeURIComponent(obj.id)}`;
        await db(`bookings?${filter}&status=in.(pending_payment,pending)`, {
          method: "PATCH", body: { status: "cancelled" } });
        break;
      }
      case "account.updated": {
        // Legacy v1 snapshot event (kept for any pre-v2 accounts).
        const complete = Boolean(obj.payouts_enabled && obj.details_submitted);
        await db(`provider_payout_accounts?stripe_account_id=eq.${encodeURIComponent(obj.id)}`, {
          method: "PATCH",
          body: { stripe_onboarding_complete: complete, updated_at: new Date().toISOString() },
        });
        break;
      }
      default: {
        // Accounts v2 thin events (v2.core.account.updated,
        // v2.core.account[requirements].updated, capability status
        // updates) carry only a related_object reference — fetch the
        // account and persist capability-derived completion.
        if (event.type?.startsWith("v2.core.account")) {
          const accountId = event.related_object?.id || obj.id;
          if (accountId) {
            const status = await fetchConnectStatus(accountId);
            if (!status) throw new Error("v2 account status fetch failed");
            if (status)
              await db(`provider_payout_accounts?stripe_account_id=eq.${encodeURIComponent(accountId)}`, {
                method: "PATCH",
                body: { stripe_onboarding_complete: status.complete,
                        updated_at: new Date().toISOString() },
              });
          }
        }
        break;
      }
      case "charge.dispute.created": {
        console.warn("chargeback opened", obj.id, obj.payment_intent);
        if (obj.payment_intent) {
          const bookings = await db(
            `bookings?stripe_payment_intent_id=eq.${encodeURIComponent(obj.payment_intent)}&select=*`) || [];
          for (const booking of bookings) {
            if (["scheduled", "completed"].includes(booking.status))
              await db(`bookings?id=eq.${booking.id}&status=eq.${booking.status}`, {
                method: "PATCH",
                body: { status: "disputed", dispute_reason: "stripe_chargeback" } });
            await sendEmail({ to: adminEmail(), ...disputeAlertEmail({
              booking,
              reason: `Stripe chargeback opened (${obj.reason || "no reason given"}). Respond with evidence in Stripe before the deadline${obj.evidence_details?.due_by ? ` (${new Date(obj.evidence_details.due_by * 1000).toISOString()})` : ""}. Do not release or refund this booking in Admin while the chargeback is open.`,
              source: "Stripe" }) });
          }
          if (!bookings.length)
            await sendEmail({ to: adminEmail(), ...disputeAlertEmail({
              booking: { id: obj.id, service_title: "Stripe chargeback with no matching booking",
                total_cents: obj.amount || 0 },
              reason: "Stripe chargeback did not match a booking by payment intent. Check Stripe manually.",
              source: "Stripe" }) });
        }
        break;
      }
      case "charge.dispute.closed": {
        console.warn("chargeback closed", obj.id, obj.status, obj.payment_intent);
        if (obj.payment_intent) {
          const bookings = await db(
            `bookings?stripe_payment_intent_id=eq.${encodeURIComponent(obj.payment_intent)}&select=*`) || [];
          for (const booking of bookings) {
            if (obj.status === "won") {
              const next = booking.completion_date && booking.completion_result
                ? "completed" : "scheduled";
              await db(`bookings?id=eq.${booking.id}`, { method: "PATCH",
                body: { status: next, dispute_reason: null,
                  dispute_resolution: "stripe_dispute_won",
                  dispute_resolved_at: new Date().toISOString() } });
            } else if (["lost", "warning_closed"].includes(obj.status)) {
              await db(`bookings?id=eq.${booking.id}`, { method: "PATCH",
                body: { status: "cancelled", dispute_reason: null,
                  dispute_resolution: "stripe_dispute_lost",
                  dispute_resolved_at: new Date().toISOString() } });
              await db(`payouts?booking_id=eq.${booking.id}`, {
                method: "PATCH", body: { status: "refunded" } }).catch(() => {});
            }
            await sendEmail({ to: adminEmail(), ...disputeAlertEmail({
              booking,
              reason: `Stripe chargeback closed with status ${obj.status || "unknown"}. Booking state was updated; check payout/reversal state in Stripe before any manual release.`,
              source: "Stripe" }) });
          }
        }
        break;
      }
      case "charge.refunded": {
        console.warn("charge refunded", obj.id, obj.payment_intent);
        if (obj.payment_intent) {
          const refunded = Math.max(0, Number(obj.amount_refunded || 0));
          const amount = Math.max(0, Number(obj.amount || 0));
          const fullRefund = amount > 0 && refunded >= amount;
          const bookings = await db(
            `bookings?stripe_payment_intent_id=eq.${encodeURIComponent(obj.payment_intent)}&select=*`) || [];
          for (const booking of bookings) {
            const cumulative = Math.max(refunded,
              Number(booking.dispute_refund_cents || 0));
            const split = splitBooking({ ...booking,
              dispute_refund_cents: cumulative });
            let next = booking.status;
            let reason = booking.dispute_reason || null;
            if (fullRefund) {
              if (booking.status === "completed") {
                next = "disputed";
                reason = "stripe_refund_after_completion";
              } else if (["pending_payment", "pending", "scheduled", "disputed"]
                  .includes(booking.status)) {
                next = "cancelled"; reason = null;
              }
            }
            await db(`bookings?id=eq.${booking.id}`, { method: "PATCH",
              body: { status: next, dispute_reason: reason,
                dispute_refund_cents: cumulative } }).catch(async () => {
                await db(`bookings?id=eq.${booking.id}`, { method: "PATCH",
                  body: { status: next, dispute_reason: reason } });
              });
            const [payout] = await db(
              `payouts?booking_id=eq.${booking.id}&select=id,status,provider_transfer_id,stripe_transfer_id,admin_transfer_id`)
              .catch(() => []);
            if (payout?.id) {
              const transferred = Boolean(payout.provider_transfer_id ||
                payout.stripe_transfer_id || payout.admin_transfer_id);
              const body = fullRefund
                ? { status: "refunded", gross_cents: 0, provider_cents: 0,
                    admin_cents: 0, platform_cents: 0 }
                : transferred
                  ? { status: payout.status || "paid" }
                  : { status: "partially_refunded",
                      gross_cents: split.grossCents,
                      provider_cents: split.providerCents,
                      admin_cents: split.provinceCents,
                      platform_cents: split.platformCents };
              await db(`payouts?id=eq.${payout.id}`,
                { method: "PATCH", body }).catch(() => {});
            }
            await sendEmail({ to: adminEmail(), ...disputeAlertEmail({
              booking: { ...booking, status: next },
              reason: fullRefund
                ? "Full Stripe refund recorded. Payout state was updated; if transfers already went out, check for a manual reversal in Stripe."
                : `Partial Stripe refund recorded (${cumulative} cents cumulative). Payout split was reduced to the remaining amount unless transfers already went out.`,
              source: "Stripe" }) });
          }
          if (!bookings.length)
            await sendEmail({ to: adminEmail(), ...disputeAlertEmail({
              booking: { id: obj.id, service_title: "Stripe refund with no matching booking",
                total_cents: amount },
              reason: "Stripe refund did not match a booking by payment intent. Check Stripe manually.",
              source: "Stripe" }) });
        }
        break;
      }
    }
  } catch (e) {
    // Signature verified but handling failed: return 500 so Stripe
    // retries with backoff. Transitions are idempotent, and the
    // confirm-booking return fallback covers the candidate meanwhile.
    console.error("webhook handler error (will retry)", event.type, e);
    return res.status(500).json({ error: "handler_failed" });
  }
  return res.status(200).json({ received: true });
}
