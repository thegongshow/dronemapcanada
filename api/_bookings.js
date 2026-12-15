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
