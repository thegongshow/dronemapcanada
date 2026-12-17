// POST /api/release-payout
// Body: { payout_id }  — or {} with cron secret to release all pending.
// Auth: platform-admin Supabase JWT, or header x-cron-secret=<CRON_SECRET>
// Retry path for payouts that did not release immediately at completion
// (provider bank not linked yet, Stripe settling, etc.). Completed
// bookings release right away — there is no candidate-confirmation or
// dispute-window wait.
import { configured, notConfigured, env, db, requireUser } from "./_lib.js";
import { releaseOne } from "./_release.js";
import { logAudit } from "./_audit.js";

async function authorize(req) {
  const secret = env("CRON_SECRET");
  const presented = req.headers["x-cron-secret"] ||
    (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (secret && presented === secret) return { id: null, cron: true };
  const user = await requireUser(req);
  if (!user) return null;
  const [profile] = await db(`profiles?id=eq.${user.id}&select=role`);
  return profile?.role === "platform_admin" ? user : null;
}

export default async function handler(req, res) {
  try {
    if (!configured()) return notConfigured(res);
    if (!["POST", "GET"].includes(req.method)) return res.status(405).json({ error: "method" });

    const actor = await authorize(req);
    if (!actor) return res.status(403).json({ error: "platform_admin_only" });

    const { payout_id } = req.body || {};
    if (payout_id && !/^[0-9a-f-]{36}$/i.test(payout_id))
      return res.status(400).json({ error: "invalid_payout_id" });
    // Retryable: pending/held/failed, plus legacy "paid" rows whose
    // province share was held (admin_transfer_id missing).
    const payouts = payout_id
      ? await db(`payouts?id=eq.${payout_id}&select=*`)
      : await db(`payouts?or=(status.in.(pending,held,failed),and(status.eq.paid,admin_transfer_id.is.null,admin_cents.gt.0))&select=*&limit=100`)
          .catch(() => db(`payouts?status=in.(pending,held,failed)&select=*&limit=100`));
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
    if(actor.id)await logAudit({user:actor,action:"release_payouts",target:payout_id||"all pending",details:results.length+" payout(s)"});
    return res.status(200).json({ results });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "release_failed",
      detail: e.message || String(e),
      message: `Release failed: ${e.message || String(e)}` });
  }
}
