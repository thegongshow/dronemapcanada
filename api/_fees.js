// Platform booking fee (retained by Drone Map Canada, not split 70/30).
// Grossed up so, after Stripe Canada's approx. 2.9% + 30c card fee on the
// full charged amount, the platform still nets the service+tax split base:
//   charged = ceil((base + 30) / (1 - 0.029)); fee = charged - base.
// Provider 70% / province 30% therefore apply to service+tax unchanged.
export function platformFeeCents(baseCents) {
  const base = Math.max(0, Math.round(Number(baseCents) || 0));
  if (!base) return 0;
  return Math.ceil((base + 30) / 0.971) - base;
}
// Amount split 70/30 for a booking row. total_cents is the amount charged
// (service + tax + platform fee); legacy rows have no fee, so this also
// returns their old total. Works before the platform_fee_cents migration
// because the fee is derivable as total - subtotal - tax.
export function splitBaseCents(booking) {
  if (!booking) return 0;
  const subtotal = booking.subtotal_cents;
  if (subtotal != null && Number.isFinite(Number(subtotal)))
    return Math.max(0, Math.round(Number(subtotal)) +
      Math.max(0, Math.round(Number(booking.tax_cents) || 0)));
  const fee = Math.max(0, Math.round(Number(booking.platform_fee_cents) || 0));
  return Math.max(0, Math.round(Number(booking.total_cents) || 0) - fee);
}
export function platformFeeOf(booking) {
  if (!booking) return 0;
  if (booking.platform_fee_cents != null)
    return Math.max(0, Math.round(Number(booking.platform_fee_cents) || 0));
  return Math.max(0, Math.round(Number(booking.total_cents) || 0) - splitBaseCents(booking));
}
