// Guest-checkout bot protection: Cloudflare Turnstile when configured,
// otherwise honeypot + minimum form time + rate limits. Customer-first:
// never block a signed-in customer with a CAPTCHA, and keep the fallback
// invisible so legitimate guests see no extra step.
import { db, env } from "./_lib.js";

const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_IP = 10;
const MAX_PER_EMAIL = 5;
const hits = new Map(); // ip -> [timestamps] (per warm instance)

export const turnstileSiteKey = () => env("TURNSTILE_SITE_KEY") || "";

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

async function verifyTurnstile(req, token) {
  const secret = env("TURNSTILE_SECRET_KEY");
  if (!secret) return true; // not configured: honeypot/rate-limit fallback
  if (!token) return false;
  try {
    const body = new URLSearchParams({ secret, response: String(token) });
    const ip = clientIp(req);
    if (ip !== "unknown") body.set("remoteip", ip);
    const r = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      { method: "POST", body, signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => null);
    return Boolean(j?.success);
  } catch (e) {
    // A Turnstile outage must not strand paying customers; the honeypot,
    // timing and rate limits below still apply.
    console.error("turnstile verify failed open", e);
    return true;
  }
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
  if (started && Date.now() - started < 1200)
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
