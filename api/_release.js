// Shared payout release: fires the 70% provider / 25% province-admin
// Stripe Transfers for a completed booking, immediately — the provider
// submitting completion details triggers it (see complete-booking.js).
// Also used by /api/release-payout for admin/cron retries of payouts
// that could not release at completion time (e.g. bank not linked yet).
// Transfers remain the v1 API; destination is the recipient account id
// (Accounts v2 recipient + active stripe_transfers capability).
// Idempotent via Stripe idempotency keys + payout status checks.
import { db, stripe, stripeGet, bookingRequiresTc } from "./_lib.js";
import { sendEmail, payoutReleasedEmail } from "./_email.js";
import { refreshOnboardingStatus } from "./_connect.js";
import { splitBaseCents, splitBooking } from "./_fees.js";

// Link transfers to the original charge (separate charges & transfers):
// source_transaction lets Stripe pay out against that charge even before
// funds settle into the available balance — without it, release fails
// with balance_insufficient (always in test mode, often in live too).
async function sourceChargeId(booking) {
  if (booking.stripe_charge_id) return booking.stripe_charge_id;
  let piId = booking.stripe_payment_intent_id || null;
  try {
    if (!piId && booking.stripe_checkout_session_id) {
      const sess = await stripeGet(
        `checkout/sessions/${encodeURIComponent(booking.stripe_checkout_session_id)}`);
      piId = typeof sess.payment_intent === "string"
        ? sess.payment_intent : sess.payment_intent?.id;
    }
    if (!piId) return null;
    const pi = await stripeGet(`payment_intents/${encodeURIComponent(piId)}`);
    const ch = pi.latest_charge;
    return typeof ch === "string" ? ch : ch?.id || null;
  } catch (e) {
    console.warn("source charge lookup failed:", e.message);
    return null;
  }
}

function friendlyTransferError(e) {
  const m = e.message || String(e);
  if (/balance_insufficient|insufficient available funds/i.test(m))
    return "the payment is still settling in Stripe — please try releasing again shortly";
  return m;
}


// Stripe idempotency keys expire in 24h. If a transfer succeeded but
// persisting its ID failed, a later retry must find and reuse that
// transfer (matched by transfer_group + metadata) instead of paying
// the share twice.
async function findExistingTransfer({ booking, payout, share, destination, amount }) {
  try {
    const qs = new URLSearchParams({
      transfer_group: `booking_${booking.id}`, limit: "100" });
    const list = await stripeGet(`transfers?${qs}`);
    const rows = Array.isArray(list?.data) ? list.data : [];
    return rows.find((t) =>
      t.metadata?.payout_id === payout.id &&
      t.metadata?.share === share &&
      t.destination === destination &&
      Number(t.amount) === Number(amount)) || null;
  } catch (e) {
    console.warn("existing transfer lookup failed:", e.message);
    return null;
  }
}

export async function releaseOne(payout, releasedBy) {
  const [booking] = await db(`bookings?id=eq.${payout.booking_id}&select=*`);
  // Legacy row normalization: amount/amount_cents, provider_id,
  // stripe_transfer_id, status 'held' (= pending, releasable), and no
  // province/gross/provider/admin columns. Derive the split from booking.
  if (booking) {
    // New bookings: customer total (service+tax) splits 70/25/5 and
    // only provider+province transfer out; the platform 5% stays in
    // the platform balance for Stripe fees / platform investment.
    // Legacy customer-fee bookings keep 70/30 + retained fee.
    const split = splitBooking(booking);
    const gross = split.grossCents || payout.gross_cents ||
      payout.amount_cents ||
      (payout.amount != null ? Math.round(payout.amount * 100) : null);
    payout.gross_cents = gross;
    payout.platform_cents = split.platformCents;
    payout.province_pct = split.provincePct;
    if (!payout.status || payout.status === "held" || payout.status === "pending") {
      payout.admin_cents = split.provinceCents;
      payout.provider_cents = split.providerCents;
    } else {
      payout.admin_cents = payout.admin_cents ?? split.provinceCents;
      payout.provider_cents = payout.provider_cents ?? split.providerCents;
    }
    payout.province = payout.province || booking.province;
    payout.provider_user_id = payout.provider_user_id || booking.provider_user_id || null;
    if (!payout.provider_user_id && (payout.provider_id || booking.provider_id)) {
      try {
        const [pp] = await db(`provider_profiles?id=eq.${payout.provider_id || booking.provider_id}&select=user_id`);
        payout.provider_user_id = pp?.user_id || null;
      } catch {}
    }
    payout.provider_transfer_id = payout.provider_transfer_id || payout.stripe_transfer_id || null;
    if (!payout.admin_user_id && payout.province) {
      try {
        const [prov] = await db(`provinces?code=eq.${payout.province}&select=admin_user_id`);
        payout.admin_user_id = prov?.admin_user_id || null;
      } catch {}
    }
  }
  if (!booking || booking.status !== "completed")
    return { payout_id: payout.id, skipped: "booking_not_completed" };
  // Release safeguards: real paid booking, provider actually marked
  // it complete (completion details below), no self-dealing payout.
  if (!booking.total_cents || booking.total_cents <= 0 ||
      !(booking.stripe_payment_intent_id || booking.stripe_checkout_session_id ||
        booking.stripe_charge_id || booking.paid_at))
    return { payout_id: payout.id, skipped: "booking_not_paid" };
  if (booking.candidate_id && payout.provider_user_id &&
      booking.candidate_id === payout.provider_user_id)
    return { payout_id: payout.id, skipped: "self_booking_no_payout" };
  if (booking.completion_date && booking.scheduled_date &&
      booking.completion_date < booking.scheduled_date &&
      booking.completion_submitted_by === payout.provider_user_id)
    return { payout_id: payout.id, skipped: "completion_before_scheduled" };
  // No completion details (date/times/result, plus TC ref for flight
  // reviews only — ROC-A/training have none) -> no payout.
  if (!booking.completion_date || !booking.completion_start_time ||
      !booking.completion_end_time || !booking.completion_result ||
      ((await bookingRequiresTc(booking)) && !booking.tc_reference_number))
    return { payout_id: payout.id, skipped: "completion_details_missing" };
  // Immediate release: the provider submitting completion details is
  // what releases the payout — no candidate confirmation and no
  // dispute-window wait. (A disputed booking is not "completed", so it
  // is already excluded above.)
  // A payout marked paid with the province share still held (older
  // releases) must stay retryable for the admin share only.
  if (payout.status === "paid" && (payout.admin_transfer_id || !payout.admin_cents))
    return { payout_id: payout.id, released: true, already_paid: true };

  const transferGroup = `booking_${booking.id}`;
  const sourceTransaction = await sourceChargeId(booking);
  const result = { payout_id: payout.id };

  // Connect-account lookup must never throw the whole release into a
  // generic failure: a missing table/column/grant or no row simply
  // means "not onboarded yet" — funds stay in escrow, with the real
  // lookup error surfaced in `detail` for diagnosis.
  async function payoutAccount(userId) {
    try {
      const [acct] = await db(
        `provider_payout_accounts?user_id=eq.${userId}&select=*`
      );
      // Don't trust the cached flag alone: v2 onboarding completion is
      // the stripe_transfers capability status, and its webhook is a
      // separate thin-event destination that may lag or be unconfigured.
      return { acct: acct ? await refreshOnboardingStatus(acct) : null };
    } catch (e) {
      console.warn("payout account lookup failed:", e.message);
      return { acct: null, error: e.message };
    }
  }

  // 70% → provider
  if (!payout.provider_user_id)
    return { ...result, skipped: "provider_not_onboarded",
      detail: "provider account not linked yet (no provider_user_id on payout, booking, or provider profile)" };
  if (!payout.provider_cents || payout.provider_cents <= 0)
    return { ...result, skipped: "amount_missing",
      detail: `provider share could not be derived (gross_cents=${payout.gross_cents})` };
  const { acct: provAcct, error: provAcctErr } =
    await payoutAccount(payout.provider_user_id);
  if (!provAcct?.stripe_account_id || !provAcct.stripe_onboarding_complete)
    return { ...result, skipped: "provider_not_onboarded",
      detail: provAcctErr
        ? `Connect account lookup failed: ${provAcctErr}`
        : provAcct
          ? "provider started Stripe payout setup but has not finished linking their bank"
          : "provider has no Stripe payout account yet" };
  if (!payout.provider_transfer_id) {
    const existing = await findExistingTransfer({ booking, payout,
      share: "provider_70", destination: provAcct.stripe_account_id,
      amount: payout.provider_cents });
    if (existing) {
      payout.provider_transfer_id = existing.id;
      try { await db(`payouts?id=eq.${payout.id}`, { method: "PATCH",
        body: { provider_transfer_id: existing.id } }); } catch {}
    }
  }
  if (!payout.provider_transfer_id) {
    try {
      const t = await stripe(
        "transfers",
        {
          amount: payout.provider_cents,
          currency: "cad",
          destination: provAcct.stripe_account_id,
          transfer_group: transferGroup,
          ...(sourceTransaction ? { source_transaction: sourceTransaction } : {}),
          metadata: { payout_id: payout.id, booking_id: booking.id, share: "provider_70" },
        },
        { idempotencyKey: `payout_${payout.id}_provider_${provAcct.stripe_account_id.slice(-8)}` }
      );
      payout.provider_transfer_id = t.id;
      // Persist immediately: a crash after this point must not lose
      // the transfer ID (Stripe idempotency keys expire in 24h).
      try { await db(`payouts?id=eq.${payout.id}`, { method: "PATCH",
        body: { provider_transfer_id: t.id } }); } catch {}
    } catch (e) {
      console.error("provider transfer failed", payout.id, e);
      return { ...result, error: "stripe_transfer_failed", detail: friendlyTransferError(e) };
    }
  }

  // 25% → province admin (30% on legacy customer-fee bookings). If it cannot go out yet (no admin assigned,
  // bank not linked, transfer failed) the payout stays PENDING with
  // the provider transfer recorded, so admin/cron retry releases just
  // the province share later — it is never stranded as "paid".
  if (!payout.admin_transfer_id && payout.admin_cents > 0 && !payout.admin_user_id)
    result.admin_share = "held_treasury";
  if (!payout.admin_transfer_id && payout.admin_user_id) {
    const { acct: adminAcct } = await payoutAccount(payout.admin_user_id);
    if (adminAcct?.stripe_account_id && adminAcct.stripe_onboarding_complete) {
      const share = payout.province_pct === 30 ? "province_30" : "province_25";
      const existing = await findExistingTransfer({ booking, payout,
        share, destination: adminAcct.stripe_account_id,
        amount: payout.admin_cents });
      if (existing) {
        payout.admin_transfer_id = existing.id;
        try { await db(`payouts?id=eq.${payout.id}`, { method: "PATCH",
          body: { admin_transfer_id: existing.id } }); } catch {}
      }
      if (!payout.admin_transfer_id) try {
        const t = await stripe(
          "transfers",
          {
            amount: payout.admin_cents,
            currency: "cad",
            destination: adminAcct.stripe_account_id,
            transfer_group: transferGroup,
            ...(sourceTransaction ? { source_transaction: sourceTransaction } : {}),
            metadata: { payout_id: payout.id, booking_id: booking.id, share: payout.province_pct === 30 ? "province_30" : "province_25" },
          },
          { idempotencyKey: `payout_${payout.id}_admin_${adminAcct.stripe_account_id.slice(-8)}` }
        );
        payout.admin_transfer_id = t.id;
        try { await db(`payouts?id=eq.${payout.id}`, { method: "PATCH",
          body: { admin_transfer_id: t.id } }); } catch {}
      } catch (e) {
        console.error("province transfer failed", payout.id, e);
        result.admin_share = "held_treasury";
        result.detail = `province share held: ${friendlyTransferError(e)}`;
      }
    } else {
      result.admin_share = "held_treasury";
    }
  }

  const fullyPaid = !!payout.provider_transfer_id &&
    (!payout.admin_cents || !!payout.admin_transfer_id);
  const finalStatus = fullyPaid ? "paid" : "pending";
  const paidAt = new Date().toISOString();
  let patched = false;
  for (const body of [
    { status: finalStatus, province: payout.province, gross_cents: payout.gross_cents,
      provider_cents: payout.provider_cents, admin_cents: payout.admin_cents,
      platform_cents: payout.platform_cents,
      provider_user_id: payout.provider_user_id, admin_user_id: payout.admin_user_id || null,
      provider_transfer_id: payout.provider_transfer_id,
      admin_transfer_id: payout.admin_transfer_id || null,
      released_by: releasedBy, ...(fullyPaid ? { paid_at: paidAt } : {}) },
    { status: finalStatus, province: payout.province, gross_cents: payout.gross_cents,
      provider_cents: payout.provider_cents, admin_cents: payout.admin_cents,
      provider_user_id: payout.provider_user_id, admin_user_id: payout.admin_user_id || null,
      provider_transfer_id: payout.provider_transfer_id,
      admin_transfer_id: payout.admin_transfer_id || null,
      released_by: releasedBy, ...(fullyPaid ? { paid_at: paidAt } : {}) },
    { status: finalStatus, stripe_transfer_id: payout.provider_transfer_id,
      amount_cents: payout.provider_cents, amount: payout.provider_cents / 100,
      ...(fullyPaid ? { paid_at: paidAt, released_at: paidAt } : {}) },
    { status: finalStatus, ...(fullyPaid ? { paid_at: paidAt } : {}) },
  ]) {
    try { await db(`payouts?id=eq.${payout.id}`, { method: "PATCH", body }); patched = true; break; }
    catch (e) { console.warn("payout patch fallback:", e.message); }
  }
  if (!patched) throw new Error("payout_status_update_failed");
  if (fullyPaid) try {
    await db(`bookings?id=eq.${booking.id}`, {
      method: "PATCH",
      body: { payout_released: true },
    });
  } catch (e) { console.warn("booking payout_released patch failed:", e.message); }
  // Keep the service record on the applicable split even if an older
  // DB trigger rewrote it during the booking update above.
  for (const body of [
    { provider_cents: payout.provider_cents, province_cents: payout.admin_cents,
      platform_fee_cents: payout.platform_cents, platform_cents: payout.platform_cents },
    { provider_cents: payout.provider_cents, province_cents: payout.admin_cents,
      platform_fee_cents: payout.platform_cents },
  ]) {
    try { await db(`service_records?booking_id=eq.${booking.id}`,
      { method: "PATCH", body }); break; }
    catch (e) { console.warn("service record split patch skipped:", e.message); }
  }
  // Payout emails (no-op until RESEND_API_KEY is set).
  for (const [uid, share] of [[payout.provider_user_id, "provider"],
                              [payout.admin_user_id, "admin"]]) {
    if (!uid) continue;
    if (share === "admin" && !payout.admin_transfer_id) continue;
    try {
      const [pp] = await db(`profiles?id=eq.${uid}&select=email`);
      if (pp?.email)
        await sendEmail({ to: pp.email,
          idempotencyKey: `payout_released_${payout.id}_${share}_${share === "provider" ? payout.provider_transfer_id : payout.admin_transfer_id}`,
          ...payoutReleasedEmail({ payout, booking, share }) });
    } catch (e) { console.warn("payout email failed:", e.message); }
  }
  return { ...result, released: fullyPaid, provider_released: true };
}

