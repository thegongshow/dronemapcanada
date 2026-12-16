// Review submit/list via service role. Direct browser insert broke:
// it selected non-existent columns (display_name,city) and the error
// was masked as "screened", so nothing reached Admin. Server-side
// also tolerates live schema drift (body vs comment, candidate_name).
import { db } from "./_lib.js";

const UUID = /^[0-9a-f-]{36}$/i;

async function insertReview(row) {
  const body = { ...row };
  for (let i = 0; i < 8; i++) {
    try {
      const [created] = await db("reviews", {
        method: "POST", body, prefer: "return=representation",
      });
      return created;
    } catch (e) {
      const m = String(e.message || "");
      const col = (m.match(/Could not find the '([^']+)' column/) ||
        m.match(/column "?([a-z_]+)"? (?:of relation "[^"]+" )?does not exist/))?.[1];
      if (!col || !(col in body)) throw e;
      if (col === "comment" && body.comment) body.body = body.comment;
      delete body[col];
    }
  }
  throw new Error("review insert failed");
}

export async function submitReview(req, res, user) {
  const bookingId = req.body?.booking_id || "";
  const rating = Math.round(Number(req.body?.rating));
  const comment = String(req.body?.comment || "").trim().slice(0, 2000);
  if (!UUID.test(bookingId) || !(rating >= 1 && rating <= 5))
    return res.status(400).json({ error: "invalid_review",
      message: "Pick a star rating and try again." });
  const [booking] = await db(`bookings?id=eq.${bookingId}&select=*`);
  if (!booking) return res.status(404).json({ error: "booking_not_found",
    message: "That booking could not be found." });
  const mine = booking.candidate_id === user.id ||
    (booking.candidate_email &&
      booking.candidate_email.toLowerCase() === user.email.toLowerCase());
  if (!mine) return res.status(403).json({ error: "not_your_booking",
    message: "You can only review your own completed booking." });
  if (booking.status !== "completed")
    return res.status(400).json({ error: "not_completed",
      message: "Reviews open after the session is completed." });
  const existing = await db(`reviews?booking_id=eq.${bookingId}&select=id,status`);
  if (existing?.length) return res.status(409).json({ error: "already_reviewed",
    message: "You have already reviewed this session.", review: existing[0] });
  const review = await insertReview({
    booking_id: booking.id,
    service_id: booking.service_id || null,
    provider_id: booking.provider_id || null,
    provider_user_id: booking.provider_user_id || null,
    candidate_id: user.id,
    candidate_name: booking.candidate_name || user.user_metadata?.display_name || "",
    rating, province: booking.province || null,
    status: "pending", comment: comment || null,
  });
  return res.status(200).json({ ok: true, review });
}

export async function listReviews(req, res, user) {
  const rows = await db("reviews?select=*&order=created_at.desc") || [];
  if (!user) return res.status(200).json({
    reviews: rows.filter((r) => (r.status || "pending") === "approved") });
  const [me] = await db(`profiles?id=eq.${user.id}&select=role,province_admin_code`);
  const isAdmin = me?.role === "platform_admin";
  const prov = me?.province_admin_code || null;
  const visible = rows.filter((r) =>
    isAdmin || (r.status || "pending") === "approved" ||
    r.candidate_id === user.id || (prov && r.province === prov));
  return res.status(200).json({ reviews: visible });
}
