// Automatic Stripe Transfer reversal helpers for chargebacks/refunds.
// Reversals are target-based and idempotent: existing reversals are
// summed first, so webhook retries / later partial refunds only reverse
// the remaining delta instead of clawing back the same cents twice.
import { stripe, stripeGet } from "./_lib.js";

const cents = (v) => Math.max(0, Math.round(Number(v) || 0));

export async function existingReversedCents(transferId) {
  if (!transferId) return 0;
  let total = 0, startingAfter = null;
  for (let page = 0; page < 10; page++) {
    const qs = new URLSearchParams({ limit: "100" });
    if (startingAfter) qs.set("starting_after", startingAfter);
    const list = await stripeGet(
      `transfers/${encodeURIComponent(transferId)}/reversals?${qs}`);
    const rows = Array.isArray(list?.data) ? list.data : [];
    total += rows.reduce((a, r) => a + cents(r.amount), 0);
    if (!list?.has_more || !rows.length) break;
    startingAfter = rows[rows.length - 1].id;
  }
  return total;
}

// Reverse a transfer until cumulative reversals reach targetCents
// (capped at the original transfer amount when known).
export async function reverseTransferToTarget({
  transferId, transferCents, targetCents, bookingId, share, reason,
}) {
  if (!transferId) return { share, skipped: "no_transfer" };
  const cap = cents(transferCents) || cents(targetCents);
  const target = Math.min(cap, cents(targetCents));
  if (!target) return { share, skipped: "zero_target" };
  const already = await existingReversedCents(transferId);
  const delta = Math.max(0, target - already);
  if (!delta)
    return { share, transfer_id: transferId, already_reversed_cents: already };
  const reversal = await stripe(
    `transfers/${encodeURIComponent(transferId)}/reversals`,
    { amount: delta,
      metadata: { booking_id: String(bookingId || "").slice(0, 500),
        share, reason: String(reason || "refund").slice(0, 500),
        target_reversed_cents: String(target) } },
    { idempotencyKey:
      `reverse_${transferId}_${share}_${target}`.slice(0, 255) });
  return { share, transfer_id: transferId, reversal_id: reversal.id,
    reversed_cents: delta, cumulative_reversed_cents: already + delta };
}

// Reverse provider/province shares for a booking payout. For a full
// refund/chargeback-loss pass the original share amounts as targets;
// for a partial refund pass each share's portion of the cumulative
// refund. Throws on Stripe failure so webhook/admin callers can retry
// instead of recording a false "refunded" state.
export async function reversePayoutShares({
  booking, payout, providerTargetCents, provinceTargetCents, reason,
}) {
  if (!payout) return [];
  const jobs = [
    ["provider", payout.provider_transfer_id || payout.stripe_transfer_id,
      payout.provider_cents, providerTargetCents],
    ["province", payout.admin_transfer_id,
      payout.admin_cents, provinceTargetCents],
  ].filter(([, id, , target]) => id && cents(target) > 0);
  const out = [];
  for (const [share, transferId, transferCents, targetCents] of jobs) {
    out.push(await reverseTransferToTarget({
      transferId, transferCents, targetCents,
      bookingId: booking?.id, share, reason }));
  }
  return out;
}
