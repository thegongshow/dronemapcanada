// POST /api/invite  Auth: Supabase JWT. Platform admin: every invite
// option. Province desk identity (e.g. bc@/on@, role province_admin):
// same invite options scoped to their own province — candidate,
// reviewer, or provincial admin for that province only. No platform
// admin invites and no admin actions (list/interim/desk-viewer/remove)
// for province desks; enforced here, not just hidden in the UI.
// { email, name?, company_name?, role: "candidate"|"provider"|"province_admin", province? }
// Invites anyone to join Drone Map Canada by email with a sign-up link
// (email prefilled, intended role carried in the link):
//  - candidate: just the invite email; default role on sign-up.
//  - provider: invite email; lands in reviewer onboarding after sign-up
//    (an admin-created invited profile, if one exists, is claimed instead).
//  - province_admin: reserves the province for that email
//    (provinces.admin_email) so /api/claim-invite promotes them on first
//    sign-in; if they already have an account, assigned immediately.
// Returns { sent, skipped?, invite_url, existing_account, assigned? } —
// invite_url is always returned so the admin can copy/share it manually
// while transactional email (Resend) is not yet configured.
import { configured, notConfigured, db, requireUser, siteUrl,
  isPlatformAdminEmail, enforcePlatformAdminAllowlist } from "./_lib.js";
import { sendEmail, inviteEmail } from "./_email.js";
import { emailPayoutSetup } from "./_connect.js";
import { logAudit } from "./_audit.js";

const PROVINCES = ["BC","AB","SK","MB","ON","QC","NB","NS","PE","NL","YT","NT","NU"];
const ROLES = ["candidate", "provider", "province_admin", "platform_admin"];

export default async function handler(req, res) {
  if (!configured()) return notConfigured(res);
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  if (!user?.email) return res.status(401).json({ error: "sign_in_required" });

  const email = String(req.body?.email || "").trim().toLowerCase();
  const name = String(req.body?.name || "").trim().slice(0, 120);
  const companyName = String(req.body?.company_name ||
    req.body?.companyName || "").trim().slice(0, 160);
  const role = ROLES.includes(req.body?.role) ? req.body.role : "candidate";
  const province = PROVINCES.includes(req.body?.province) ? req.body.province : null;
  const providerId = /^[0-9a-f-]{36}$/i.test(req.body?.provider_id || "")
    ? req.body.provider_id : null;
  const action = req.body?.action || null;
  if (action !== "list_province_admins" &&
      action !== "admin_assign_interim_provinces" &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    return res.status(400).json({ error: "valid_email_required" });
  if (role === "province_admin" && !province)
    return res.status(400).json({ error: "province_required" });

  try {
    const [me] = await db(
      `profiles?id=eq.${user.id}&select=role,province_admin_code`);
    const isPlatform = me?.role === "platform_admin";
    // Province desk caller: must actually hold the desk (role +
    // code, and the provinces row still names this account) so a
    // stale/reassigned admin or a desk viewer (provider login with
    // a code) cannot invite.
    let deskProvince = null;
    if (!isPlatform) {
      if (me?.role === "province_admin" &&
          PROVINCES.includes(me.province_admin_code)) {
        const [deskRow] = await db(
          `provinces?code=eq.${me.province_admin_code}&select=admin_email`)
          .catch(() => []);
        if ((deskRow?.admin_email || "").toLowerCase() ===
            String(user.email).toLowerCase())
          deskProvince = me.province_admin_code;
      }
      if (!deskProvince)
        return res.status(403).json({ error: "invite_not_allowed",
          message: "Invites are available to the platform admin and to the provincial admin holding the province desk." });
      if (action)
        return res.status(403).json({ error: "platform_admin_only",
          message: "That action is platform-admin only. Province desks can send invitations for their own province." });
      if (role === "platform_admin")
        return res.status(403).json({ error: "platform_admin_invite_not_allowed",
          message: "Province desks cannot invite a platform admin. Full Admin panel access stays with the platform admin." });
      if (role === "province_admin" && province !== deskProvince)
        return res.status(403).json({ error: "own_province_only",
          message: `You can only invite a provincial admin for your own province (${deskProvince}).` });
    }

    // List every provincial assignment for the Platform -> Provinces
    // tab. Server-side (service role) so visibility never depends on
    // client RLS, the pre-auth catalogue load, or one admin's browser
    // local storage — a newly promoted platform admin sees the same
    // assignments as the owner. Merges provinces.admin_email (incl.
    // reserved invites) with profiles.province_admin_code (the role
    // actually granted), and self-heals a provinces row that is
    // missing the admin the profile already names.
    if (action === "list_province_admins") {
      const [provRows, profRows] = await Promise.all([
        db("provinces?select=code,admin_user_id,admin_name,admin_email")
          .catch(() => []),
        db("profiles?province_admin_code=not.is.null" +
           "&select=id,email,display_name,role,province_admin_code")
          .catch(() => []),
      ]);
      const province_admins = {};
      const province_desk_viewers = {};
      for (const r of provRows || [])
        if (r.code && r.admin_email) province_admins[r.code] = r.admin_email;
      for (const pr of profRows || []) {
        const code = pr.province_admin_code;
        if (!code || !pr.email) continue;
        const row = (provRows || []).find((r) => r.code === code);
        // Province reassigned to someone else: the stale profile must
        // not resurrect the old admin — demote it instead.
        if (row?.admin_email &&
            row.admin_email.toLowerCase() !== pr.email.toLowerCase()) {
          // A provider/platform profile carrying the code is a desk
          // VIEWER (e.g. Scott's personal login viewing Ontario while
          // on@ stays the desk identity) — never demote or overwrite.
          if (pr.role !== "province_admin") {
            (province_desk_viewers[code] ||= []).push(pr.email.toLowerCase());
            continue;
          }
          await db(`profiles?id=eq.${pr.id}`, { method: "PATCH", body:
            { role: "candidate", province_admin_code: null } })
            .catch(() => {});
          continue;
        }
        province_admins[code] = pr.email.toLowerCase();
        if (!row || row.admin_user_id !== pr.id ||
            (row.admin_email || "").toLowerCase() !== pr.email.toLowerCase()) {
          await db(`provinces?code=eq.${code}`, { method: "PATCH", body: {
            admin_user_id: pr.id,
            admin_name: pr.display_name || null,
            admin_email: pr.email.toLowerCase() } }).catch(() => {});
        }
      }
      const invited = await db(
        "provider_profiles?user_id=is.null&invited_email=not.is.null&select=id,invited_email")
        .catch(() => []);
      return res.status(200).json({ province_admins, province_desk_viewers,
        invited_providers: (invited || []).map((r) =>
          ({ id: r.id, email: r.invited_email })) });
    }

    // Interim coverage: unassigned provinces pay Robin (West) or
    // Scott (East) until a real provincial admin takes over. The
    // provinces row points at their existing personal account, so
    // the 25% release uses their already-linked Stripe/bank and
    // _bookings desk scope includes every row naming them. No new
    // desk emails, no profile code overwrite (BC/ON stay primary),
    // no Admin panel for Scott. Assigned provinces are never taken.
    if (action === "admin_assign_interim_provinces") {
      const plan = [
        { email: "admin@dronemapcanada.ca",
          codes: ["AB", "SK", "MB", "YT", "NT", "NU"] },
        { email: "sstren@gmail.com",
          codes: ["QC", "NB", "NS", "PE", "NL"] },
      ];
      const assigned = [], skipped = [];
      for (const { email: who, codes } of plan) {
        const [person] = await db(
          `profiles?email=eq.${encodeURIComponent(who)}&select=id,email,display_name,role`);
        if (!person) { skipped.push(...codes.map((c) =>
          ({ code: c, reason: `no account for ${who}` }))); continue; }
        await enforcePlatformAdminAllowlist(person.id, who).catch(() => {});
        for (const code of codes) {
          const [row] = await db(
            `provinces?code=eq.${code}&select=code,admin_user_id,admin_email`);
          if (!row) { skipped.push({ code, reason: "no province row" }); continue; }
          if (row.admin_email &&
              row.admin_email.toLowerCase() !== who) {
            skipped.push({ code, reason: `already ${row.admin_email}` });
            continue;
          }
          await db(`provinces?code=eq.${code}`, { method: "PATCH", body: {
            admin_user_id: person.id,
            admin_name: person.display_name || null,
            admin_email: who } });
          assigned.push({ code, email: who });
        }
      }
      await logAudit({user,action:"assign_interim_provinces",details:JSON.stringify({assigned,skipped})});
      return res.status(200).json({ ok: true, assigned, skipped });
    }

    const [existing] = await db(
      `profiles?email=eq.${encodeURIComponent(email)}&select=id,role,display_name`);
    let assigned = false;
    // Greeting fallback: supplied first/company name wins; otherwise
    // use the existing account display name and, for providers, the
    // linked/unclaimed profile's display/legal company name below.
    let inviteName = name || existing?.display_name || "";
    let inviteCompanyName = companyName;
    if (existing && !inviteCompanyName) {
      const [ownProvider] = await db(
        `provider_profiles?user_id=eq.${existing.id}&select=display_name,legal_name`)
        .catch(() => []);
      if (ownProvider) {
        inviteName ||= ownProvider.display_name || "";
        inviteCompanyName = ownProvider.legal_name || "";
      }
    }

    // Desk-viewer grant: an existing personal/provider login may VIEW
    // a province desk (bookings/payouts/reviews for that province)
    // without becoming the desk identity. provinces.admin_email (e.g.
    // on@dronemapcanada.ca) and its Stripe stay authoritative; the
    // viewer's role is preserved (provider stays provider, never
    // platform admin) and only province_admin_code is set.
    if (action === "admin_grant_desk_viewer") {
      if (!province) return res.status(400).json({ error: "province_required" });
      if (!existing) return res.status(404).json({ error: "account_not_found",
        message: `${email} has no account yet — they must sign up first, then grant desk view.` });
      const [row] = await db(
        `provinces?code=eq.${province}&select=admin_user_id,admin_email`);
      const deskEmail = String(row?.admin_email || "").toLowerCase();
      if (!deskEmail) return res.status(404).json({ error: "desk_not_assigned",
        message: `No desk account is assigned for ${province} yet — assign the desk email first.` });
      if (deskEmail === email) return res.status(200).json({
        granted: true, already_desk: true, province, email, desk_email: deskEmail });
      const [target] = await db(
        `profiles?id=eq.${existing.id}&select=role,province_admin_code`);
      if (target?.role === "province_admin" &&
          target.province_admin_code && target.province_admin_code !== province)
        return res.status(409).json({ error: "other_province_admin",
          message: `${email} is already the provincial admin for ${target.province_admin_code}.` });
      await db(`profiles?id=eq.${existing.id}`, { method: "PATCH",
        body: { province_admin_code: province } });
      // A desk viewer must never keep stray full access: demote a
      // non-allowlisted platform_admin to provider/candidate, code kept.
      const demoted = await enforcePlatformAdminAllowlist(existing.id, email)
        .catch(() => false);
      await logAudit({user,province,action:"grant_desk_viewer",target:email});
      return res.status(200).json({ granted: true, province, email,
        desk_email: deskEmail, demoted_platform_admin: demoted,
        role: demoted ? "provider" : (target?.role || existing.role) });
    }

    // Server-side province-admin removal (client RLS updates proved
    // unreliable). Never demotes a platform admin.
    if (action === "remove_province_admin") {
      if (!province) return res.status(400).json({ error: "province_required" });
      const [row] = await db(`provinces?code=eq.${province}&select=admin_user_id,admin_email`);
      await db(`provinces?code=eq.${province}`, { method: "PATCH", body: {
        admin_user_id: null, admin_name: null, admin_email: null } });
      const targetId = row?.admin_user_id || existing?.id;
      if (targetId) {
        const [tp] = await db(`profiles?id=eq.${targetId}&select=role,province_admin_code`);
        if (tp && tp.role === "province_admin" && tp.province_admin_code === province)
          await db(`profiles?id=eq.${targetId}`, { method: "PATCH",
            body: { role: "candidate", province_admin_code: null } });
        else if (tp && tp.province_admin_code === province)
          await db(`profiles?id=eq.${targetId}`, { method: "PATCH",
            body: { province_admin_code: null } });
      }
      await logAudit({user,province,action:"remove_province_admin",target:province});
      return res.status(200).json({ removed: true, province });
    }

    // Platform admin grant: full access, platform-admin caller only
    // (checked above). Existing account is promoted immediately; a
    // new account is reserved by email in role_invites and promoted
    // by /api/claim-invite on sign-in — never by the link alone.
    if (role === "platform_admin") {
      if (!isPlatformAdminEmail(email))
        return res.status(403).json({ error: "platform_admin_allowlist",
          message: "Full Admin panel access is limited to admin@dronemapcanada.ca, the backup dronemapcanada@gmail.com, and on@dronemapcanada.ca. Other province admins get Province desk only." });
      if (existing) {
        await db(`profiles?id=eq.${existing.id}`, { method: "PATCH",
          body: { role: "platform_admin" } });
        assigned = true;
      } else {
        try {
          await db(`role_invites?email=eq.${encodeURIComponent(email)}&role=eq.platform_admin`,
            { method: "DELETE" }).catch(() => {});
          await db("role_invites", { method: "POST", body: {
            email, role: "platform_admin", invited_by: user.id } });
        } catch (e) {
          return res.status(503).json({ error: "invite_storage_missing",
            message: "Platform-admin invites for new accounts need a one-time database update — ask Muse to run the role-invites migration. Granting an existing account works now." });
        }
      }
    }

    // Link an unclaimed reviewer profile to this invite: by explicit
    // provider_id (Providers tab "Link by email"), or by unique
    // display-name match when the admin supplied the name. If the
    // account already exists, link it now and backfill services +
    // bookings so existing bookings appear in their Studio at once;
    // otherwise set invited_email so sign-up claims it.
    let linkedProvider = null;
    if (role === "provider" || role === "province_admin" || providerId) {
      // A province desk may only link an unclaimed reviewer profile
      // from its own province; the platform admin is unrestricted.
      const provFilter = deskProvince ? `&province=eq.${deskProvince}` : "";
      let target = null;
      if (providerId) {
        [target] = await db(
          `provider_profiles?id=eq.${providerId}&user_id=is.null${provFilter}&select=id,display_name,legal_name`);
      }
      if (!target) {
        [target] = await db(
          `provider_profiles?invited_email=eq.${encodeURIComponent(email)}` +
          `&user_id=is.null${provFilter}&select=id,display_name,legal_name`).catch(() => []);
      }
      if (!target && name) {
        const rows = await db(
          `provider_profiles?user_id=is.null${provFilter}&select=id,display_name,legal_name`).catch(() => []);
        const norm = (x) => String(x || "").trim().toLowerCase();
        const matches = (rows || []).filter((r) => norm(r.display_name) === norm(name));
        if (matches.length === 1) target = matches[0];
      }
      if (target) {
        inviteName ||= target.display_name || "";
        inviteCompanyName ||= target.legal_name || "";
        if (existing) {
          await db(`provider_profiles?id=eq.${target.id}`, { method: "PATCH",
            body: { user_id: existing.id, invited_email: null } });
          for (const table of ["services", "bookings"]) {
            await db(`${table}?provider_id=eq.${target.id}&provider_user_id=is.null`,
              { method: "PATCH", body: { provider_user_id: existing.id } })
              .catch(() => {});
          }
          linkedProvider = target.id;
        } else {
          await db(`provider_profiles?id=eq.${target.id}`, { method: "PATCH",
            body: { invited_email: email } });
          linkedProvider = target.id;
        }
      }
    }

    if (role === "province_admin") {
      // Demote the previous holder so their access doesn't go stale.
      try {
        const [prev] = await db(
          `provinces?code=eq.${province}&select=admin_user_id,admin_email`);
        const prevId = prev?.admin_user_id;
        if (prevId && prevId !== existing?.id) {
          const [pp] = await db(
            `profiles?id=eq.${prevId}&select=role,province_admin_code`);
          if (pp && pp.province_admin_code === province)
            await db(`profiles?id=eq.${prevId}`, { method: "PATCH", body:
              pp.role === "province_admin"
                ? { role: "candidate", province_admin_code: null }
                : { province_admin_code: null } });
        }
      } catch (e) { console.warn("previous admin demote skipped", e.message); }
      if (existing) {
        // Already signed up: assign right away (never demote platform admin).
        const [ownProvider] = await db(
          `provider_profiles?user_id=eq.${existing.id}&select=id`).catch(() => []);
        const patch = (existing.role === "platform_admin" || ownProvider)
          ? { province_admin_code: province }
          : { role: "province_admin", province_admin_code: province };
        await db(`profiles?id=eq.${existing.id}`, { method: "PATCH", body: patch });
        await db(`provinces?code=eq.${province}`, { method: "PATCH", body: {
          admin_user_id: existing.id,
          admin_name: existing.display_name || name || null,
          admin_email: email } });
        assigned = true;
        await emailPayoutSetup({ userId: existing.id, email,
          name: existing.display_name || name, role: "province_admin", province });
      } else {
        // Reserve the province; claim-invite promotes them on first sign-in.
        await db(`provinces?code=eq.${province}`, { method: "PATCH", body: {
          admin_user_id: null, admin_name: name || null, admin_email: email } });
      }
    }

    if (role === "provider" && !inviteName && !inviteCompanyName)
      return res.status(400).json({ error: "recipient_name_required",
        message: "Enter the recipient's first name and/or company name so the invitation can greet them personally." });

    const invite_url = `${siteUrl()}/register?invite=${role}` +
      (role === "province_admin" && province ? `&province=${province}` : "") +
      `&email=${encodeURIComponent(email)}` +
      (name ? `&name=${encodeURIComponent(name)}` : "");
    const mail = await sendEmail({ to: email,
      ...inviteEmail({ name: inviteName, companyName: inviteCompanyName,
        role, province, url: invite_url,
        existing: Boolean(existing) }) });
    await logAudit({user,province,action:"invite_"+role,target:email,details:[name,companyName].filter(Boolean).join(" / ")});
    return res.status(200).json({ ...mail, invite_url, role, province,
      existing_account: Boolean(existing), assigned,
      linked_provider: linkedProvider });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "invite_failed", detail: String(e.message || e) });
  }
}
