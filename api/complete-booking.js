// POST /api/complete-booking
// Auth: Supabase JWT. Actions:
//  { action:"complete", booking_id, completion_date, start_time, end_time,
//    result:"pass"|"fail", tc_reference_number, notes? }
//    Provider (or platform admin, on the provider's behalf from
//    Platform -> Transactions) submits the completion details. Date,
//    times and Pass/Fail are always mandatory (notes optional); the TC
//    Flight Review Reference, candidate pilot certificate # and TC
//    account # are mandatory ONLY for flight reviews — ROC-A exams and
//    prep training don't have them. Only then does the
//    booking become "completed", the 70/25/5 payout row is created, and
//    the payout releases immediately — no candidate confirmation and
//    no dispute-window wait. If a recipient has not linked their bank
//    yet, that share stays pending in escrow for admin/cron retry.
//  { action:"confirm", booking_id }  candidate confirms completion.
//  { action:"dispute", booking_id, reason } candidate raises a dispute.
import { configured, notConfigured, db, requireUser, bookingRequiresTc } from "./_lib.js";
import { releaseOne } from "./_release.js";
import { splitBaseCents, splitBooking } from "./_fees.js";
import { resolveCompletionSchool, schoolNotifyEmails } from "./_schools.js";
import { sendEmail, completionEmail, schoolCompletionEmail,
  disputeAlertEmail, disputeCandidateEmail, adminEmail } from "./_email.js";

const bad = (res, error, fields) =>
  res.status(400).json({ error, ...(fields ? { fields } : {}) });

export function validateCompletion(b, { requiresTc = true } = {}) {
  const fields = {};
  const date = String(b.completion_date || "").trim();
  const start = String(b.start_time || "").trim();
  const end = String(b.end_time || "").trim();
  const result = String(b.result || "").trim().toLowerCase();
  const tc = String(b.tc_reference_number || "").trim();
  const notes = String(b.notes || "").trim(); // optional
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date)))
    fields.completion_date = "Choose the date the review was conducted.";
  else if (Date.parse(date) > Date.now() + 24 * 3600 * 1000)
    fields.completion_date = "The date can't be in the future.";
  const timeOk = (t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
  if (!timeOk(start)) fields.start_time = "Enter the start time.";
  if (!timeOk(end)) fields.end_time = "Enter the end time.";
  if (timeOk(start) && timeOk(end) && end <= start)
    fields.end_time = "End time must be after the start time.";
  if (!["pass", "fail"].includes(result))
    fields.result = "Select Pass or Fail.";
  const pilotCert = String(b.candidate_pilot_certificate_number || "").trim();
  const tcAccount = String(b.candidate_tc_account_number || "").trim();
  if (requiresTc) {
    if (tc.length < 3 || tc.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9\-/ ]*$/.test(tc))
      fields.tc_reference_number =
        "Enter the Transport Canada Flight Review Reference number.";
    if (pilotCert.length < 3 || pilotCert.length > 64)
      fields.candidate_pilot_certificate_number =
        "Enter the candidate's pilot certificate number.";
    if (tcAccount.length < 3 || tcAccount.length > 64)
      fields.candidate_tc_account_number =
        "Enter the candidate's TC account number.";
  }
  if (notes.length > 2000)
    fields.notes = "Notes must be 2000 characters or fewer.";
  const schoolId = String(b.tc_school_id || "").trim();
  if (schoolId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(schoolId))
    fields.tc_school_id = "Invalid flight school selection.";
  return { fields, value: { date, start, end, result, tc, notes, pilotCert, tcAccount, schoolId } };
}

async function profileOf(userId) {
  const [p] = await db(`profiles?id=eq.${userId}&select=role,display_name,email`);
  return p || {};
}

// Create (or fetch) the pending 70/25/5 payout for a completed booking.
// Self-healing: safe to call on complete, on an already-completed retry,
// and on candidate confirm — a payout insert that failed after the
// booking flipped to "completed" must never strand the money with no row.
// Province-admin lookup and optional columns are best-effort so legacy
// schema drift (missing provinces.admin_* / payouts columns) can't abort.
async function ensurePayout(booking, providerUserId) {
  const [existing] = await db(`payouts?booking_id=eq.${booking.id}&select=*`);
  if (existing) {
    // Legacy row (amount/amount_cents, status 'held', no split columns):
    // backfill normalized values best-effort, return normalized shape.
    // Split the total including tax 70/25/5 (legacy customer-fee
    // bookings keep 70/30 + separately charged fee). Still-pending
    // rows are corrected to the booking's applicable split here.
    const split = splitBooking(booking);
    const splitBase = split.grossCents;
    const adm0 = split.provinceCents;
    const stillPending = !existing.status || existing.status === "held" ||
      existing.status === "pending";
    const norm = { ...existing, province: existing.province || booking.province,
      gross_cents: stillPending ? splitBase : (existing.gross_cents ?? splitBase),
      admin_cents: stillPending ? adm0 : (existing.admin_cents ?? adm0),
      provider_cents: stillPending ? split.providerCents
        : (existing.provider_cents ?? split.providerCents),
      platform_cents: stillPending ? split.platformCents
        : (existing.platform_cents ?? split.platformCents),
      provider_user_id: existing.provider_user_id || providerUserId || booking.provider_user_id || null,
      provider_name: existing.provider_name || booking.provider_name,
      status: existing.status === "held" || !existing.status ? "pending" : existing.status };
    if (norm.status === "pending") {
      for (const body of [
        { province: norm.province, gross_cents: norm.gross_cents,
          provider_cents: norm.provider_cents, admin_cents: norm.admin_cents,
          platform_cents: norm.platform_cents,
          provider_user_id: norm.provider_user_id, provider_name: norm.provider_name,
          status: "pending" },
        { province: norm.province, gross_cents: norm.gross_cents,
          provider_cents: norm.provider_cents, admin_cents: norm.admin_cents,
          provider_user_id: norm.provider_user_id, provider_name: norm.provider_name,
          status: "pending" },
        { amount_cents: norm.provider_cents, amount: norm.provider_cents / 100,
          provider_user_id: norm.provider_user_id, status: "pending" },
      ]) {
        try { await db(`payouts?id=eq.${existing.id}`, { method: "PATCH", body }); break; }
        catch (e) { console.warn("payout backfill skipped:", e.message); }
      }
    }
    return norm;
  }
  const split = splitBooking(booking);
  const splitBase = split.grossCents;
  const adminCents = split.provinceCents;
  let prov = null;
  try {
    [prov] = await db(
      `provinces?code=eq.${booking.province}&select=admin_user_id,admin_name`);
  } catch (e) { console.warn("province admin lookup skipped:", e.message); }
  const full = {
    booking_id: booking.id,
    province: booking.province,
    gross_cents: splitBase,
    provider_cents: split.providerCents,
    admin_cents: adminCents,
    platform_cents: split.platformCents,
    provider_user_id: providerUserId || booking.provider_user_id || null,
    provider_name: booking.provider_name,
    admin_user_id: prov?.admin_user_id || null,
    admin_name: prov?.admin_name || "Platform treasury",
    status: "pending",
  };
  const core = { booking_id: full.booking_id, province: full.province,
    gross_cents: full.gross_cents, provider_cents: full.provider_cents,
    admin_cents: full.admin_cents, status: "pending" };
  const { platform_cents: _platformCents, ...fullNoPlatform } = full;
  let lastErr;
  const legacy = { booking_id: full.booking_id,
    provider_id: booking.provider_id || null,
    provider_user_id: full.provider_user_id,
    amount_cents: full.provider_cents, amount: full.provider_cents / 100,
    currency: "cad", status: "pending" };
  for (const body of [full, fullNoPlatform, core, legacy]) {
    try {
      const inserted = await db("payouts", { method: "POST",
        prefer: "return=representation", body });
      return Array.isArray(inserted) ? inserted[0] : inserted;
    } catch (e) {
      lastErr = e;
      // Unique booking_id race: another call created it first.
      const [raced] = await db(`payouts?booking_id=eq.${booking.id}&select=*`)
        .catch(() => []);
      if (raced) return raced;
    }
  }
  throw lastErr;
}

// Release right away; never fail the completion itself if Stripe or a
// recipient's bank setup is not ready — the payout stays pending and
// the admin Release button / cron retries it.
async function releaseNow(payout, actorId) {
  if (!payout?.id) return null;
  try { return await releaseOne(payout, actorId); }
  catch (e) {
    console.error("immediate payout release failed", payout.id, e);
    return { payout_id: payout.id, error: "release_failed", detail: e.message };
  }
}

async function complete(req, res, user, body) {
  const [booking] = await db(`bookings?id=eq.${body.booking_id}&select=*`);
  if (!booking) return res.status(404).json({ error: "booking_not_found" });
  const profile = await profileOf(user.id);
  const isProvider = booking.provider_user_id === user.id;
  const onBehalf = !isProvider && profile.role === "platform_admin";
  if (!isProvider && !onBehalf)
    return res.status(403).json({ error: "provider_only" });
  const { fields, value } = validateCompletion(body,
    { requiresTc: await bookingRequiresTc(booking) });
  if (Object.keys(fields).length)
    return bad(res, "completion_details_required", fields);
  // Seeded/invited providers may not be linked yet, so the booking can
  // carry provider_user_id = null. Resolve it from the provider profile
  // so the payout/record point at the real provider account (needed for
  // Connect payout release), whoever submits the completion.
  let providerUserId = booking.provider_user_id || null;
  if (!providerUserId && booking.provider_id) {
    try {
      const [pp] = await db(
        `provider_profiles?id=eq.${booking.provider_id}&select=user_id`);
      providerUserId = pp?.user_id || null;
    } catch (e) { console.warn("provider resolve skipped:", e.message); }
  }
  if (booking.status === "completed") {
    // Heal a missing payout row from an earlier partial completion.
    const payout = await ensurePayout(booking, providerUserId);
    const release = await releaseNow(payout, user.id);
    return res.status(200).json({ ok: true, already_completed: true,
      payout_id: payout?.id || null, payout_release: release });
  }
  if (booking.status !== "scheduled")
    return bad(res, "booking_not_scheduled");
  // Release safeguard: whoever marks it complete must attest the
  // session actually took place with this candidate.
  if (body.attested !== true)
    return bad(res, "attestation_required", { attested:
      "Confirm the session actually took place before payment is released." });
  // No self-completion for payout, and a provider cannot complete a
  // session before its scheduled date (admin on-behalf test/correction
  // path excepted).
  if (!onBehalf && booking.candidate_id && booking.candidate_id === user.id)
    return bad(res, "self_booking_not_completable");
  if (!onBehalf && booking.scheduled_date && value.date < booking.scheduled_date)
    return bad(res, "completion_before_scheduled_date");

  // Flight reviews are submitted under a Transport Canada self-declared
  // school. A provider may have multiple admin-assigned schools; the
  // completion must choose among those assigned schools only (no
  // moonlighting) — provider and admin-on-behalf alike. School info
  // stays private: never shown to candidates/provincial admins/public,
  // and the chosen school's company + platform admin get the private
  // notice below. Cross-province submission is allowed. Never blocks
  // completion before the schools migration/list exists.
  const requiresTc = await bookingRequiresTc(booking);
  const { school, schools, error: schoolError, message: schoolMessage } =
    requiresTc
      ? await resolveCompletionSchool({ booking, schoolId: value.schoolId })
      : { school: null, schools: [] };
  if (schoolError) return bad(res, schoolError, { tc_school_id: schoolMessage });
  if (requiresTc && !school && (schools || []).length)
    return bad(res, "school_required", { tc_school_id:
      "This reviewer has no flight school assigned yet — please contact Drone Map Canada support before completing." });
  value.schoolId = school ? school.id : "";
  value.schoolName = school ? school.name : "";

  const now = new Date();
  // Conditional transition: a dispute landing first wins the race.
  const transitionBody = {
      status: "completed",
      completed_at: now.toISOString(),
      completion_date: value.date,
      completion_start_time: value.start,
      completion_end_time: value.end,
      completion_result: value.result,
      tc_reference_number: value.tc || null,
      completion_notes: value.notes || null,
      candidate_pilot_certificate_number: value.pilotCert || null,
      candidate_tc_account_number: value.tcAccount || null,
      completion_submitted_at: now.toISOString(),
      completion_submitted_by: user.id,
      ...(providerUserId && !booking.provider_user_id
        ? { provider_user_id: providerUserId } : {}),
      // Immediate release: no dispute-window wait.
      dispute_window_ends: now.toISOString(),
      completion_school_id: school ? school.id : null,
      completion_school_name: school ? school.name : null,
  };
  let transitioned;
  try {
    transitioned = await db(`bookings?id=eq.${booking.id}&status=eq.scheduled`, {
      method: "PATCH", prefer: "return=representation", body: transitionBody });
  } catch (e) {
    // Schools migration not run yet: complete without the snapshot
    // columns rather than stranding the payout.
    if (!/completion_school|column|schema cache/i.test(e.message || "")) throw e;
    const { completion_school_id: _sid, completion_school_name: _sname,
      ...noSchool } = transitionBody;
    transitioned = await db(`bookings?id=eq.${booking.id}&status=eq.scheduled`, {
      method: "PATCH", prefer: "return=representation", body: noSchool });
  }
  if (!transitioned?.length) return bad(res, "booking_not_scheduled");

  // Create the pending 70/25/5 payout (split incl. tax).
  const payout = await ensurePayout(booking, providerUserId);

  // Auto-create the provider's service record (also enforced by the
  // bookings trigger in the service-records migration). Best-effort so a
  // missing table can never block completion/payout.
  let recordId = null;
  try {
    const split = splitBooking(booking);
    const splitBase = split.grossCents;
    const subtotal = booking.subtotal_cents ?? splitBase;
    const adminCents = split.provinceCents;
    const recordBody = {
          booking_id: booking.id,
          provider_id: booking.provider_id,
          provider_user_id: providerUserId,
          provider_name: booking.provider_name,
          candidate_id: booking.candidate_id,
          candidate_name: booking.candidate_name,
          candidate_email: booking.candidate_email,
          service_title: booking.service_title,
          city: booking.city, province: booking.province,
          completion_date: value.date,
          completion_start_time: value.start,
          completion_end_time: value.end,
          result: value.result,
          tc_reference_number: value.tc || null,
          candidate_pilot_certificate_number: value.pilotCert || null,
          candidate_tc_account_number: value.tcAccount || null,
          completion_school_id: school ? school.id : null,
          completion_school_name: school ? school.name : null,
          notes: value.notes || null,
          subtotal_cents: subtotal,
          tax_cents: booking.tax_cents || 0,
          // Legacy column: customer fee on old bookings, platform
          // 5% share on new bookings (see platform_cents migration).
          platform_fee_cents: split.platformCents,
          platform_cents: split.platformCents,
          total_cents: booking.total_cents,
          provider_cents: split.providerCents,
          province_cents: adminCents,
          booking_status: "completed",
        };
    // Retry without newer columns before those migrations run.
    const { platform_cents: _pc, ...recordNoPlatform } = recordBody;
    const { platform_fee_cents: _pf, platform_cents: _pc2, ...recordNoFee } = recordBody;
    const { completion_school_id: _rsid, completion_school_name: _rsname,
      ...recordNoSchool } = recordBody;
    const { completion_school_id: _rsid2, completion_school_name: _rsname2,
      ...recordCore } = recordNoFee;
    let inserted = null, recordErr = null;
    for (const body of [recordBody, recordNoPlatform, recordNoFee, recordNoSchool, recordCore]) {
      try {
        inserted = await db("service_records?on_conflict=booking_id", {
          method: "POST",
          prefer: "resolution=merge-duplicates,return=representation",
          body,
        });
        recordErr = null; break;
      } catch (e) { recordErr = e; }
    }
    if (recordErr) throw recordErr;
    recordId = (Array.isArray(inserted) ? inserted[0] : inserted)?.id || null;
  } catch (e) { console.warn("service record insert skipped:", e.message); }

  if (booking.candidate_email)
    await sendEmail({ to: booking.candidate_email,
      ...completionEmail({ booking, value }) });
  // Private school/company + platform-admin notice: which school the
  // flight review was submitted under, with the TC reference number.
  // TC does not report results back to the school, so the company
  // (e.g. Precision RPAS Thermal Ltd, Stren Aviation Services) and the
  // admin each get this record. Never sent to the candidate/provider.
  if (school && value.tc) {
    const notice = schoolCompletionEmail({ booking, value, school });
    const recipients = [...new Set(
      [...schoolNotifyEmails(school), adminEmail()]
        .filter(Boolean).map((e) => String(e).toLowerCase()))];
    for (const to of recipients)
      await sendEmail({ to, ...notice });
  }
  // Provider completion releases the payout immediately.
  const release = await releaseNow(payout, user.id);
  return res.status(200).json({ ok: true, on_behalf: onBehalf,
    payout_id: payout?.id || null,
    record_id: recordId,
    payout_release: release });
}

async function confirmOrDispute(req, res, user, body) {
  const [booking] = await db(`bookings?id=eq.${body.booking_id}&select=*`);
  if (!booking) return res.status(404).json({ error: "booking_not_found" });
  const mine = booking.candidate_id === user.id ||
    (!booking.candidate_id && booking.candidate_email &&
      booking.candidate_email.toLowerCase() === (user.email || "").toLowerCase());
  if (!mine) return res.status(403).json({ error: "candidate_only" });
  if (body.action === "confirm") {
    if (booking.status !== "completed" || !booking.completion_result ||
        ((await bookingRequiresTc(booking)) && !booking.tc_reference_number))
      return bad(res, "completion_details_missing");
    await db(`bookings?id=eq.${booking.id}`, {
      method: "PATCH", body: { candidate_confirmed: true } });
    // Confirm must also heal a missing payout row, not just flag ready.
    const payout = await ensurePayout(booking, booking.provider_user_id);
    const release = await releaseNow(payout, user.id);
    return res.status(200).json({ ok: true, payout_ready: true,
      payout_id: payout?.id || null, payout_release: release });
  }
  const reason = String(body.reason || "").trim().slice(0, 1000);
  if (!reason) return bad(res, "dispute_reason_required");
  if (!["scheduled", "completed"].includes(booking.status))
    return bad(res, "booking_not_disputable");
  const [payout] = await db(`payouts?booking_id=eq.${booking.id}&select=status`);
  // Disputes stay open even if payout already released: flagging it
  // brings the platform admin in for a manual reversal/refund rather
  // than leaving the client with no path.
  const disputed = await db(
    `bookings?id=eq.${booking.id}&status=in.(scheduled,completed)`, {
    method: "PATCH", prefer: "return=representation",
    body: { status: "disputed", dispute_reason: reason,
      dispute_resolution: null, dispute_resolved_at: null } });
  if (!disputed?.length) return bad(res, "booking_not_disputable");
  // Alert platform admin + confirm to candidate + notify reviewer.
  const disputeKey = `candidate_dispute_${booking.id}_${Buffer.from(reason).toString("base64url").slice(0, 40)}`;
  await sendEmail({ to: adminEmail(), idempotencyKey: `${disputeKey}_admin`, ...disputeAlertEmail({
    booking, reason, source: "candidate", payoutStatus: payout?.status }) });
  if (booking.candidate_email)
    await sendEmail({ to: booking.candidate_email,
      idempotencyKey: `${disputeKey}_candidate`,
      ...disputeCandidateEmail({ booking, reason }) });
  try {
    if (booking.provider_user_id) {
      const [pp] = await db(`profiles?id=eq.${booking.provider_user_id}&select=email`);
      if (pp?.email) await sendEmail({ to: pp.email,
        ...disputeAlertEmail({ booking, reason, source: "candidate",
          payoutStatus: payout?.status }) });
    }
  } catch (e) { console.warn("dispute provider alert skipped:", e.message); }
  return res.status(200).json({ ok: true, admin_alerted: true });
}

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  if (!user) return res.status(401).json({ error: "sign_in_required" });
  const body = req.body || {};
  if (!body.booking_id ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.booking_id))
    return bad(res, "booking_id_required");
  try {
    if (body.action === "complete") return await complete(req, res, user, body);
    if (["confirm", "dispute"].includes(body.action))
      return await confirmOrDispute(req, res, user, body);
    return bad(res, "unknown_action");
  } catch (e) {
    console.error(e);
    const missingColumn = /completion_|column/.test(String(e.message));
    return res.status(500).json({ error: missingColumn
      ? "completion_columns_missing_run_migration" : "complete_failed" });
  }
}
