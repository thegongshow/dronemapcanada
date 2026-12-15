// POST /api/release-payout
// Body: { payout_id }  — or {} with cron secret to release all due payouts.
// Auth: platform-admin Supabase JWT, or header x-cron-secret = CRON_SECRET.
// Fires the 70% provider / 30% province-admin Stripe Transfers for a
// completed booking once candidate confirmed OR dispute window passed.
// Idempotent via Stripe idempotency keys + payout status checks.
import { configured, notConfigured, env, db, requireUser, stripe } from "./_lib.js";
import { sendEmail, payoutReleasedEmail } from "./_email.js";

async function authorize(req) {
  if (env("CRON_SECRET") && req.headers["x-cron-secret"] === env("CRON_SECRET"))
    return { id: null, cron: true };
  const user = await requireUser(req);
  if (!user) return null;
  const [profile] = await db(`profiles?id=eq.${user.id}&select=role`);
  return profile?.role === "platform_admin" ? user : null;
}

async function releaseOne(payout, releasedBy) {
  const [booking] = await db(`bookings?id=eq.${payout.booking_id}&select=*`);
  // Legacy row normalization: amount/amount_cents, provider_id,
  // stripe_transfer_id, status 'held' (= pending, releasable), and no
  // province/gross/provider/admin columns. Derive 70/30 from booking.
  if (booking) {
    const gross = payout.gross_cents ?? booking.total_cents ?? payout.amount_cents ??
      (payout.amount != null ? Math.round(payout.amount * 100) : null);
    const subtotal = booking.subtotal_cents ?? gross;
    payout.gross_cents = gross;
    payout.admin_cents = payout.admin_cents ?? Math.round(subtotal * 0.3);
    payout.provider_cents = payout.provider_cents ?? (gross - payout.admin_cents);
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
  // No completion details (date/times/result/TC ref) -> no payout.
  if (!booking.completion_date || !booking.completion_start_time ||
      !booking.completion_end_time || !booking.completion_result ||
      !booking.tc_reference_number)
    return { payout_id: payout.id, skipped: "completion_details_missing" };
  const due =
    booking.candidate_confirmed ||
    (booking.dispute_window_ends &&
      new Date(booking.dispute_window_ends).getTime() <= Date.now());
  if (!due) return { payout_id: payout.id, skipped: "dispute_window_open" };

  const transferGroup = `booking_${booking.id}`;
  const result = { payout_id: payout.id };

  // 70% → provider
  if (!payout.provider_user_id)
    return { ...result, skipped: "provider_not_onboarded" };
  const [provAcct] = await db(
    `provider_payout_accounts?user_id=eq.${payout.provider_user_id}&select=stripe_account_id,stripe_onboarding_complete`
  );
  if (!provAcct?.stripe_account_id || !provAcct.stripe_onboarding_complete)
    return { ...result, skipped: "provider_not_onboarded" };
  if (!payout.provider_transfer_id) {
    const t = await stripe(
      "transfers",
      {
        amount: payout.provider_cents,
        currency: "cad",
        destination: provAcct.stripe_account_id,
        transfer_group: transferGroup,
        metadata: { payout_id: payout.id, share: "provider_70" },
      },
      { idempotencyKey: `payout_${payout.id}_provider` }
    );
    payout.provider_transfer_id = t.id;
  }

  // 30% → province admin (held as platform treasury if none onboarded)
  if (!payout.admin_transfer_id && payout.admin_user_id) {
    const [adminAcct] = await db(
      `provider_payout_accounts?user_id=eq.${payout.admin_user_id}&select=stripe_account_id,stripe_onboarding_complete`
    );
    if (adminAcct?.stripe_account_id && adminAcct.stripe_onboarding_complete) {
      const t = await stripe(
        "transfers",
        {
          amount: payout.admin_cents,
          currency: "cad",
          destination: adminAcct.stripe_account_id,
          transfer_group: transferGroup,
          metadata: { payout_id: payout.id, share: "province_30" },
        },
        { idempotencyKey: `payout_${payout.id}_admin` }
      );
      payout.admin_transfer_id = t.id;
    } else {
      result.admin_share = "held_treasury";
    }
  }

  const paidAt = new Date().toISOString();
  let patched = false;
  for (const body of [
    { status: "paid", province: payout.province, gross_cents: payout.gross_cents,
      provider_cents: payout.provider_cents, admin_cents: payout.admin_cents,
      provider_user_id: payout.provider_user_id, admin_user_id: payout.admin_user_id || null,
      provider_transfer_id: payout.provider_transfer_id,
      admin_transfer_id: payout.admin_transfer_id || null,
      released_by: releasedBy, paid_at: paidAt },
    { status: "paid", stripe_transfer_id: payout.provider_transfer_id,
      amount_cents: payout.provider_cents, amount: payout.provider_cents / 100,
      paid_at: paidAt, released_at: paidAt },
    { status: "paid", paid_at: paidAt },
  ]) {
    try { await db(`payouts?id=eq.${payout.id}`, { method: "PATCH", body }); patched = true; break; }
    catch (e) { console.warn("payout patch fallback:", e.message); }
  }
  if (!patched) throw new Error("payout_status_update_failed");
  try {
    await db(`bookings?id=eq.${booking.id}`, {
      method: "PATCH",
      body: { payout_released: true },
    });
  } catch (e) { console.warn("booking payout_released patch failed:", e.message); }
  // Payout emails (no-op until RESEND_API_KEY is set).
  for (const [uid, share] of [[payout.provider_user_id, "provider"],
                              [payout.admin_user_id, "admin"]]) {
    if (!uid) continue;
    if (share === "admin" && !payout.admin_transfer_id) continue;
    try {
      const [pp] = await db(`profiles?id=eq.${uid}&select=email`);
      if (pp?.email)
        await sendEmail({ to: pp.email,
          ...payoutReleasedEmail({ payout, booking, share }) });
    } catch (e) { console.warn("payout email failed:", e.message); }
  }
  return { ...result, released: true };
}

export default async function handler(req, res) {
  try {
    if (!configured()) return notConfigured(res);
    if (req.method !== "POST") return res.status(405).json({ error: "method" });

    const actor = await authorize(req);
    if (!actor) return res.status(403).json({ error: "platform_admin_only" });

    const { payout_id } = req.body || {};
    const payouts = payout_id
      ? await db(`payouts?id=eq.${payout_id}&status=in.(pending,held)&select=*`)
      : await db(`payouts?status=in.(pending,held)&select=*&limit=100`);
    if (payout_id && !payouts.length)
      return res.status(200).json({
        results: [{ payout_id, skipped: "payout_not_found_or_not_pending" }],
      });
    const results = [];
    for (const p of payouts) {
      try {
        results.push(await releaseOne(p, actor.id));
      } catch (e) {
        console.error("releaseOne failed", p.id, e);
        results.push({ payout_id: p.id, error: e.message || "release_failed" });
      }
    }
    return res.status(200).json({ results });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "release_failed", message: e.message || "release_failed" });
  }
}
