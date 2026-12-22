// Shared helpers for Drone Map Canada serverless functions (Vercel).
// No secrets in code — everything comes from environment variables.
// See .env.example. Until env vars are set, handlers return 501.

export function env(name) {
  return process.env[name] || "";
}

export function configured() {
  return Boolean(
    env("SUPABASE_URL") &&
    env("SUPABASE_SERVICE_ROLE_KEY") &&
    env("STRIPE_SECRET_KEY")
  );
}

export function notConfigured(res) {
  return res.status(501).json({
    error: "not_configured",
    message: "Backend not configured yet. Set env vars per .env.example.",
  });
}

// Minimal Supabase REST client using the service-role key (server only).
export async function db(path, { method = "GET", body, prefer } = {}) {
  const r = await fetch(`${env("SUPABASE_URL")}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: env("SUPABASE_SERVICE_ROLE_KEY"),
      Authorization: `Bearer ${env("SUPABASE_SERVICE_ROLE_KEY")}`,
      "Content-Type": "application/json",
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) throw new Error(`supabase ${method} ${path}: ${r.status} ${text}`);
  return data;
}

// Verify a Supabase user JWT from the Authorization header; returns user or null.
export async function requireUser(req) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const r = await fetch(`${env("SUPABASE_URL")}/auth/v1/user`, {
    // apikey only identifies the project; fall back to the service-role
    // key so a missing/rotated anon-key env var can't break auth.
    headers: { apikey: env("SUPABASE_ANON_KEY") || env("SUPABASE_SERVICE_ROLE_KEY"),
      Authorization: `Bearer ${token}` },
  });
  if (!r.ok) return null;
  return r.json();
}

// Minimal Stripe API client (form-encoded), no SDK dependency.
export async function stripe(path, params = {}, { idempotencyKey } = {}) {
  const form = new URLSearchParams();
  const add = (k, v) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) v.forEach((item, i) => add(`${k}[${i}]`, item));
    else if (typeof v === "object")
      Object.entries(v).forEach(([kk, vv]) => add(`${k}[${kk}]`, vv));
    else form.append(k, String(v));
  };
  Object.entries(params).forEach(([k, v]) => add(k, v));
  const r = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env("STRIPE_SECRET_KEY")}`,
      "Content-Type": "application/x-www-form-urlencoded",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: form.toString(),
    signal: AbortSignal.timeout(20000),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(`stripe ${path}: ${data?.error?.message || r.status}` +
    (data?.error?.code ? ` [${data.error.code}]` : "") +
    (data?.error?.param ? ` (param: ${data.error.param})` : ""));
  return data;
}

// Stripe API v2 client (JSON bodies; Stripe-Version header required).
// Used for Accounts v2 / Account Links v2 — new Connect platforms can no
// longer create v1 Express accounts. Version pinned to a GA release that
// supports the recipient configuration; override via env if Stripe moves it.
export const STRIPE_V2_VERSION =
  env("STRIPE_API_VERSION_V2") || "2025-12-15.clover";

export async function stripeV2(path, body, { method = "POST", idempotencyKey } = {}) {
  const r = await fetch(`https://api.stripe.com/v2/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env("STRIPE_SECRET_KEY")}`,
      "Content-Type": "application/json",
      "Stripe-Version": STRIPE_V2_VERSION,
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await r.json().catch(() => null);
  if (!r.ok) {
    // v2 errors: { error: { code, message } } (older previews: flat).
    const err = data?.error || data || {};
    throw new Error(`stripe v2 ${path}: ${err.message || r.status}` +
      (err.code ? ` [${err.code}]` : ""));
  }
  return data;
}

// GET variant; include fields use bracket-indexed query params in v2.
export async function stripeV2Get(path, include = []) {
  const qs = include.map((v, i) => `include[${i}]=${encodeURIComponent(v)}`).join("&");
  return stripeV2(qs ? `${path}?${qs}` : path, null, { method: "GET" });
}

// GET variant for retrieving Stripe objects (e.g. Checkout Sessions).
export async function stripeGet(path) {
  const r = await fetch(`https://api.stripe.com/v1/${path}`, {
    headers: { Authorization: `Bearer ${env("STRIPE_SECRET_KEY")}` },
  });
  const data = await r.json();
  if (!r.ok) throw new Error(`stripe GET ${path}: ${data?.error?.message || r.status}` +
    (data?.error?.code ? ` [${data.error.code}]` : ""));
  return data;
}

// Canonical public origin for every emailed / return link. The apex
// redirects to www, so an apex (or http, or trailing-slash) SITE_URL
// must not leak into invite, receipt, Stripe-return or logo URLs —
// canonicalize it here instead of relying on the env var being typed
// perfectly. A non-production SITE_URL (Vercel preview) is preserved.
export const siteUrl = () => {
  const raw = String(env("SITE_URL") || "").trim().replace(/\/+$/, "");
  if (!raw) return "https://www.dronemapcanada.ca";
  if (/^https?:\/\/(www\.)?dronemapcanada\.ca$/i.test(raw))
    return "https://www.dronemapcanada.ca";
  return raw;
};

// Flight reviews require the TC numbers; ROC-A / prep training don't.
// Prefer the service row's type; fall back to the booked title (seed
// catalogue bookings may have no matching services row).
export async function bookingRequiresTc(booking) {
  if (booking.service_id) {
    try {
      const [svc] = await db(
        `services?id=eq.${booking.service_id}&select=service_type,offering_key,title`);
      if (svc?.service_type) return svc.service_type === "flight_review";
      if (svc?.offering_key) return /review$/.test(svc.offering_key);
    } catch (e) { console.warn("service type lookup skipped:", e.message); }
  }
  const title = booking.service_title || "";
  return /flight review/i.test(title) && !/prep/i.test(title);
}

// Full platform-admin access is allowlisted to Robin's admin identity,
// the backup Google account, and Scott's Ontario desk identity
// (on@dronemapcanada.ca, granted by Robin 2026-12-16; the ON desk row
// and its Stripe stay authoritative). Everyone else (other province
// admins, desk viewers incl. Scott's personal login, providers) must
// never be (re)granted platform_admin by an invite, a stale
// role_invites row, or an old manual grant.
export const PLATFORM_ADMIN_EMAILS = new Set([
  "admin@dronemapcanada.ca",
  "dronemapcanada@gmail.com",
  "on@dronemapcanada.ca",
]);
export const isPlatformAdminEmail = (email) =>
  PLATFORM_ADMIN_EMAILS.has(String(email || "").trim().toLowerCase());

// Demote a non-allowlisted platform_admin back to provider (when they
// have a reviewer profile) or candidate, preserving province_admin_code
// so a desk viewer (e.g. Scott: provider + ON desk view) keeps exactly
// My Dashboard + Province desk. Also clears any pending platform-admin
// reservation so claim-invite cannot regrant it. Returns true if demoted.
export async function enforcePlatformAdminAllowlist(userId, email) {
  if (!userId || isPlatformAdminEmail(email)) return false;
  await db(`role_invites?email=eq.${encodeURIComponent(String(email).toLowerCase())}&role=eq.platform_admin`,
    { method: "DELETE" }).catch(() => {});
  const [profile] = await db(`profiles?id=eq.${userId}&select=role,province_admin_code`)
    .catch(() => []);
  if (profile?.role !== "platform_admin") return false;
  const [provider] = await db(
    `provider_profiles?user_id=eq.${userId}&select=id`).catch(() => []);
  await db(`profiles?id=eq.${userId}`, { method: "PATCH", body: {
    role: provider ? "provider" : "candidate",
    province_admin_code: profile.province_admin_code || null } });
  return true;
}
