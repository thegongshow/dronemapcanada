// Guest-checkout bot protection: Cloudflare Turnstile when configured,
// otherwise honeypot + minimum form time + rate limits. Customer-first:
// never block a signed-in customer with a CAPTCHA, and keep the fallback
// invisible so legitimate guests see no extra step.
import { db, env } from "./_lib.js";

const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_IP = 10;
const MAX_PER_EMAIL = 5;
const hits = new Map(); // ip -> [timestamps] (per warm instance)

export const turnstileConfigured = () =>
  Boolean(env("TURNSTILE_SITE_KEY") && env("TURNSTILE_SECRET_KEY"));
export const turnstileSiteKey = () =>
  turnstileConfigured() ? env("TURNSTILE_SITE_KEY") : "";

function clientIp(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || String(req.headers["x-real-ip"] || "unknown");
}

function ipRateLimited(req) {
  const now = Date.now();
  const ip = clientIp(req);
  const recent = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) { // bound memory on a long-lived instance
    for (const [k, v] of hits)
      if (!v.some((t) => now - t < WINDOW_MS)) hits.delete(k);
  }
  return recent.length > MAX_PER_IP;
}

async function verifyTurnstile(req, token, expectedAction = "guest_checkout") {
  const secret = env("TURNSTILE_SECRET_KEY");
  const siteKey = env("TURNSTILE_SITE_KEY");
  if (!secret && !siteKey) return true; // fallback: honeypot/rate limits
  if (!secret || !siteKey) {
    // Half-configured Turnstile is an operator error. Fail closed for
    // guest checkout rather than silently claiming bot protection.
    console.error("turnstile half-configured: set site and secret keys together");
    return false;
  }
  if (!token) return false;
  try {
    const body = new URLSearchParams({ secret, response: String(token) });
    const ip = clientIp(req);
    if (ip !== "unknown") body.set("remoteip", ip);
    const r = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      { method: "POST", body, signal: AbortSignal.timeout(10000) });
    if (r.status >= 500) {
      console.error("turnstile verify unavailable", r.status);
      return true; // Cloudflare outage: honeypot/timing/rate limits remain
    }
    const j = await r.json().catch(() => null);
    if (!j?.success) return false;
    const host = String(j.hostname || "").toLowerCase();
    if (host && !["dronemapcanada.ca", "www.dronemapcanada.ca",
      "dronemapcanada.vercel.app"].includes(host)) return false;
    if (j.action && j.action !== expectedAction) return false;
    return true;
  } catch (e) {
    // Network/timeout only: do not strand paying customers during a
    // Cloudflare outage; invalid tokens above still fail closed.
    console.error("turnstile verify failed open", e);
    return true;
  }
}

// Signed-in checkout: no CAPTCHA, but the same IP/email rate limits.
export async function signedInBotCheck(req, { email } = {}) {
  if (ipRateLimited(req))
    return { status: 429, error: "rate_limited",
      message: "Too many booking attempts. Please wait a few minutes and try again." };
  if (email) {
    try {
      const since = new Date(Date.now() - WINDOW_MS).toISOString();
      const rows = await db(
        `bookings?candidate_email=eq.${encodeURIComponent(email)}` +
        `&status=eq.pending_payment&created_at=gte.${encodeURIComponent(since)}` +
        `&select=id&limit=${MAX_PER_EMAIL + 1}`);
      if (Array.isArray(rows) && rows.length >= MAX_PER_EMAIL)
        return { status: 429, error: "rate_limited",
          message: "Too many booking attempts. Please wait a few minutes and try again." };
    } catch (e) { console.warn("signed-in rate-limit lookup skipped", e.message); }
  }
  return null;
}

// Returns null when the guest checkout may proceed, or {status,error,message}.
export async function guestBotCheck(req, { email } = {}) {
  const body = req.body || {};
  // Honeypot: a field real customers never see or fill.
  if (String(body.company_website || "").trim())
    return { status: 400, error: "bot_check_failed",
      message: "We couldn't verify this booking request. Please try again." };
  // Bots submit instantly; a person needs a moment to pick date/time.
  const started = Number(body.form_started_at || 0);
  if (!started || Date.now() - started < 1200 ||
      started - Date.now() > 5 * 60 * 1000)
    return { status: 400, error: "bot_check_failed",
      message: "We couldn't verify this booking request. Please try again." };
  if (!(await verifyTurnstile(req, body.turnstile_token)))
    return { status: 400, error: "bot_check_failed",
      message: "Please complete the verification check and try again." };
  if (ipRateLimited(req))
    return { status: 429, error: "rate_limited",
      message: "Too many booking attempts. Please wait a few minutes and try again." };
  // Durable per-email limit across instances: repeated pending guest
  // bookings for one address in the window look like card testing/abuse.
  if (email) {
    try {
      const since = new Date(Date.now() - WINDOW_MS).toISOString();
      const rows = await db(
        `bookings?candidate_email=eq.${encodeURIComponent(email)}` +
        `&status=eq.pending_payment&created_at=gte.${encodeURIComponent(since)}` +
        `&select=id&limit=${MAX_PER_EMAIL + 1}`);
      if (Array.isArray(rows) && rows.length >= MAX_PER_EMAIL)
        return { status: 429, error: "rate_limited",
          message: "Too many booking attempts. Please wait a few minutes and try again." };
    } catch (e) { console.warn("guest rate-limit lookup skipped", e.message); }
  }
  return null;
}

// Hire a Pilot direct-contact messages: guests get honeypot + timing +
// Turnstile (action pilot_contact); signed-in customers skip CAPTCHA.
// The pilot inquiry table also enforces a durable per-email hourly cap.
export async function pilotContactBotCheck(req, { signedIn = false } = {}) {
  const body = req.body || {};
  if (String(body.website || body.company_website || "").trim())
    return { status: 400, error: "bot_check_failed", honeypot: true,
      message: "We couldn't verify this message. Please try again." };
  if (!signedIn) {
    const started = Number(body.form_started_at || 0);
    if (!started || Date.now() - started < 1200 ||
        started - Date.now() > 5 * 60 * 1000)
      return { status: 400, error: "bot_check_failed",
        message: "We couldn't verify this message. Please try again." };
    if (!(await verifyTurnstile(req, body.turnstile_token, "pilot_contact")))
      return { status: 400, error: "bot_check_failed",
        message: "Please complete the verification check and try again." };
  }
  if (ipRateLimited(req))
    return { status: 429, error: "rate_limited",
      message: "Too many messages. Please wait a few minutes and try again." };
  return null;
}
