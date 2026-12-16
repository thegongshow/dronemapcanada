// Provider profile photo upload/remove.
// The browser centre-crops + resizes to a 512px JPEG and sends a data URL;
// this endpoint verifies the signed-in user owns the provider profile (or is
// platform admin), stores the file in the public Supabase Storage bucket
// "provider-photos" (creating it on first use via the service role), and
// saves the public URL to provider_profiles.avatar_url. No manual bucket
// setup needed; see supabase/migrations/2026-12-15-provider-photos.sql for
// the equivalent SQL/policies.
import { env, db, requireUser } from "./_lib.js";

const BUCKET = "provider-photos";
const MAX_BYTES = 2_500_000; // client sends ~512px JPEG, far below this

function storageHeaders(extra = {}) {
  return {
    apikey: env("SUPABASE_SERVICE_ROLE_KEY"),
    Authorization: `Bearer ${env("SUPABASE_SERVICE_ROLE_KEY")}`,
    ...extra,
  };
}

async function ensureBucket() {
  const r = await fetch(`${env("SUPABASE_URL")}/storage/v1/bucket`, {
    method: "POST",
    headers: storageHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      id: BUCKET,
      name: BUCKET,
      public: true,
      file_size_limit: MAX_BYTES,
      allowed_mime_types: ["image/jpeg", "image/png", "image/webp"],
    }),
  });
  if (r.ok) return;
  const text = await r.text().catch(() => "");
  // Already exists is the normal path after first upload.
  if (/already exists|duplicate|BucketAlreadyExists/i.test(text)) return;
  throw new Error(`storage bucket: ${r.status} ${text.slice(0, 200)}`);
}

async function deleteObject(publicUrl, providerId) {
  const marker = `/storage/v1/object/public/${BUCKET}/`;
  const i = String(publicUrl || "").indexOf(marker);
  if (i < 0) return;
  const path = decodeURIComponent(String(publicUrl).slice(i + marker.length).split("?")[0]);
  // Only ever delete inside this provider's own folder.
  if (!path.startsWith(providerId + "/") || path.includes("..")) return;
  await fetch(`${env("SUPABASE_URL")}/storage/v1/object/${BUCKET}/${path}`, {
    method: "DELETE",
    headers: storageHeaders(),
  }).catch(() => {});
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "method_not_allowed" });
  if (!env("SUPABASE_URL") || !env("SUPABASE_SERVICE_ROLE_KEY"))
    return res.status(501).json({ error: "not_configured", message: "Photo storage isn't configured yet." });
  try {
    const user = await requireUser(req);
    if (!user) return res.status(401).json({ error: "sign_in_required", message: "Please sign in again." });
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const action = body.action || "upload";

    // Resolve the caller's provider profile; platform admin may pass
    // provider_id (their seeded profile may not be linked to their user yet).
    const profiles = await db(`profiles?id=eq.${user.id}&select=id,role`);
    const isAdmin = profiles?.[0]?.role === "platform_admin";
    let provider = null;
    if (isAdmin && body.provider_id) {
      const rows = await db(`provider_profiles?id=eq.${encodeURIComponent(body.provider_id)}&select=id,user_id,avatar_url`);
      provider = rows?.[0] || null;
    }
    if (!provider) {
      const rows = await db(`provider_profiles?user_id=eq.${user.id}&select=id,user_id,avatar_url`);
      provider = rows?.[0] || null;
    }
    if (!provider)
      return res.status(403).json({ error: "no_provider_profile", message: "No reviewer profile is linked to this account yet." });

    if (action === "remove") {
      await db(`provider_profiles?id=eq.${provider.id}`, {
        method: "PATCH", body: { avatar_url: null }, prefer: "return=minimal",
      });
      await deleteObject(provider.avatar_url, provider.id);
      return res.status(200).json({ ok: true, avatar_url: null });
    }

    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(body.data_url || ""));
    if (!m) return res.status(400).json({ error: "invalid_image", message: "Please choose a JPG, PNG or WebP photo." });
    const bytes = Buffer.from(m[2], "base64");
    if (!bytes.length || bytes.length > MAX_BYTES)
      return res.status(400).json({ error: "image_too_large", message: "That photo is too large — please choose a smaller one." });
    // Magic-byte check so a renamed non-image can't be stored/served.
    const okMagic =
      (m[1] === "image/jpeg" && bytes[0] === 0xff && bytes[1] === 0xd8) ||
      (m[1] === "image/png" && bytes[0] === 0x89 && bytes[1] === 0x50) ||
      (m[1] === "image/webp" && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP");
    if (!okMagic) return res.status(400).json({ error: "invalid_image", message: "That file doesn't look like a photo." });

    await ensureBucket();
    const ext = m[1] === "image/png" ? "png" : m[1] === "image/webp" ? "webp" : "jpg";
    const path = `${provider.id}/avatar-${Date.now()}.${ext}`;
    const up = await fetch(`${env("SUPABASE_URL")}/storage/v1/object/${BUCKET}/${path}`, {
      method: "POST",
      headers: storageHeaders({ "Content-Type": m[1], "x-upsert": "true", "cache-control": "31536000" }),
      body: bytes,
    });
    if (!up.ok) {
      const text = await up.text().catch(() => "");
      throw new Error(`storage upload: ${up.status} ${text.slice(0, 200)}`);
    }
    const avatarUrl = `${env("SUPABASE_URL")}/storage/v1/object/public/${BUCKET}/${path}`;
    await db(`provider_profiles?id=eq.${provider.id}`, {
      method: "PATCH", body: { avatar_url: avatarUrl }, prefer: "return=minimal",
    });
    if (provider.avatar_url && provider.avatar_url !== avatarUrl) await deleteObject(provider.avatar_url, provider.id);
    return res.status(200).json({ ok: true, avatar_url: avatarUrl });
  } catch (e) {
    console.error("provider-photo", e);
    return res.status(500).json({ error: "photo_failed", message: "Photo couldn't be saved. Please try again." });
  }
}
