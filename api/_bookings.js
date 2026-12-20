// Server-scoped bookings (via POST /api/claim-provider {action:"my_bookings"};
// folded into an existing endpoint — Vercel Hobby caps functions at 12)  Auth: Supabase JWT.
// Returns the bookings + payouts this user is entitled to see, scoped
// server-side with the service role:
//   - candidate: bookings they made
//   - reviewer: bookings for their linked provider profile (matched by
//     provider_id as well as provider_user_id, so bookings made before
//     the profile was claimed / with provider_user_id still null show up)
//   - provincial admin: bookings in their province (profile
//     province_admin_code, or a provinces row naming them by user id or
//     email — covers an assignment that only partially saved)
//   - platform admin: everything
// This exists because client-side reads depend on live RLS policies and
// on provider_user_id being populated; either drifting makes a real
// booking invisible to the reviewer/province desk. No admin has to
// "assign" a booking — it routes automatically by provider + province.
import { configured, notConfigured, db, requireUser, stripe, isPlatformAdminEmail } from "./_lib.js";
import { sendEmail, bookingReassignedEmail, disputeResolvedEmail } from "./_email.js";
import { releaseOne } from "./_release.js";
import { logAudit } from "./_audit.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[A-Z]{2}$/;

export async function myBookings(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  if (!user?.id) return res.status(401).json({ error: "sign_in_required" });

  try {
    const email = String(user.email || "").toLowerCase();
    const [profile] = await db(
      `profiles?id=eq.${user.id}&select=role,province_admin_code`);
    const role = profile?.role || "candidate";
    const isPlatform = role === "platform_admin";

    // Claim guest bookings made with this email (optional-account
    // checkout): stamp candidate_id so confirm/dispute/review work.
    if (email) {
      await db(
        `bookings?candidate_email=eq.${encodeURIComponent(email)}&candidate_id=is.null`,
        { method: "PATCH", body: { candidate_id: user.id } }
      ).catch((e) => console.warn("guest booking claim skipped:", e.message));
    }

    const linked = await db(
      `provider_profiles?user_id=eq.${user.id}&select=id`).catch(() => []);
    const providerIds = (linked || []).map((p) => p.id).filter((id) => UUID.test(id));

    const codes = new Set();
    if (profile?.province_admin_code && CODE.test(profile.province_admin_code))
      codes.add(profile.province_admin_code);
    // A provinces row naming this user (by id, or by reserved email) is
    // an admin-granted assignment even if the profile row lagged behind.
    // Only an actual assignment (admin_user_id = this user) counts —
    // a mere email reservation must not leak province bookings before
    // the invite is claimed and the role granted.
    const provRows = await db(
      `provinces?admin_user_id=eq.${user.id}&select=code`).catch(() => []);
    for (const r of provRows || []) if (CODE.test(r.code || "")) codes.add(r.code);
    // Desk viewers: a provider/personal login with province_admin_code
    // granted by the platform admin sees that province's desk data
    // (contact details still stripped unless assigned reviewer).
    const provinceCodes = [...codes];

    let bookings;
    if (isPlatform) {
      bookings = await db(`bookings?select=*&order=scheduled_date.desc`);
    } else {
      const ors = [`candidate_id.eq.${user.id}`, `provider_user_id.eq.${user.id}`];
      for (const id of providerIds) ors.push(`provider_id.eq.${id}`);
      for (const c of provinceCodes) ors.push(`province.eq.${c}`);
      bookings = await db(
        `bookings?or=(${ors.join(",")})&select=*&order=scheduled_date.desc`);
    }
    bookings = bookings || [];

    // Candidate contact details + notes are private: only the platform
    // admin, the assigned reviewer, and the candidate themselves may
    // see them. Province-desk-only viewers get bookings without them.
    // Flight-school submission info is stricter still: platform admin
    // only — stripped for candidates, reviewers and provincial admins.
    bookings = bookings.map((b) => {
      const assignedReviewer = b.provider_user_id === user.id ||
        providerIds.includes(b.provider_id);
      const ownBooking = b.candidate_id === user.id ||
        (email && String(b.candidate_email || "").toLowerCase() === email);
      let safe = b;
      if (!isPlatform) {
        const { completion_school_id: _sid, completion_school_name: _sn,
          ...rest } = safe;
        safe = rest;
      }
      if (isPlatform || assignedReviewer || ownBooking) return safe;
      const { candidate_email: _e, candidate_phone: _p, notes: _n,
        pilot_certificate_number: _pc, tc_account_number: _tc,
        completion_notes: _cn, dispute_reason: _dr,
        stripe_session_id: _ss, stripe_payment_intent_id: _pi,
        ...stripped } = safe;
      return stripped;
    });

    // Self-heal: bookings for my provider profile that predate the claim
    // still carry provider_user_id null. Stamp them (best-effort) so RLS
    // reads, completion and payouts resolve from now on.
    for (const b of bookings) {
      if (!b.provider_user_id && providerIds.includes(b.provider_id)) {
        b.provider_user_id = user.id;
        db(`bookings?id=eq.${b.id}`, {
          method: "PATCH", body: { provider_user_id: user.id },
        }).catch(() => {});
      }
    }

    // Payouts: legacy rows may lack province/provider_id columns, so
    // fetch and scope in JS (table is small; service role only here).
    const allPayouts = await db(`payouts?select=*`).catch(() => []);
    const bookingIds = new Set(bookings.map((b) => b.id));
    const payouts = (allPayouts || []).filter((p) =>
      isPlatform ||
      p.provider_user_id === user.id ||
      providerIds.includes(p.provider_id) ||
      provinceCodes.includes(p.province || p.province_code));

    return res.status(200).json({
      bookings, payouts,
      provider_ids: providerIds,
      province_codes: provinceCodes,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "my_bookings_failed" });
  }
}

// Platform-admin manual clear: remove one booking, or every booking
// for a provider, e.g. clearing test bookings off a reviewer. Routed
// via POST /api/claim-provider {action:"admin_clear_bookings",
// booking_id} or {provider_id}. Deletes the booking(s) plus their
// payout / review / service-record rows so they disappear from the
// candidate, reviewer My Dashboard, province desk, and platform views.
// This does NOT refund or reverse any Stripe payment — the admin
// confirmation in the UI says so plainly.
export async function adminClearBookings(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  if (!user?.id) return res.status(401).json({ error: "sign_in_required" });

  try {
    const [profile] = await db(`profiles?id=eq.${user.id}&select=role`);
    if (profile?.role !== "platform_admin")
      return res.status(403).json({ error: "platform_admin_only" });

    const bookingId = String(req.body?.booking_id || "");
    const providerId = String(req.body?.provider_id || "");
    let bookings = [];
    if (bookingId) {
      if (!UUID.test(bookingId))
        return res.status(400).json({ error: "bad_booking_id" });
      bookings = await db(`bookings?id=eq.${bookingId}&select=id,provider_id`);
    } else if (providerId) {
      if (!UUID.test(providerId))
        return res.status(400).json({ error: "bad_provider_id" });
      const [prov] = await db(
        `provider_profiles?id=eq.${providerId}&select=id,user_id`);
      if (!prov) return res.status(404).json({ error: "provider_not_found" });
      const ors = [`provider_id.eq.${providerId}`];
      if (prov.user_id && UUID.test(prov.user_id))
        ors.push(`provider_user_id.eq.${prov.user_id}`);
      bookings = await db(
        `bookings?or=(${ors.join(",")})&select=id,provider_id`);
      // Only this provider's bookings, even if the account also
      // booked as a candidate elsewhere (provider_user_id match
      // already implies reviewer side; keep provider_id rows and
      // legacy null-provider_id rows for the linked account).
      bookings = (bookings || []).filter(
        (b) => b.provider_id === providerId || !b.provider_id);
    } else {
      return res.status(400).json({ error: "booking_or_provider_required" });
    }

    const ids = (bookings || []).map((b) => b.id).filter((id) => UUID.test(id));
    if (!ids.length) return res.status(200).json({ cleared: 0, booking_ids: [] });
    const inList = `in.(${ids.join(",")})`;
    // Dependents first (payouts restrict booking deletion); tables
    // that may not exist in the live schema are best-effort.
    for (const table of ["payouts", "reviews", "service_records"]) {
      try {
        await db(`${table}?booking_id=${inList}`, { method: "DELETE" });
      } catch (e) { console.warn(`${table} clear skipped:`, e.message); }
    }
    await db(`bookings?id=${inList}`, { method: "DELETE" });
    await logAudit({user,action:"clear_bookings",target:bookingId||providerId,details:ids.length+" booking(s) cleared"});
    return res.status(200).json({ cleared: ids.length, booking_ids: ids });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "clear_bookings_failed" });
  }
}

// Platform-admin reassignment: move a booking to a different reviewer
// (e.g. the original provider can't do it). The candidate's payment
// follows the booking: any pending payout row is repointed to the new
// reviewer (and the new province, if they are in a different one), so
// the 70% share releases to whoever actually does the session.
// Blocked once any provider transfer has been sent, or for
// cancelled/disputed bookings. Candidate + both reviewers are emailed.
// Routed via POST /api/claim-provider {action:"admin_reassign_booking",
// booking_id, new_provider_id, reason?}.
export async function adminReassignBooking(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  if (!user?.id) return res.status(401).json({ error: "sign_in_required" });
  try {
    const [profile] = await db(`profiles?id=eq.${user.id}&select=role`);
    if (profile?.role !== "platform_admin")
      return res.status(403).json({ error: "platform_admin_only" });
    const bookingId = String(req.body?.booking_id || "");
    const newProviderId = String(req.body?.new_provider_id || "");
    const reason = String(req.body?.reason || "").trim().slice(0, 300);
    if (!UUID.test(bookingId) || !UUID.test(newProviderId))
      return res.status(400).json({ error: "bad_id" });
    const [booking] = await db(`bookings?id=eq.${bookingId}&select=*`);
    if (!booking) return res.status(404).json({ error: "booking_not_found" });
    if (booking.provider_id === newProviderId)
      return res.status(400).json({ error: "same_provider",
        message: "That booking is already assigned to this reviewer." });
    if (!["scheduled", "completed"].includes(booking.status))
      return res.status(400).json({ error: "not_reassignable",
        message: `A ${booking.status} booking cannot be reassigned.` });
    const [payout] = await db(`payouts?booking_id=eq.${bookingId}&select=*`)
      .catch(() => []);
    if (payout && (payout.provider_transfer_id || payout.stripe_transfer_id ||
        payout.status === "paid"))
      return res.status(400).json({ error: "payout_already_sent",
        message: "The reviewer payout for this booking has already been sent, so it cannot be reassigned." });
    const [newProv] = await db(
      `provider_profiles?id=eq.${newProviderId}&select=id,user_id,display_name,city,province,suspended,invited_email`);
    if (!newProv) return res.status(404).json({ error: "provider_not_found" });
    if (newProv.suspended)
      return res.status(400).json({ error: "provider_suspended",
        message: "That reviewer is suspended and cannot take bookings." });
    // The new reviewer must offer the same service, so the booking
    // points at their own service row (their city/province follow).
    const [oldSvc] = booking.service_id
      ? await db(`services?id=eq.${booking.service_id}&select=id,offering_key,title`).catch(() => [])
      : [];
    const theirServices = await db(
      `services?provider_id=eq.${newProviderId}&select=id,offering_key,title,city,province,is_active`) || [];
    const match = theirServices.find((sv) => sv.is_active !== false &&
      ((oldSvc?.offering_key && sv.offering_key === oldSvc.offering_key) ||
       sv.title === (oldSvc?.title || booking.service_title)));
    if (!match)
      return res.status(400).json({ error: "service_not_offered",
        message: `${newProv.display_name} does not offer ${booking.service_title || "this service"}, so this booking cannot be moved to them.` });
    const [oldProv] = booking.provider_id
      ? await db(`provider_profiles?id=eq.${booking.provider_id}&select=id,user_id,display_name,invited_email`).catch(() => [])
      : [];
    const province = match.province || newProv.province || booking.province;
    const updated = { ...booking, service_id: match.id,
      provider_id: newProv.id, provider_user_id: newProv.user_id || null,
      provider_name: newProv.display_name, province,
      city: match.city || newProv.city || booking.city };
    await db(`bookings?id=eq.${bookingId}`, { method: "PATCH", body: {
      service_id: updated.service_id, provider_id: updated.provider_id,
      provider_user_id: updated.provider_user_id,
      provider_name: updated.provider_name, province: updated.province,
      city: updated.city } });
    // Payment follows: repoint the pending payout (70% to the new
    // reviewer; 25% province share follows the new province, resolved
    // again at release time from the provinces table).
    if (payout) {
      const body = { provider_id: newProv.id,
        provider_user_id: newProv.user_id || null, province };
      if (province !== booking.province) body.admin_user_id = null;
      await db(`payouts?id=eq.${payout.id}`, { method: "PATCH", body })
        .catch(async (e) => { // legacy rows may lack some columns
          console.warn("payout reassign patch fallback:", e.message);
          await db(`payouts?id=eq.${payout.id}`, { method: "PATCH",
            body: { provider_id: newProv.id } }).catch(() => {});
        });
    }
    // Keep any service record with the reviewer who did/will do it.
    await db(`service_records?booking_id=eq.${bookingId}`, { method: "PATCH",
      body: { provider_id: newProv.id, provider_name: newProv.display_name,
        province, city: updated.city } }).catch(() => {});
    // Notify candidate + both reviewers (best-effort, branded email).
    const emailFor = async (prov) => {
      if (!prov) return null;
      if (prov.invited_email) return prov.invited_email;
      if (prov.user_id) {
        const [pr] = await db(`profiles?id=eq.${prov.user_id}&select=email`)
          .catch(() => []);
        return pr?.email || null;
      }
      return null;
    };
    const notices = [];
    const send = async (to, audience) => {
      if (!to) return;
      const r = await sendEmail({ to, ...bookingReassignedEmail({
        booking: updated, oldProviderName: oldProv?.display_name || booking.provider_name,
        newProviderName: newProv.display_name, audience, reason }) });
      notices.push({ audience, sent: !!r.sent });
    };
    await send(booking.candidate_email, "candidate");
    await send(await emailFor(newProv), "new_provider");
    await send(await emailFor(oldProv), "old_provider");
    await logAudit({user,province,action:"reassign_booking",target:bookingId,details:"to "+(newProv.display_name||newProviderId)+(reason?" — "+reason:"")});
    return res.status(200).json({ ok: true, booking_id: bookingId,
      provider_id: newProv.id, provider_name: newProv.display_name,
      province, city: updated.city, payout_repointed: !!payout, notices });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "reassign_failed",
      message: "The booking could not be reassigned — please try again." });
  }
}


// Platform-admin dispute resolution. Routed via POST
// /api/claim-provider {action:"admin_resolve_dispute", booking_id,
// resolution:"release"|"refund", refund_cents?, note?}.
//  - release: completed bookings return to completed and payout release
//    is retried; not-yet-completed bookings return to scheduled.
//  - refund: full or partial Stripe refund to the original payment
//    method. If payout transfers already went out, a FULL refund first
//    reverses those transfers; a partial refund after release is
//    refused (manual Stripe handling) rather than guessing a split.
// Idempotency keys make a retried admin click safe. Audit-logged and
// candidate + reviewer emailed. Booking/payout status writes degrade
// to the pre-migration constraint values if the dispute-resolution
// migration has not run yet.
export async function adminResolveDispute(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  if (!user?.id) return res.status(401).json({ error: "sign_in_required" });
  try {
    const [profile] = await db(`profiles?id=eq.${user.id}&select=role`);
    if (profile?.role !== "platform_admin" && !isPlatformAdminEmail(user.email))
      return res.status(403).json({ error: "platform_admin_only" });
    const bookingId = String(req.body?.booking_id || "");
    const resolution = String(req.body?.resolution || "");
    const note = String(req.body?.note || "").trim().slice(0, 500);
    if (!UUID.test(bookingId) || !["release", "refund"].includes(resolution))
      return res.status(400).json({ error: "bad_resolution" });
    const [booking] = await db(`bookings?id=eq.${bookingId}&select=*`);
    if (!booking) return res.status(404).json({ error: "booking_not_found" });
    if (booking.status !== "disputed")
      return res.status(400).json({ error: "not_disputed",
        message: `This booking is ${booking.status}, not disputed.` });
    const [payout] = await db(`payouts?booking_id=eq.${bookingId}&select=*`)
      .catch(() => []);
    const now = new Date().toISOString();
    let refund = null, release = null;

    if (resolution === "refund") {
      const total = Number(booking.total_cents || 0);
      const refundCents = req.body?.refund_cents == null
        ? total : Math.round(Number(req.body.refund_cents));
      if (!total || !Number.isFinite(refundCents) ||
          refundCents <= 0 || refundCents > total)
        return res.status(400).json({ error: "bad_refund_amount",
          message: "Refund must be between $0.01 and the booking total." });
      if (!booking.stripe_payment_intent_id)
        return res.status(400).json({ error: "no_payment_intent",
          message: "No Stripe payment is recorded for this booking, so it cannot be refunded here. Check Stripe manually." });
      const transfers = [
        ["provider", payout?.provider_transfer_id || payout?.stripe_transfer_id,
          payout?.provider_cents],
        ["province", payout?.admin_transfer_id, payout?.admin_cents],
      ].filter(([, id]) => id);
      if (transfers.length && refundCents < total)
        return res.status(400).json({ error: "partial_after_release",
          message: "Payout transfers already went out, so a partial refund needs manual handling in Stripe. A full refund here reverses the transfers first." });
      // Reverse released transfers before refunding the charge, so the
      // platform is not left funding both sides. A failed reversal
      // stops the refund with the real Stripe error.
      for (const [share, transferId, cents] of transfers) {
        await stripe(`transfers/${encodeURIComponent(transferId)}/reversals`,
          { ...(cents > 0 ? { amount: cents } : {}),
            metadata: { booking_id: bookingId, share, reason: "dispute_refund" } },
          { idempotencyKey: `dispute_${bookingId}_reverse_${share}` });
      }
      refund = await stripe("refunds",
        { payment_intent: booking.stripe_payment_intent_id,
          amount: refundCents,
          reason: "requested_by_customer",
          metadata: { booking_id: bookingId, resolution: "dispute_refund" } },
        { idempotencyKey: `dispute_${bookingId}_refund_${refundCents}` });
      const full = refundCents >= total;
      const refundNext = full ? "cancelled"
        : (booking.completion_date && booking.completion_result
          ? "completed" : "scheduled");
      for (const body of [
        { status: refundNext,
          dispute_resolved_at: now, dispute_resolution: "refund",
          dispute_refund_cents: refundCents, stripe_refund_id: refund.id },
        { status: refundNext },
      ]) {
        try {
          await db(`bookings?id=eq.${bookingId}&status=eq.disputed`,
            { method: "PATCH", body }); break;
        } catch (e) { console.warn("dispute refund booking patch fallback:", e.message); }
      }
      if (payout?.id && full) {
        for (const body of [{ status: "refunded" }, { status: "failed" }]) {
          try {
            await db(`payouts?id=eq.${payout.id}`, { method: "PATCH", body });
            break;
          } catch (e) { console.warn("dispute refund payout patch fallback:", e.message); }
        }
      }
      booking.status = refundNext;
      await logAudit({ user, province: booking.province,
        action: "resolve_dispute_refund", target: bookingId,
        details: `${refundCents} cents refunded${transfers.length ? ", transfers reversed" : ""}${note ? " — " + note : ""}` });
      var refundCentsOut = refundCents;
    } else {
      const completed = Boolean(booking.completion_date &&
        booking.completion_result);
      const next = completed ? "completed" : "scheduled";
      for (const body of [
        { status: next, dispute_resolved_at: now,
          dispute_resolution: "release" },
        { status: next },
      ]) {
        try {
          await db(`bookings?id=eq.${bookingId}&status=eq.disputed`,
            { method: "PATCH", body }); break;
        } catch (e) { console.warn("dispute release booking patch fallback:", e.message); }
      }
      booking.status = next;
      if (completed && payout?.id) release = await releaseOne(payout, user.id);
      await logAudit({ user, province: booking.province,
        action: "resolve_dispute_release", target: bookingId,
        details: `returned to ${next}${note ? " — " + note : ""}` });
    }

    const notice = disputeResolvedEmail({ booking, resolution,
      refundCents: typeof refundCentsOut !== "undefined" ? refundCentsOut : 0,
      note });
    if (booking.candidate_email)
      await sendEmail({ to: booking.candidate_email, ...notice })
        .catch((e) => console.warn("dispute resolved candidate email skipped:", e.message));
    try {
      const providerEmail = booking.provider_user_id
        ? (await db(`profiles?id=eq.${booking.provider_user_id}&select=email`))[0]?.email
        : null;
      if (providerEmail) await sendEmail({ to: providerEmail, ...notice });
    } catch (e) { console.warn("dispute resolved provider email skipped:", e.message); }

    return res.status(200).json({ ok: true, booking_id: bookingId,
      resolution, status: booking.status,
      refund_id: refund?.id || null,
      refund_cents: typeof refundCentsOut !== "undefined" ? refundCentsOut : null,
      payout_release: release });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "resolve_dispute_failed",
      message: `The dispute could not be resolved: ${e.message}` });
  }
}
