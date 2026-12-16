// POST /api/release-payout
// Body: { payout_id }  — or {} with cron secret to release all pending.
// Auth: platform-admin Supabase JWT, or header x-cron-secret=<CRON_SECRET>
// Retry path for payouts that did not release immediately at completion
// (provider bank not linked yet, Stripe settling, etc.). Completed
// bookings release right away — there is no candidate-confirmation or
// dispute-window wait.
import { configured, notConfigured, env, db, requireUser } from "./_lib.js";
import { releaseOne } from "./_release.js";

async function authorize(req) {
  if (env("CRON_SECRET") && req.headers["x-cron-secret"] === env("CRON_SECRET"))
    return { id: null, cron: true };
  const user = await requireUser(req);
  if (!user) return null;
  const [profile] = await db(`profiles?id=eq.${user.id}&select=role`);
  return profile?.role === "platform_admin" ? user : null;
}

export default async function handler(req, res) {
  try {
    if (!configured()) return notConfigured(res);
    if (req.method !== "POST") return res.status(405).json({ error: "method" });

    const actor = await authorize(req);
    if (!actor) return res.status(403).json({ error: "platform_admin_only" });

    const { payout_id } = req.body || {};
    const payouts = payout_id
      ? await db(`payouts?id=eq.${payout_id}&status=in.(pending,held)&select=*`)
      : await db(`payouts?status=in.(pending,held)&select=*&limit=100`);
    if (payout_id && !payouts.length)
      return res.status(200).json({
        results: [{ payout_id, skipped: "payout_not_found_or_not_pending" }],
      });
    const results = [];
    for (const p of payouts) {
      try {
        results.push(await releaseOne(p, actor.id));
      } catch (e) {
        console.error("releaseOne failed", p.id, e);
        results.push({ payout_id: p.id, error: "release_failed",
          detail: e.message || String(e) });
      }
    }
    return res.status(200).json({ results });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "release_failed",
      detail: e.message || String(e),
      message: `Release failed: ${e.message || String(e)}` });
  }
}
