// Booking split (service + tax = customer total; no customer platform fee).
// New bookings split 70% provider / 25% province / 5% platform. The
// platform's 5% is retained in the platform Stripe balance, covers
// Stripe's approx. 2.9% + 30c processing fee, and any remainder accrues
// to the platform. Legacy bookings that already charged a customer
// platform booking fee keep their original terms: 70% provider / 30%
// province of service+tax, with the separately charged fee retained.
const cents = (v) => Math.max(0, Math.round(Number(v) || 0));

// Service+tax amount that is split. For new bookings this is also the
// full amount charged. Legacy total_cents included the customer fee.
export function splitBaseCents(booking) {
  if (!booking) return 0;
  const subtotal = booking.subtotal_cents;
  if (subtotal != null && Number.isFinite(Number(subtotal)))
    return cents(subtotal) + cents(booking.tax_cents);
  // No subtotal recorded: total minus any stored legacy fee. Never call
  // platformFeeOf() here — it falls back to splitBaseCents(), and rows
  // with both fields null would recurse until stack overflow.
  return Math.max(0, cents(booking.total_cents) - cents(booking.platform_fee_cents));
}

// Customer platform booking fee charged on a legacy booking. New
// bookings always store 0 here; the platform's 5% share is derived by
// splitBooking() and is never added on top of the customer total.
export function platformFeeOf(booking) {
  if (!booking) return 0;
  if (booking.platform_fee_cents != null)
    return cents(booking.platform_fee_cents);
  // Derive only when subtotal+tax is known; otherwise assume no legacy
  // fee (splitBaseCents then treats the whole total as the split base).
  if (booking.subtotal_cents == null) return 0;
  return Math.max(0, cents(booking.total_cents) - splitBaseCents(booking));
}

export function splitBooking(booking) {
  const refundCents = Math.min(splitBaseCents(booking),
    cents(booking?.dispute_refund_cents));
  const grossCents = Math.max(0, splitBaseCents(booking) - refundCents);
  const legacyCustomerFeeCents = platformFeeOf(booking);
  if (legacyCustomerFeeCents > 0) {
    const provinceCents = Math.round(grossCents * 0.3);
    return {
      grossCents, refundCents,
      providerCents: grossCents - provinceCents,
      provinceCents,
      platformCents: legacyCustomerFeeCents,
      legacyCustomerFeeCents,
      providerPct: 70,
      provincePct: 30,
      platformPct: null,
    };
  }
  const providerCents = Math.round(grossCents * 0.7);
  const provinceCents = Math.round(grossCents * 0.25);
  return {
    grossCents, refundCents,
    providerCents,
    provinceCents,
    // Remainder method: shares always sum exactly to the amount paid.
    platformCents: grossCents - providerCents - provinceCents,
    legacyCustomerFeeCents: 0,
    providerPct: 70,
    provincePct: 25,
    platformPct: 5,
  };
}

// Estimated Stripe Canada card fee (2.9% + 30c) for reporting/tests.
// Actual fees vary by payment method and are deducted by Stripe from
// the platform balance; they are never charged to the customer on top.
export function estimatedStripeFeeCents(totalCents) {
  const total = cents(totalCents);
  return total ? Math.round(total * 0.029) + 30 : 0;
}
