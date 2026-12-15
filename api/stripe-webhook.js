// POST /api/stripe-webhook
// Stripe webhook receiver. Verifies signature with STRIPE_WEBHOOK_SECRET
// (HMAC-SHA256 over "<timestamp>.<raw body>"), then applies idempotent
// state transitions. Configure endpoint in Stripe dashboard for:
// checkout.session.completed, checkout.session.expired, account.updated,
// charge.dispute.created.
import crypto from "node:crypto";
import { configured, env, db } from "./_lib.js";
import { sendEmail, bookingReceiptEmail, providerBookingEmail } from "./_email.js";

// Vercel: need the raw body for signature verification.
export const config = { api: { bodyParser: false } };

async function rawBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function verifySignature(payload, header, secret) {
  const parts = Object.fromEntries(
    (header || "").split(",").map((p) => p.split("=").map((s) => s.trim()))
  );
  if (!parts.t || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${parts.t}.${payload}`)
    .digest("hex");
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}

export default async function handler(req, res) {
  if (!configured() || !env("STRIPE_WEBHOOK_SECRET"))
    return res.status(501).json({ error: "not_configured" });
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  const payload = await rawBody(req);
  if (!verifySignature(payload, req.headers["stripe-signature"], env("STRIPE_WEBHOOK_SECRET")))
    return res.status(400).json({ error: "bad_signature" });

  const event = JSON.parse(payload);
  const obj = event.data?.object || {};

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const bookingId = obj.metadata?.booking_id;
        if (bookingId && obj.payment_status === "paid") {
          // Idempotent: only transition from pending_payment.
          const updated = await db(
            `bookings?id=eq.${bookingId}&status=eq.pending_payment`,
            {
              method: "PATCH",
              prefer: "return=representation",
              body: {
                status: "scheduled",
                paid_at: new Date().toISOString(),
                stripe_payment_intent_id: obj.payment_intent,
              },
            }
          );
          if (updated?.length) {
            const svc = updated[0].service_id;
            const [s] = await db(`services?id=eq.${svc}&select=bookings_count`);
            if (s) await db(`services?id=eq.${svc}`, {
              method: "PATCH",
              body: { bookings_count: (s.bookings_count || 0) + 1 },
            });
            // Receipt to candidate + notification to provider (no-op
            // until RESEND_API_KEY is set; never fails the webhook).
            const booking = updated[0];
            if (booking.candidate_email)
              await sendEmail({ to: booking.candidate_email,
                ...bookingReceiptEmail({ booking }) });
            if (booking.provider_user_id) {
              const [pp] = await db(
                `profiles?id=eq.${booking.provider_user_id}&select=email`);
              if (pp?.email)
                await sendEmail({ to: pp.email,
                  ...providerBookingEmail({ booking }) });
            }
          }
        }
        break;
      }
      case "checkout.session.expired": {
        const bookingId = obj.metadata?.booking_id;
        if (bookingId)
          await db(`bookings?id=eq.${bookingId}&status=eq.pending_payment`, {
            method: "PATCH",
            body: { status: "cancelled" },
          });
        break;
      }
      case "account.updated": {
        const complete = Boolean(obj.payouts_enabled && obj.details_submitted);
        await db(`provider_payout_accounts?stripe_account_id=eq.${obj.id}`, {
          method: "PATCH",
          body: { stripe_onboarding_complete: complete, updated_at: new Date().toISOString() },
        });
        break;
      }
      case "charge.dispute.created": {
        // Flag for platform admin; respond in Stripe dashboard.
        console.warn("chargeback opened", obj.id, obj.payment_intent);
        if (obj.payment_intent)
          await db(`bookings?stripe_payment_intent_id=eq.${obj.payment_intent}`, {
            method: "PATCH",
            body: { status: "disputed", dispute_reason: "stripe_chargeback" },
          });
        break;
      }
      default:
        break; // ignore unhandled events
    }
  } catch (e) {
    // Signature already verified. DB schema/seed gaps must not make Stripe
    // retry forever; log loudly and ack. Payment itself is in Stripe.
    console.error("webhook handler error (acked)", event.type, e);
  }
  return res.status(200).json({ received: true });
}
