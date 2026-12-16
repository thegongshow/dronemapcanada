// POST /api/claim-provider
// Auth: Supabase JWT. Links a provider profile to the signed-in user:
//  1. Already linked -> backfill services/bookings provider_user_id
//     (idempotent, no emails) so Studio/payouts always resolve.
//  2. Invited profile matching the user's email (admin-created,
//     user_id still null) -> claim it, promote candidate -> provider
//     (never downgrades an admin role), welcome + bank-link emails.
//  3. Platform admin with a seeded, unclaimed profile of their own
//     (Robin Bloch / Kelowna, or an exact display-name match) -> link
//     it so the admin's Provider Studio works; role stays
//     platform_admin. Only unclaimed profiles are ever taken, and a
//     name match must be unambiguous.
import { configured, notConfigured, db, requireUser } from "./_lib.js";
import { sendEmail, welcomeProviderEmail } from "./_email.js";
import { emailPayoutSetup } from "./_connect.js";
import { myBookings, adminClearBookings, adminReassignBooking } from "./_bookings.js";
import { deleteAccount } from "./_account.js";
import { submitReview, submitReviewByLink, listReviews, deleteReview } from "./_reviews.js";

// Seeded owner profile: claimable by the platform admin account(s).
const OWNER_EMAILS = ["therealrobinbloch@gmail.com", "admin@dronemapcanada.ca"];
const OWNER_PROVIDER_NAME = "Robin Bloch";

async function backfill(providerId, userId) {
  // Best-effort: a missing column must never block the claim itself.
  for (const table of ["services", "bookings"]) {
    try {
      await db(`${table}?provider_id=eq.${providerId}&provider_user_id=is.null`, {
        method: "PATCH",
        body: { provider_user_id: userId },
      });
    } catch (e) { console.warn(`${table} backfill skipped:`, e.message); }
  }
}

async function linkProfile(provider, user) {
  await db(`provider_profiles?id=eq.${provider.id}`, {
    method: "PATCH",
    body: { user_id: user.id, invited_email: null },
  });
  await backfill(provider.id, user.id);
}

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  // Public catalogue: anon RLS returns zero provider_profiles rows,
  // which forced the seed fallback (no profile photos). Serve explicit
  // public columns only via service role; never tax/invited email.
  if (req.body?.action === "public_catalog") {
    try {
      const baseCols = "id,user_id,display_name,city,province,lat,lng,bio,years_experience,verified,suspended,rating,review_count,avatar_url,credentials,languages,service_area,availability,pilot_certificate,roc_a_examiner,charge_taxes,tax_rates,created_at";
      // industry/reviewer start years: fall back gracefully until the
      // migration adding those columns has been run.
      let providers;
      try {
        providers = await db(`provider_profiles?select=${baseCols},industry_since_year,reviewer_since_year&order=created_at`);
      } catch {
        providers = await db(`provider_profiles?select=${baseCols}&order=created_at`);
      }
      const services = await db("services?select=*&order=created_at");
      return res.status(200).json({ providers, services });
    } catch (e) {
      console.error("public catalog failed", e);
      return res.status(500).json({ error: "catalog_failed" });
    }
  }

  if (req.body?.action === "submit_review_link") {
    try { return await submitReviewByLink(req, res); }
    catch (e) { console.error("review link submit failed", e);
      return res.status(500).json({ error: "review_failed",
        message: "Your review could not be submitted — please try again." }); }
  }
  if (req.body?.action === "list_reviews") {
    try { return await listReviews(req, res, await requireUser(req)); }
    catch (e) { console.error("list reviews failed", e);
      return res.status(500).json({ error: "reviews_failed" }); }
  }
  const user = await requireUser(req);
  if (!user?.email) return res.status(401).json({ error: "sign_in_required" });
  if (req.body?.action === "submit_review") {
    try { return await submitReview(req, res, user); }
    catch (e) { console.error("submit review failed", e);
      return res.status(500).json({ error: "review_failed",
        message: "Your review could not be submitted — please try again." }); }
  }
  if (req.body?.action === "delete_review") {
    try { return await deleteReview(req, res, user); }
    catch (e) { console.error("delete review failed", e);
      return res.status(500).json({ error: "review_delete_failed",
        message: "That review could not be removed — please try again." }); }
  }
  if (req.body?.action === "my_bookings") return myBookings(req, res);
  // Tax settings live behind the server: tax_number is not readable
  // through the public catalogue (column-level grants), so Studio
  // reads/writes its own via here. Platform admin may set any
  // provider's (admin add-provider flow).
  if (["provider_tax_get", "provider_tax_update"].includes(req.body?.action)) {
    try {
      const [me] = await db(`profiles?id=eq.${user.id}&select=role`);
      const isAdmin = me?.role === "platform_admin";
      const pid = /^[0-9a-f-]{36}$/i.test(req.body.provider_id || "")
        ? req.body.provider_id : null;
      const [prov] = pid
        ? await db(`provider_profiles?id=eq.${pid}&select=id,user_id,tax_number,charge_taxes,tax_rates`)
        : await db(`provider_profiles?user_id=eq.${user.id}&select=id,user_id,tax_number,charge_taxes,tax_rates`);
      if (!prov) return res.status(404).json({ error: "provider_not_found" });
      if (!isAdmin && prov.user_id !== user.id)
        return res.status(403).json({ error: "provider_only" });
      if (req.body.action === "provider_tax_get")
        return res.status(200).json({ tax_number: prov.tax_number || "",
          charge_taxes: !!prov.charge_taxes, tax_rates: prov.tax_rates || [] });
      const taxNumber = String(req.body.tax_number || "").trim().slice(0, 32);
      const chargeTaxes = !!req.body.charge_taxes;
      if (chargeTaxes && !taxNumber)
        return res.status(400).json({ error: "tax_number_required",
          message: "Enter your tax number to charge taxes." });
      const rates = (Array.isArray(req.body.tax_rates) ? req.body.tax_rates : [])
        .slice(0, 4)
        .map((x) => ({ label: String(x.label || "").slice(0, 16),
          rate: Math.min(30, Math.max(0, Number(x.rate) || 0)) }))
        .filter((x) => x.label);
      await db(`provider_profiles?id=eq.${prov.id}`, { method: "PATCH",
        body: { tax_number: taxNumber || null, charge_taxes: chargeTaxes,
          tax_rates: rates } });
      return res.status(200).json({ ok: true });
    } catch (e) {
      console.error("provider tax failed", e);
      return res.status(500).json({ error: "tax_failed" });
    }
  }
  if (req.body?.action === "admin_clear_bookings") return adminClearBookings(req, res);
  if (req.body?.action === "admin_reassign_booking") return adminReassignBooking(req, res);
  if (req.body?.action === "delete_account") {
    try { return await deleteAccount(req, res, user); }
    catch (e) {
      console.error(e);
      return res.status(500).json({ error: "delete_failed",
        message: "We couldn't delete your account. Please contact Drone Map Canada support." });
    }
  }

  try {
    const email = user.email.toLowerCase();
    if (!user.email_confirmed_at && !user.confirmed_at)
      return res.status(200).json({ claimed: false, reason: "email_unconfirmed" });
    const [profile] = await db(
      `profiles?id=eq.${user.id}&select=role,display_name,email`);

    // 1. Already linked: just make sure dependent rows point at the user.
    const [linked] = await db(
      `provider_profiles?user_id=eq.${user.id}&select=*`);
    if (linked) {
      await backfill(linked.id, user.id);
      return res.status(200).json({
        claimed: true, already_linked: true, backfilled: true,
        provider_id: linked.id });
    }

    // 2. Admin-invited profile for this email.
    let [target] = await db(
      `provider_profiles?invited_email=eq.${encodeURIComponent(email)}` +
        `&user_id=is.null&select=*`);
    let via = target ? "invite" : null;

    // 3. Platform admin's own seeded/unclaimed profile.
    if (!target && profile?.role === "platform_admin") {
      const unclaimed = await db(
        `provider_profiles?user_id=is.null&select=*`);
      const norm = (x) => String(x || "").trim().toLowerCase();
      if (OWNER_EMAILS.includes(email)) {
        target = (unclaimed || []).find(
          (p) => norm(p.display_name) === norm(OWNER_PROVIDER_NAME));
        if (target) via = "owner";
      }
      if (!target) {
        const myName = norm(profile.display_name ||
          user.user_metadata?.display_name);
        const matches = myName
          ? (unclaimed || []).filter((p) => norm(p.display_name) === myName)
          : [];
        if (matches.length === 1) { target = matches[0]; via = "admin_name_match"; }
      }
    }

    if (!target) return res.status(200).json({ claimed: false });

    await linkProfile(target, user);
    if (profile && profile.role === "candidate") {
      await db(`profiles?id=eq.${user.id}`, {
        method: "PATCH",
        body: { role: "provider" },
      });
    }
    if (via === "invite") {
      await sendEmail({ to: user.email, ...welcomeProviderEmail({
        name: target.display_name, city: target.city,
        province: target.province }) });
    }
    // Bank-link setup email so the provider can actually get paid.
    await emailPayoutSetup({ userId: user.id, email: user.email,
      name: target.display_name, role: "provider",
      province: target.province });
    return res.status(200).json({
      claimed: true, provider_id: target.id, via });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "claim_failed" });
  }
}
