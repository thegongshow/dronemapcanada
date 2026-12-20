// Privacy-safe aggregate analytics (2026-12-20).
// Stores only allowlisted event names + coarse buckets. No user id,
// email, IP, user-agent, free text, exact location, or session id.
import { db, requireUser, isPlatformAdminEmail } from "./_lib.js";

export const ANALYTICS_EVENTS = new Set([
  "page_view", "map_pin_click", "provider_view", "service_view",
  "booking_started", "checkout_started", "booking_confirmed",
  "pilot_view", "pilot_quote_started", "pilot_quote_sent",
  "onboarding_started", "onboarding_step", "message_sent",
]);
const ROUTES = new Set(["home","provider","service","hire-pilot","pilot-profile",
  "faq","help","partnerships","city","province","booking","onboarding","other"]);
const PROVINCES = new Set(["BC","AB","SK","MB","ON","QC","NB","NS","PE","NL","YT","NT","NU",""]);
const clean = (v, set, fallback="") => set.has(String(v||"")) ? String(v||"") : fallback;

export function sanitizeAnalyticsEvent(body={}) {
  const event = String(body.event || "");
  if (!ANALYTICS_EVENTS.has(event)) return null;
  return {
    event,
    route_bucket: clean(body.route, ROUTES, "other"),
    province: clean(String(body.province||"").toUpperCase(), PROVINCES, ""),
    category: String(body.category || "").toLowerCase()
      .replace(/[^a-z0-9-]/g, "").slice(0, 40),
    language: body.language === "fr" ? "fr" : "en",
  };
}

export async function handleAnalytics(req, res) {
  const action = req.body?.action;
  if (action === "analytics_event") {
    const row = sanitizeAnalyticsEvent(req.body);
    if (!row) return res.status(400).json({ error: "bad_event" });
    try {
      await db("analytics_events", { method: "POST", body: row });
      return res.status(202).json({ ok: true });
    } catch {
      // Analytics must never break the product; migration may be pending.
      return res.status(202).json({ ok: true, installing: true });
    }
  }
  if (action === "admin_analytics_funnel") {
    const user = await requireUser(req);
    if (!user || !isPlatformAdminEmail(user.email))
      return res.status(403).json({ error: "admin_only" });
    const since = new Date(Date.now() - 30*864e5).toISOString();
    try {
      const rows = await db(
        `analytics_events?select=event,route_bucket,province,language,created_at` +
        `&created_at=gte.${encodeURIComponent(since)}&limit=10000`);
      const counts = {};
      for (const r of rows || []) counts[r.event] = (counts[r.event]||0)+1;
      const pct = (a,b) => b ? Math.round(1000*a/b)/10 : null;
      return res.status(200).json({ ok:true, days:30, counts,
        funnel:{
          provider_to_service_pct:pct(counts.service_view||0, counts.provider_view||0),
          service_to_checkout_pct:pct(counts.checkout_started||0, counts.service_view||0),
          checkout_to_confirmed_pct:pct(counts.booking_confirmed||0, counts.checkout_started||0),
          pilot_to_quote_pct:pct(counts.pilot_quote_sent||0, counts.pilot_view||0),
        }});
    } catch {
      return res.status(200).json({ ok:true, installing:true, counts:{}, funnel:{} });
    }
  }
  return res.status(400).json({ error: "bad_action" });
}
