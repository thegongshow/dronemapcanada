// Review submit/list via service role. Direct browser insert broke:
// it selected non-existent columns (display_name,city) and the error
// was masked as "screened", so nothing reached Admin. Server-side
// also tolerates live schema drift (body vs comment, candidate_name).
import { db, env } from "./_lib.js";
import { verifyReviewToken } from "./_email.js";
import { logAudit } from "./_audit.js";

const UUID = /^[0-9a-f-]{36}$/i;
const PHOTO_BUCKET = "review-photos";

// Public display name: first name + last initial only ("Robin B.").
export function shortName(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "";
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

function storageHeaders(extra = {}) {
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  return { apikey: key, Authorization: `Bearer ${key}`, ...extra };
}

async function uploadReviewPhoto(dataUrl, userId) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/
    .exec(String(dataUrl || ""));
  if (!m) throw Object.assign(new Error("Please choose a JPG, PNG or WebP photo."),
    { status: 400 });
  const bytes = Buffer.from(m[2], "base64");
  if (bytes.length > 3 * 1024 * 1024)
    throw Object.assign(new Error("That photo is too large — please choose one under 3 MB."),
      { status: 400 });
  const magicOk =
    (m[1] === "image/jpeg" && bytes[0] === 0xff && bytes[1] === 0xd8) ||
    (m[1] === "image/png" && bytes[0] === 0x89 && bytes[1] === 0x50) ||
    (m[1] === "image/webp" && bytes.toString("ascii", 0, 4) === "RIFF");
  if (!magicOk) throw Object.assign(new Error("That photo couldn't be read. Please try another."),
    { status: 400 });
  // Public bucket (approved review photos are public), created on first use.
  await fetch(`${env("SUPABASE_URL")}/storage/v1/bucket`, {
    method: "POST",
    headers: storageHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ id: PHOTO_BUCKET, name: PHOTO_BUCKET, public: true,
      file_size_limit: 3000000,
      allowed_mime_types: ["image/jpeg", "image/png", "image/webp"] }),
  }).catch(() => {});
  const ext = m[1] === "image/png" ? "png" : m[1] === "image/webp" ? "webp" : "jpg";
  const path = `${userId}/${crypto.randomUUID()}.${ext}`;
  const up = await fetch(
    `${env("SUPABASE_URL")}/storage/v1/object/${PHOTO_BUCKET}/${path}`, {
      method: "POST",
      headers: storageHeaders({ "Content-Type": m[1], "x-upsert": "true" }),
      body: bytes,
    });
  if (!up.ok) throw new Error(`review photo upload: ${up.status}`);
  return `${env("SUPABASE_URL")}/storage/v1/object/public/${PHOTO_BUCKET}/${path}`;
}

async function deleteReviewPhoto(photoUrl) {
  const marker = `/storage/v1/object/public/${PHOTO_BUCKET}/`;
  const i = String(photoUrl || "").indexOf(marker);
  if (i < 0) return;
  await fetch(`${env("SUPABASE_URL")}/storage/v1/object/${PHOTO_BUCKET}/` +
    String(photoUrl).slice(i + marker.length),
    { method: "DELETE", headers: storageHeaders() }).catch(() => {});
}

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
  let photoUrl = null;
  if (req.body?.photo_data_url) {
    try { photoUrl = await uploadReviewPhoto(req.body.photo_data_url, user.id); }
    catch (e) { return res.status(e.status || 500).json({ error: "photo_failed",
      message: e.status ? e.message
        : "Your photo could not be uploaded — please try again." }); }
  }
  const review = await insertReview({
    booking_id: booking.id,
    service_id: booking.service_id || null,
    provider_id: booking.provider_id || null,
    provider_user_id: booking.provider_user_id || null,
    candidate_id: user.id,
    candidate_name: booking.candidate_name || user.user_metadata?.display_name || "",
    rating, province: booking.province || null,
    status: "pending", comment: comment || null, photo_url: photoUrl,
  });
  if (photoUrl && !review.photo_url) {
    // photo_url column missing (migration not run): don't silently lose it.
    await db(`reviews?id=eq.${review.id}`, { method: "DELETE" }).catch(() => {});
    await deleteReviewPhoto(photoUrl);
    return res.status(501).json({ error: "photo_not_enabled",
      message: "Review photos aren't switched on yet — please submit without a photo." });
  }
  review.candidate_name = shortName(review.candidate_name);
  return res.status(200).json({ ok: true, review });
}

// Review via signed email link (guests included, no account needed).
// Same screening: always inserted as pending for admin approval.
export async function submitReviewByLink(req, res) {
  const bookingId = req.body?.booking_id || "";
  const rating = Math.round(Number(req.body?.rating));
  const comment = String(req.body?.comment || "").trim().slice(0, 2000);
  if (!UUID.test(bookingId) || !(rating >= 1 && rating <= 5))
    return res.status(400).json({ error: "invalid_review",
      message: "Pick a star rating and try again." });
  const [booking] = await db(`bookings?id=eq.${bookingId}&select=*`);
  if (!booking || !verifyReviewToken(booking, req.body?.exp, req.body?.token))
    return res.status(403).json({ error: "invalid_link",
      message: "This review link is invalid or has expired. Please contact Drone Map Canada support." });
  if (booking.status !== "completed")
    return res.status(400).json({ error: "not_completed",
      message: "Reviews open after the session is completed." });
  const existing = await db(`reviews?booking_id=eq.${bookingId}&select=id,status`);
  if (existing?.length) return res.status(409).json({ error: "already_reviewed",
    message: "You have already reviewed this session. Thank you!" });
  const review = await insertReview({
    booking_id: booking.id, service_id: booking.service_id || null,
    provider_id: booking.provider_id || null,
    provider_user_id: booking.provider_user_id || null,
    candidate_id: booking.candidate_id || null,
    candidate_name: booking.candidate_name || "",
    rating, province: booking.province || null,
    status: "pending", comment: comment || null, photo_url: null,
  });
  return res.status(200).json({ ok: true,
    review: { id: review.id, status: "pending" } });
}

export async function listReviews(req, res, user) {
  const cols = "id,booking_id,service_id,provider_id,provider_user_id," +
    "candidate_id,candidate_name,rating,comment,body,photo_url,province," +
    "status,moderated_by,moderated_at,created_at";
  let rows;
  try { rows = await db(`reviews?select=${cols}&order=created_at.desc`) || []; }
  catch { rows = await db(
    `reviews?select=${cols.replace(",body", "")}&order=created_at.desc`) || []; }
  const pub = (r) => ({ id:r.id, provider_id:r.provider_id, service_id:r.service_id||null,
    candidate_name: shortName(r.candidate_name), rating:r.rating, comment:r.comment,
    photo_url:r.photo_url||null, province:r.province||null, status:r.status,
    created_at:r.created_at });
  if (!user) return res.status(200).json({
    reviews: rows.filter((r) => (r.status || "pending") === "approved").map(pub) });
  const [me] = await db(`profiles?id=eq.${user.id}&select=role,province_admin_code`);
  const isAdmin = me?.role === "platform_admin";
  const prov = me?.province_admin_code || null;
  const visible = rows.filter((r) =>
    isAdmin || (r.status || "pending") === "approved" ||
    r.candidate_id === user.id || (prov && r.province === prov));
  const adminPub = (r) => ({ ...pub(r), booking_id: r.booking_id || null,
    provider_user_id: r.provider_user_id || null,
    candidate_id: r.candidate_id || null,
    candidate_name: r.candidate_name || "",
    moderated_by: r.moderated_by || null,
    moderated_at: r.moderated_at || null });
  return res.status(200).json({ reviews: isAdmin ? visible.map(adminPub) : visible.map(pub) });
}

// Platform admin may permanently remove any review (any provider,
// any status), including its photo.
export async function deleteReview(req, res, user) {
  const [me] = await db(`profiles?id=eq.${user.id}&select=role`);
  if (me?.role !== "platform_admin")
    return res.status(403).json({ error: "admin_only",
      message: "Only the platform admin can remove reviews." });
  const id = req.body?.review_id || "";
  if (!UUID.test(id)) return res.status(400).json({ error: "invalid_review" });
  const [review] = await db(`reviews?id=eq.${id}&select=id,photo_url`);
  if (!review) return res.status(404).json({ error: "review_not_found",
    message: "That review could not be found." });
  await db(`reviews?id=eq.${id}`, { method: "DELETE" });
  await deleteReviewPhoto(review.photo_url);
  await logAudit({user,action:"delete_review",target:id});
  return res.status(200).json({ ok: true });
}
