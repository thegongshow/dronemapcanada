// Provider drone-rental add-on (2026-12-20). Folded into
// /api/claim-provider as rent_* actions — Vercel functions are 12/12.
// A rental is only ever an add-on to a training / flight-review
// booking, used in person with the registered owner present. It is
// never a standalone or take-home rental.
import { db } from "./_lib.js";
import { logAudit } from "./_audit.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clean = (v, n) => String(v ?? "").trim().slice(0, n);
const isMissing = (e) =>
  /relation .* does not exist|42P01|PGRST205|Could not find the table|drone_rental_/i
    .test(e?.message || "");
const installing = (res) => res.status(503).json({
  error: "migration_pending", installing: true,
  message: "Drone rentals are being installed — please try again shortly.",
});
const COLS = "id,user_id,display_name,city,province,verified,suspended," +
  "drone_rental_enabled,drone_rental_type,drone_rental_price_cents," +
  "drone_rental_unit,drone_rental_notes";

export function rentalOf(r) {
  if (!r) return null;
  return {
    providerId: r.id, providerName: r.display_name || "",
    city: r.city || "", province: r.province || "",
    enabled: !!r.drone_rental_enabled,
    type: r.drone_rental_type || "",
    priceCents: r.drone_rental_price_cents || 0,
    unit: r.drone_rental_unit === "hour" ? "hour" : "flat_booking",
    notes: r.drone_rental_notes || "",
  };
}
export const rentalEligibleService = (s) => {
  const key = String(s?.offering_key || "");
  if (key === "roc-a" || s?.service_type === "roc_a_exam") return false;
  return ["flight_review", "prep_session", "training"].includes(s?.service_type) ||
    ["adv-review", "l1-review", "adv-prep", "l1-prep", "sfoc-prep"].includes(key);
};
export function rentalChargeCents(rental, durationMin) {
  if (!rental?.enabled || !(rental.priceCents > 0)) return 0;
  if (rental.unit !== "hour") return rental.priceCents;
  return rental.priceCents * Math.max(1, Math.ceil((durationMin || 60) / 60));
}

async function scopeOf(user) {
  const [me] = await db(
    `profiles?id=eq.${user.id}&select=role,email,province_admin_code`);
  const codes = new Set();
  if (me?.province_admin_code) codes.add(me.province_admin_code);
  const rows = await db(`provinces?admin_user_id=eq.${user.id}&select=code`)
    .catch(() => []);
  (rows || []).forEach((r) => codes.add(r.code));
  return { me, isAdmin: me?.role === "platform_admin", codes: [...codes] };
}
async function myProvider(userId) {
  const [row] = await db(`provider_profiles?user_id=eq.${userId}&select=${COLS}`);
  return row || null;
}

export async function handleRentals(req, res, user) {
  const action = req.body?.action;
  try {
    if (action === "rent_public") {
      const pid = clean(req.body?.provider_id, 40);
      if (!UUID.test(pid)) return res.status(400).json({ error: "provider_required" });
      try {
        const [row] = await db(`provider_profiles?id=eq.${pid}&select=${COLS}`);
        const rental = rentalOf(row);
        return res.status(200).json({
          rental: rental?.enabled && row.verified && !row.suspended ? rental : null });
      } catch (e) {
        if (isMissing(e)) return res.status(200).json({ rental: null, installing: true });
        throw e;
      }
    }
    if (!user?.id) return res.status(401).json({ error: "sign_in_required" });

    if (action === "rent_mine") {
      const prov = await myProvider(user.id);
      return res.status(200).json({ rental: rentalOf(prov), provider: prov ? { id: prov.id } : null });
    }

    if (action === "rent_save") {
      const scope = await scopeOf(user);
      let prov = null;
      const pid = clean(req.body?.provider_id, 40);
      if (scope.isAdmin && UUID.test(pid)) {
        [prov] = await db(`provider_profiles?id=eq.${pid}&select=${COLS}`);
      } else prov = await myProvider(user.id);
      if (!prov) return res.status(404).json({ error: "provider_not_found" });
      const enabled = !!req.body?.enabled;
      const type = clean(req.body?.type, 160);
      const priceCents = Math.round(Number(req.body?.price_cents) || 0);
      const unit = req.body?.unit === "hour" ? "hour" : "flat_booking";
      const notes = clean(req.body?.notes, 1000);
      if (enabled && !type)
        return res.status(400).json({ error: "drone_type_required",
          message: "Enter the drone make and model pilots would rent." });
      if (enabled && !(priceCents > 0 && priceCents <= 10000000))
        return res.status(400).json({ error: "rental_price_required",
          message: "Enter your own drone rental price." });
      const [saved] = await db(`provider_profiles?id=eq.${prov.id}`, {
        method: "PATCH", prefer: "return=representation",
        body: {
          drone_rental_enabled: enabled,
          drone_rental_type: type || null,
          drone_rental_price_cents: priceCents || null,
          drone_rental_unit: unit,
          drone_rental_notes: notes || null,
        },
      });
      await logAudit({ user, province: prov.province,
        action: "drone_rental_save",
        target: `${prov.display_name || ""} — ${enabled ? type : "off"}` });
      return res.status(200).json({ ok: true, rental: rentalOf(saved) });
    }

    if (action === "rent_admin_list") {
      const scope = await scopeOf(user);
      if (!scope.isAdmin && !scope.codes.length)
        return res.status(403).json({ error: "admin_only" });
      const rows = await db(
        `provider_profiles?drone_rental_enabled=eq.true&select=${COLS}&order=display_name&limit=1000`);
      const list = (rows || [])
        .filter((r) => scope.isAdmin || scope.codes.includes(r.province))
        .map(rentalOf);
      return res.status(200).json({ rentals: list });
    }
    return res.status(400).json({ error: "unknown_action" });
  } catch (e) {
    if (isMissing(e)) return installing(res);
    console.error("rentals failed", e);
    return res.status(500).json({ error: "rentals_failed",
      message: "Drone rental settings couldn't be loaded. Please try again." });
  }
}
