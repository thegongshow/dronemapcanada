// POST /api/stripe-webhook
// Stripe webhook receiver. Verifies signatures (HMAC-SHA256 over
// "<timestamp>.<raw body>") against every configured destination
// secret, then applies idempotent state transitions:
//   STRIPE_WEBHOOK_SECRET         platform-account destination
//   STRIPE_WEBHOOK_SECRET_CONNECT Connect destination (events for
//                                 connected accounts, e.g.
//                                 account.updated, payout.failed)
//   STRIPE_WEBHOOK_SECRET_V2      Accounts v2 thin-event destination
// Configure the platform endpoint for checkout.session.completed,
// checkout.session.async_payment_succeeded,
// checkout.session.async_payment_failed, checkout.session.expired,
// charge.dispute.created, charge.dispute.updated,
// charge.dispute.closed, charge.refunded, refund.updated and
// radar.early_fraud_warning.created; the Connect endpoint for
// account.updated and payout.failed. Accounts v2 updates arrive as
// thin events (v2.core.account.updated etc.) from their own
// destination. Any configured secret verifies here, so all three
// destinations can share this URL.
import crypto from "node:crypto";
import { configured, env, db, stripe } from "./_lib.js";
import { confirmPaidBookingDetailed } from "./_confirm.js";
import { fetchConnectStatus } from "./_connect.js";
import { sendEmail, disputeAlertEmail, adminEmail } from "./_email.js";
import { splitBooking } from "./_fees.js";
import { reversePayoutShares } from "./_reversals.js";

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

// Signing secrets for every Stripe event destination pointed at this
// endpoint. Platform, Connect and Accounts-v2 destinations each have
// their own secret; an event verifies if any configured secret
// matches. Deduped so a secret pasted into two variables is only
// tried once. Values are never logged or returned.
function webhookSecrets() {
  return [...new Set([
    env("STRIPE_WEBHOOK_SECRET"),
    env("STRIPE_WEBHOOK_SECRET_CONNECT"),
    env("STRIPE_WEBHOOK_SECRET_V2"),
  ].filter(Boolean))];
}


// Dedupe claim: insert a processing row before handling, mark it
// processed only after success, and delete/mark-failed on error so
// Stripe's retry is processed instead of acked as a duplicate.
// Status columns come from 2026-12-21-stripe-hardening.sql; before
// that migration the plain id row + delete-on-error still fixes retry.
async function claimEvent(event) {
  if (!event.id) return { claimed: true, dedupe: false };
  const now = new Date().toISOString();
  try {
    const inserted = await db("payment_events", { method: "POST",
      body: { id: event.id, event_type: event.type,
        status: "processing", attempts: 1, claimed_at: now },
      prefer: "resolution=ignore-duplicates,return=representation" });
    if (inserted?.length) return { claimed: true, dedupe: true, statusColumns: true };
  } catch (e) {
    if (!/status|attempts|claimed_at|column/i.test(e.message || "")) {
      console.error("webhook dedupe unavailable", e.message);
      return { claimed: true, dedupe: false };
    }
    try {
      const inserted = await db("payment_events", { method: "POST",
        body: { id: event.id, event_type: event.type },
        prefer: "resolution=ignore-duplicates,return=representation" });
      if (inserted?.length) return { claimed: true, dedupe: true, statusColumns: false };
    } catch (e2) {
      console.error("webhook dedupe unavailable", e2.message);
      return { claimed: true, dedupe: false };
    }
  }
  // Existing row: processed = true duplicate; failed/stale-processing
  // = reclaim for this retry; fresh processing = ask Stripe to retry.
  let row = null;
  try {
    [row] = await db(
      `payment_events?id=eq.${encodeURIComponent(event.id)}&select=*`);
  } catch {}
  if (!row || row.status === "processed" || !row.status)
    return { claimed: false, duplicate: true };
  const claimedAt = Date.parse(row.claimed_at || row.created_at || 0);
  const stale = !claimedAt || Date.now() - claimedAt > 10 * 60 * 1000;
  if (row.status === "failed" || stale) {
    const claimed = await db(
      `payment_events?id=eq.${encodeURIComponent(event.id)}&status=eq.${row.status}`,
      { method: "PATCH", prefer: "return=representation",
        body: { status: "processing",
          attempts: Number(row.attempts || 0) + 1,
          claimed_at: now, last_error: null } }).catch(() => []);
    if (claimed?.length)
      return { claimed: true, dedupe: true, statusColumns: true };
  }
  return { claimed: false, retry: true };
}

async function finishEvent(event, claim, error) {
  if (!event.id || !claim?.dedupe) return;
  const now = new Date().toISOString();
  try {
    if (claim.statusColumns) {
      await db(`payment_events?id=eq.${encodeURIComponent(event.id)}`,
        { method: "PATCH",
          body: error
            ? { status: "failed",
                last_error: String(error.message || error).slice(0, 500),
                updated_at: now }
            : { status: "processed", processed_at: now,
                last_error: null, updated_at: now } });
    } else if (error) {
      await db(`payment_events?id=eq.${encodeURIComponent(event.id)}`,
        { method: "DELETE" });
    }
  } catch (e) {
    console.error("webhook dedupe finish failed", e.message);
    if (error) {
      // Last resort: removing the row lets Stripe's retry process.
      await db(`payment_events?id=eq.${encodeURIComponent(event.id)}`,
        { method: "DELETE" }).catch(() => {});
    }
  }
}

async function payoutFor(bookingId) {
  const [payout] = await db(
    `payouts?booking_id=eq.${bookingId}&select=*`).catch(() => []);
  return payout || null;
}

async function zeroPayout(payout) {
  if (!payout?.id) return;
  const bodies = [
    { status: "refunded", gross_cents: 0, provider_cents: 0,
      admin_cents: 0, platform_cents: 0 },
    { status: "refunded" }, { status: "failed" }];
  let last;
  for (const body of bodies) {
    try {
      const rows = await db(`payouts?id=eq.${payout.id}`,
        { method: "PATCH", prefer: "return=representation", body });
      if (rows?.length) return;
    } catch (e) { last = e; }
  }
  throw last || new Error("payout_zero_failed");
}

export default async function handler(req, res) {
  const secrets = webhookSecrets();
  if (!configured() || !secrets.length)
    return res.status(501).json({ error: "not_configured" });
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  const payload = await rawBody(req);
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

  const claim = await claimEvent(event);
  if (!claim.claimed) {
    if (claim.retry)
      return res.status(500).json({ error: "event_processing_retry" });
    return res.status(200).json({ received: true, duplicate: true });
  }
  try {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        if (obj.payment_status === "paid") {
          const detailed = await confirmPaidBookingDetailed({
            bookingId: obj.metadata?.booking_id,
            sessionId: obj.id,
            paymentIntent: obj.payment_intent,
            amountTotal: obj.amount_total, currency: obj.currency,
          });
          const booking = detailed.booking;
          console.log("checkout.session.completed", obj.id,
            booking ? `booking ${booking.id} scheduled` : detailed.state);
          if (!booking && detailed.state !== "already_confirmed") {
            // Paid but unmatched (cancelled race / amount mismatch /
            // missing booking): refund automatically instead of
            // holding money with only an admin alert. Already-
            // confirmed duplicates above never reach this branch.
            let refundNote = "No payment intent was present to refund.";
            if (obj.payment_intent) {
              const refund = await stripe("refunds", {
                payment_intent: obj.payment_intent,
                reason: "requested_by_customer",
                metadata: { booking_id: String(obj.metadata?.booking_id || "").slice(0, 500),
                  reason: "paid_unmatched_checkout",
                  state: detailed.state } },
                { idempotencyKey: `paid_unmatched_${event.id}` });
              refundNote = `Automatic full refund ${refund.id} issued (${refund.status || "pending"}).`;
            }
            await sendEmail({ to: adminEmail(),
              idempotencyKey: `webhook_alert_${event.id}`,
              ...disputeAlertEmail({
              booking: { id: obj.metadata?.booking_id || obj.id,
                service_title: "Paid checkout with no matching booking",
                total_cents: obj.amount_total || 0 },
              reason: `Paid Stripe checkout ${obj.id} did not match a pending booking (${detailed.state}). ${refundNote}`,
              source: "Stripe" }) });
          }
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
        // Connect-destination event: event.account names the
        // connected account (data.object is that account's v1
        // snapshot). Our accounts are Accounts-v2 recipients, so
        // the stripe_transfers capability fetched from Stripe is
        // authoritative; the snapshot fields are only a fallback
        // for legacy v1 accounts the v2 API rejects. Patching by
        // stripe_account_id updates every user row sharing this
        // account (provider + province-desk shares) at once.
        const accountId = event.account || obj.id;
        if (!accountId) break;
        const status = await fetchConnectStatus(accountId);
        const complete = status
          ? status.complete
          : Boolean(obj.payouts_enabled && obj.details_submitted &&
              !obj.requirements?.disabled_reason &&
              obj.capabilities?.transfers !== "inactive");
        await db(`provider_payout_accounts?stripe_account_id=eq.${encodeURIComponent(accountId)}`, {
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
      case "charge.dispute.created":
      case "charge.dispute.updated": {
        console.warn("chargeback opened/updated", obj.id, obj.status, obj.payment_intent);
        if (obj.payment_intent) {
          const bookings = await db(
            `bookings?stripe_payment_intent_id=eq.${encodeURIComponent(obj.payment_intent)}&select=*`) || [];
          const inquiry = String(obj.status || "").startsWith("warning_");
          for (const booking of bookings) {
            // Inquiries (warning_*) are not chargebacks yet: alert
            // only, never dispute/cancel the booking for them.
            if (!inquiry && ["scheduled", "completed"].includes(booking.status))
              await db(`bookings?id=eq.${booking.id}&status=eq.${booking.status}`, {
                method: "PATCH",
                body: { status: "disputed", dispute_reason: "stripe_chargeback",
                  dispute_resolution: null, dispute_resolved_at: null } });
            await sendEmail({ to: adminEmail(),
              idempotencyKey: `webhook_alert_${event.id}_${booking.id}`,
              ...disputeAlertEmail({
              booking,
              reason: inquiry
                ? `Stripe dispute inquiry opened (${obj.reason || "no reason given"}). No chargeback has been taken; booking left unchanged. Respond in Stripe if evidence is requested.`
                : `Stripe chargeback opened (${obj.reason || "no reason given"}). Respond with evidence in Stripe before the deadline${obj.evidence_details?.due_by ? ` (${new Date(obj.evidence_details.due_by * 1000).toISOString()})` : ""}. Do not release or refund this booking in Admin while the chargeback is open. Transfers reverse automatically only if the chargeback is lost.`,
              source: "Stripe" }) });
          }
          if (!bookings.length)
            await sendEmail({ to: adminEmail(),
              idempotencyKey: `webhook_alert_${event.id}`,
              ...disputeAlertEmail({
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
            const payout = await payoutFor(booking.id);
            let note = "";
            if (obj.status === "won" || obj.status === "warning_closed") {
              const next = booking.completion_date && booking.completion_result
                ? "completed" : "scheduled";
              // Only restore a booking this dispute actually held;
              // a warning inquiry never moved it.
              if (booking.status === "disputed" || obj.status === "won")
                await db(`bookings?id=eq.${booking.id}`, { method: "PATCH",
                  body: { status: next, dispute_reason: null,
                    dispute_resolution: obj.status === "won"
                      ? "stripe_dispute_won" : "stripe_inquiry_closed",
                    dispute_resolved_at: new Date().toISOString() } });
              note = obj.status === "won"
                ? "Chargeback won; booking restored. No transfer reversal was made."
                : "Inquiry closed with no chargeback; booking and payout left intact.";
            } else if (obj.status === "lost" || obj.status === "charge_refunded") {
              // Stripe has taken/refunded the money: claw back any
              // provider/province transfers automatically, then zero
              // the payout. A reversal failure throws so Stripe
              // retries this event (dedupe claim is released).
              const reversals = await reversePayoutShares({
                booking, payout,
                providerTargetCents: payout?.provider_cents,
                provinceTargetCents: payout?.admin_cents,
                reason: obj.status === "lost"
                  ? "chargeback_lost" : "dispute_charge_refunded" });
              await db(`bookings?id=eq.${booking.id}`, { method: "PATCH",
                body: { status: "cancelled", dispute_reason: null,
                  dispute_resolution: obj.status === "lost"
                    ? "stripe_dispute_lost" : "stripe_dispute_charge_refunded",
                  dispute_resolved_at: new Date().toISOString(),
                  ...(obj.status === "charge_refunded"
                    ? { dispute_refund_cents: Number(booking.total_cents || obj.amount || 0) } : {}) } });
              await zeroPayout(payout);
              note = `Booking cancelled, payout zeroed, ${reversals.length} transfer reversal(s) completed.`;
            } else {
              note = `Unhandled dispute status ${obj.status || "unknown"}; booking left unchanged for manual review.`;
            }
            await sendEmail({ to: adminEmail(),
              idempotencyKey: `webhook_alert_${event.id}_${booking.id}`,
              ...disputeAlertEmail({
              booking,
              reason: `Stripe dispute closed with status ${obj.status || "unknown"}. ${note}`,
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
            const payout = await payoutFor(booking.id);
            const transferred = Boolean(payout?.provider_transfer_id ||
              payout?.stripe_transfer_id || payout?.admin_transfer_id);
            let reversals = [];
            if (transferred) {
              // Full: reverse whole shares. Partial: reverse each
              // share's portion of the cumulative refund (target-
              // based, so repeated partial events only claw the delta).
              const refundSplit = splitBooking({
                subtotal_cents: cumulative, tax_cents: 0,
                total_cents: cumulative,
                platform_fee_cents: booking.platform_fee_cents || 0 });
              reversals = await reversePayoutShares({
                booking, payout,
                providerTargetCents: fullRefund
                  ? payout.provider_cents : refundSplit.providerCents,
                provinceTargetCents: fullRefund
                  ? payout.admin_cents : refundSplit.provinceCents,
                reason: fullRefund ? "full_refund" : "partial_refund" });
            }
            let next = booking.status;
            let reason = booking.dispute_reason || null;
            if (fullRefund) { next = "cancelled"; reason = null; }
            await db(`bookings?id=eq.${booking.id}`, { method: "PATCH",
              body: { status: next, dispute_reason: reason,
                ...(fullRefund ? { dispute_resolution: "stripe_full_refund",
                  dispute_resolved_at: new Date().toISOString() } : {}),
                dispute_refund_cents: cumulative } }).catch(async () => {
                await db(`bookings?id=eq.${booking.id}`, { method: "PATCH",
                  body: { status: next, dispute_reason: reason } });
              });
            if (payout?.id) {
              if (fullRefund) await zeroPayout(payout);
              else {
                const body = transferred
                  ? { status: "partially_refunded",
                      gross_cents: split.grossCents,
                      provider_cents: split.providerCents,
                      admin_cents: split.provinceCents,
                      platform_cents: split.platformCents }
                  : { status: "partially_refunded",
                      gross_cents: split.grossCents,
                      provider_cents: split.providerCents,
                      admin_cents: split.provinceCents,
                      platform_cents: split.platformCents };
                await db(`payouts?id=eq.${payout.id}`,
                  { method: "PATCH", body });
              }
            }
            await sendEmail({ to: adminEmail(),
              idempotencyKey: `webhook_alert_${event.id}_${booking.id}`,
              ...disputeAlertEmail({
              booking: { ...booking, status: next },
              reason: fullRefund
                ? `Full Stripe refund recorded. Booking cancelled, payout zeroed, ${reversals.length} transfer reversal(s) completed.`
                : `Partial Stripe refund recorded (${cumulative} cents cumulative). Payout split reduced${transferred ? ` and ${reversals.length} proportional transfer reversal(s) completed` : ""}; reduced payout is cron-retryable.`,
              source: "Stripe" }) });
          }
          if (!bookings.length)
            await sendEmail({ to: adminEmail(),
              idempotencyKey: `webhook_alert_${event.id}`,
              ...disputeAlertEmail({
              booking: { id: obj.id, service_title: "Stripe refund with no matching booking",
                total_cents: amount },
              reason: "Stripe refund did not match a booking by payment intent. Check Stripe manually.",
              source: "Stripe" }) });
        }
        break;
      }
      case "refund.updated": {
        // Failed/canceled refunds must not leave a booking cancelled
        // as if money went back. Alert + dispute for admin retry.
        if (["failed", "canceled"].includes(obj.status)) {
          const bookingId = obj.metadata?.booking_id;
          let booking = null;
          if (bookingId) {
            [booking] = await db(
              `bookings?id=eq.${encodeURIComponent(bookingId)}&select=*`)
              .catch(() => []);
          }
          if (!booking && obj.payment_intent) {
            [booking] = await db(
              `bookings?stripe_payment_intent_id=eq.${encodeURIComponent(obj.payment_intent)}&select=*`)
              .catch(() => []);
          }
          if (booking && booking.status !== "disputed")
            await db(`bookings?id=eq.${booking.id}`, { method: "PATCH",
              body: { status: "disputed",
                dispute_reason: "stripe_refund_failed",
                dispute_resolution: null, dispute_resolved_at: null } });
          await sendEmail({ to: adminEmail(),
            idempotencyKey: `webhook_alert_${event.id}`,
            ...disputeAlertEmail({
            booking: booking || { id: obj.id,
              service_title: "Stripe refund failed",
              total_cents: obj.amount || 0 },
            reason: `Stripe refund ${obj.id} ${obj.status}${obj.failure_reason ? ` (${obj.failure_reason})` : ""}. Booking flagged disputed for admin retry; do not assume the candidate was repaid.`,
            source: "Stripe" }) });
        }
        break;
      }
      case "radar.early_fraud_warning.created": {
        await sendEmail({ to: adminEmail(),
          idempotencyKey: `webhook_alert_${event.id}`,
          ...disputeAlertEmail({
          booking: { id: obj.charge || obj.id,
            service_title: "Stripe early fraud warning",
            total_cents: 0 },
          reason: `Early fraud warning (${obj.fraud_type || "unknown"}) on charge ${obj.charge || "unknown"}. Review in Stripe promptly; consider refunding before a chargeback. Booking state was not changed automatically.`,
          source: "Stripe" }) });
        break;
      }
      case "payout.failed": {
        await sendEmail({ to: adminEmail(),
          idempotencyKey: `webhook_alert_${event.id}`,
          ...disputeAlertEmail({
          booking: { id: obj.id,
            service_title: "Connected-account payout failed",
            total_cents: obj.amount || 0 },
          reason: `Stripe payout ${obj.id} failed${obj.failure_message ? `: ${obj.failure_message}` : ""}. Check the connected account bank details in Stripe; the transfer itself is not automatically resent.`,
          source: "Stripe" }) });
        break;
      }
    }
  } catch (e) {
    await finishEvent(event, claim, e);
    console.error("webhook handler error (will retry)", event.type, e);
    return res.status(500).json({ error: "handler_failed" });
  }
  await finishEvent(event, claim, null);
  return res.status(200).json({ received: true });
}
