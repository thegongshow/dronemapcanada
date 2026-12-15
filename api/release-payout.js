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

  await db(`payouts?id=eq.${payout.id}`, {
    method: "PATCH",
    body: {
      status: "paid",
      provider_transfer_id: payout.provider_transfer_id,
      admin_transfer_id: payout.admin_transfer_id || null,
      released_by: releasedBy,
      paid_at: new Date().toISOString(),
    },
  });
  await db(`bookings?id=eq.${booking.id}`, {
    method: "PATCH",
    body: { payout_released: true },
  });
  // Payout emails (no-op until RESEND_API_KEY is set).
  for (const [uid, share] of [[payout.provider_user_id, "provider"],
                              [payout.admin_user_id, "admin"]]) {
    if (!uid) continue;
    if (share === "admin" && !payout.admin_transfer_id) continue;
    const [pp] = await db(`profiles?id=eq.${uid}&select=email`);
    if (pp?.email)
      await sendEmail({ to: pp.email,
        ...payoutReleasedEmail({ payout, booking, share }) });
  }
  return { ...result, released: true };
}

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  const actor = await authorize(req);
  if (!actor) return res.status(403).json({ error: "platform_admin_only" });

  try {
    const { payout_id } = req.body || {};
    const payouts = payout_id
      ? await db(`payouts?id=eq.${payout_id}&status=eq.pending&select=*`)
      : await db(`payouts?status=eq.pending&select=*&limit=100`);
    const results = [];
    for (const p of payouts) results.push(await releaseOne(p, actor.id));
    return res.status(200).json({ results });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "release_failed" });
  }
}
