// POST /api/stripe-webhook
// Stripe webhook receiver. Verifies signature with STRIPE_WEBHOOK_SECRET
// (HMAC-SHA256 over "<timestamp>.<raw body>"), then applies idempotent
// state transitions. Configure endpoint in Stripe dashboard for:
// checkout.session.completed, checkout.session.expired, account.updated,
// charge.dispute.created. Accounts v2 updates arrive as thin events
// (v2.core.account.updated etc.) from a separate event destination with
// its own signing secret — set STRIPE_WEBHOOK_SECRET_V2 for that one;
// either secret verifies here.
import crypto from "node:crypto";
import { configured, env, db } from "./_lib.js";
import { confirmPaidBooking } from "./_confirm.js";
import { fetchConnectStatus } from "./_connect.js";
import { sendEmail, disputeAlertEmail, adminEmail } from "./_email.js";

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
  if (!t || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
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

  try {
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
        }
        break;
      }
      case "checkout.session.expired": {
        const bookingId = obj.metadata?.booking_id;
        const filter = bookingId
          ? `id=eq.${encodeURIComponent(bookingId)}`
          : `stripe_checkout_session_id=eq.${encodeURIComponent(obj.id)}`;
        await db(`bookings?${filter}&status=in.(pending_payment,pending)`, {
          method: "PATCH",
          body: { status: "cancelled" },
        });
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
        // Flag + alert platform admin; respond in Stripe dashboard.
        console.warn("chargeback opened", obj.id, obj.payment_intent);
        if (obj.payment_intent) {
          const rows = await db(`bookings?stripe_payment_intent_id=eq.${encodeURIComponent(obj.payment_intent)}&status=in.(scheduled,completed,disputed)`, {
            method: "PATCH", prefer: "return=representation",
            body: { status: "disputed", dispute_reason: "stripe_chargeback" },
          });
          for (const booking of rows || [])
            await sendEmail({ to: adminEmail(), ...disputeAlertEmail({
              booking, reason: `Stripe chargeback opened (${obj.reason || "no reason given"}). Respond with evidence in Stripe before the deadline.`,
              source: "Stripe" }) });
        }
        break;
      }
      case "charge.refunded": {
        // Full refund before completion cancels the booking; after
        // completion it is flagged disputed for admin review (payout
        // may already have released — reversal is manual in Stripe).
        console.warn("charge refunded", obj.id, obj.payment_intent);
        const fullRefund = Number(obj.amount_refunded||0) >= Number(obj.amount||0) && Number(obj.amount||0)>0;
        if (obj.payment_intent && !fullRefund) {
          const rows = await db(`bookings?stripe_payment_intent_id=eq.${encodeURIComponent(obj.payment_intent)}&select=*`);
          for (const booking of rows || [])
            await sendEmail({ to: adminEmail(), ...disputeAlertEmail({
              booking, reason: "Partial Stripe refund issued — booking left unchanged; review manually.", source: "Stripe" }) });
        } else if (obj.payment_intent) {
          await db(`bookings?stripe_payment_intent_id=eq.${encodeURIComponent(obj.payment_intent)}&status=in.(pending_payment,pending,scheduled)`, {
            method: "PATCH", body: { status: "cancelled" } });
          const rows = await db(`bookings?stripe_payment_intent_id=eq.${encodeURIComponent(obj.payment_intent)}&status=eq.completed`, {
            method: "PATCH", prefer: "return=representation",
            body: { status: "disputed", dispute_reason: "stripe_refund_after_completion" } });
          for (const booking of rows || [])
            await sendEmail({ to: adminEmail(), ...disputeAlertEmail({
              booking, reason: "Stripe refund after completion — payout may already have released; check for a manual reversal.",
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
