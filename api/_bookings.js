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
import { configured, notConfigured, db, requireUser } from "./_lib.js";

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
    const provRows = await db(
      `provinces?or=(admin_user_id.eq.${user.id}` +
      (email ? `,admin_email.eq.${encodeURIComponent(email)}` : "") +
      `)&select=code`).catch(() => []);
    for (const r of provRows || []) if (CODE.test(r.code || "")) codes.add(r.code);
    // Only provincial/platform admins get province-wide visibility; a
    // stale reservation for a plain candidate must not leak bookings.
    const provinceCodes = (role === "province_admin" || isPlatform ||
      (provRows || []).length) ? [...codes] : [];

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
      provinceCodes.includes(p.province || p.province_code) ||
      bookingIds.has(p.booking_id));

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
// candidate, reviewer Studio, province desk, and platform views.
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
    return res.status(200).json({ cleared: ids.length, booking_ids: ids });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "clear_bookings_failed" });
  }
}
