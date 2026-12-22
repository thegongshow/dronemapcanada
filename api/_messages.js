// In-account messaging + notifications.
// Phase 1: provider <-> admin (platform admin all provinces;
// province desk own province only).
// Phase 2: provider <-> provider directory (verified + opt-in
// profiles.accept_provider_messages, default OFF), blocks/reports.
// Bell = notifications centre (messages, bookings, onboarding,
// admin notices); "My Messages" opens the /messages inbox.
// Folded into /api/claim-provider msg_* actions (Vercel cap).
// Server-side only; tables have RLS with no anon/authenticated
// grants. Graceful migration_pending until
// 2026-12-20-in-account-messaging.sql runs in Supabase.
import { db } from "./_lib.js";
import { sendEmail, newMessageEmail } from "./_email.js";
import { logAudit } from "./_audit.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cleanBody = (v) => String(v ?? "")
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
  .trim().slice(0, 4000);
const migrationPending = (e) =>
  /message_conversations|message_participants|public\.messages|message_blocks|message_reports|notifications|accept_provider_messages|archived_at|deleted_at|schema cache|does not exist|permission denied|duplicate key/i
    .test(e?.message || "");
const httpErr = (status, message) => {
  const e = new Error(message); e.status = status; return e;
};

async function me(user) {
  const [p] = await db(
    `profiles?id=eq.${user.id}&select=id,email,display_name,role,province_admin_code`);
  return p || { id: user.id, email: user.email, role: "candidate" };
}
const isPlatform = (p) => p?.role === "platform_admin";
const deskCode = (p) => p?.province_admin_code || null;
const isAdminish = (p) => isPlatform(p) || Boolean(deskCode(p));

async function providerOf(userId) {
  if (!userId) return null;
  const [prov] = await db(
    `provider_profiles?user_id=eq.${userId}&select=id,display_name,city,province,verified,suspended,avatar_url`)
    .catch(() => []);
  return prov || null;
}
async function profileOf(userId) {
  if (!userId) return null;
  const [p] = await db(
    `profiles?id=eq.${userId}&select=id,email,display_name,role,province_admin_code,accept_provider_messages`)
    .catch(() => []);
  return p || null;
}
async function participantsOf(convId) {
  return (await db(
    `message_participants?conversation_id=eq.${convId}&select=user_id,role_label,last_read_at,archived_at,deleted_at`)
    .catch(() => db(
      `message_participants?conversation_id=eq.${convId}&select=user_id,role_label,last_read_at`)
      .catch(() => []))) || [];
}
async function ownViewState(convId, userId) {
  const parts = await participantsOf(convId);
  return parts.find((x) => x.user_id === userId) || {};
}

// Who may see/reply in a thread. Provider threads: participants
// only, plus platform admin for moderation. Desk: own-province
// admin threads only.
async function canAccess(conv, p) {
  if (!conv) return false;
  if (conv.kind === "admin") {
    if (conv.provider_user_id === p.id) return true;
    if (isPlatform(p)) return true;
    const code = deskCode(p);
    return Boolean(code && conv.province === code);
  }
  if (isPlatform(p)) return true;
  const parts = await participantsOf(conv.id);
  return parts.some((x) => x.user_id === p.id);
}
function senderRole(conv, p) {
  if (conv.kind === "provider")
    return isPlatform(p) && conv.provider_user_id !== p.id &&
      conv.created_by !== p.id ? "platform_admin" : "provider";
  if (conv.provider_user_id === p.id) return "provider";
  if (isPlatform(p)) return "platform_admin";
  return "province_admin";
}

async function ensureParticipant(convId, userId, roleLabel) {
  await db("message_participants?on_conflict=conversation_id,user_id", { method: "POST",
    prefer: "resolution=ignore-duplicates",
    body: { conversation_id: convId, user_id: userId, role_label: roleLabel } })
    .catch(() => {});
}

async function getOrCreateAdminThread(providerUserId, creator) {
  const [existing] = await db(
    `message_conversations?kind=eq.admin&provider_user_id=eq.${providerUserId}&select=*`);
  if (existing) return existing;
  const prov = await providerOf(providerUserId);
  const [created] = await db("message_conversations", { method: "POST",
    prefer: "return=representation",
    body: { kind: "admin", provider_user_id: providerUserId,
      province: prov?.province || null, created_by: creator.id } });
  await ensureParticipant(created.id, providerUserId, "provider");
  return created;
}

// One provider thread per pair, either orientation.
async function getOrCreateProviderThread(sender, recipientUserId) {
  const rows = await db(
    `message_conversations?kind=eq.provider&or=(and(provider_user_id.eq.${recipientUserId},created_by.eq.${sender.id}),and(provider_user_id.eq.${sender.id},created_by.eq.${recipientUserId}))&select=*`)
    .catch(() => []);
  if (rows?.length) return rows[0];
  const prov = await providerOf(recipientUserId);
  const [created] = await db("message_conversations", { method: "POST",
    prefer: "return=representation",
    body: { kind: "provider", provider_user_id: recipientUserId,
      province: prov?.province || null, created_by: sender.id } });
  await ensureParticipant(created.id, sender.id, "provider");
  await ensureParticipant(created.id, recipientUserId, "provider");
  return created;
}

async function blockedBetween(a, b) {
  const rows = await db(
    `message_blocks?or=(and(blocker_id.eq.${a},blocked_id.eq.${b}),and(blocker_id.eq.${b},blocked_id.eq.${a}))&select=blocker_id,blocked_id`)
    .catch(() => []);
  return rows || [];
}

async function notify({ conv, senderLabel, recipientEmail, recipientName }) {
  if (!recipientEmail) return;
  try {
    await sendEmail({ to: recipientEmail,
      ...newMessageEmail({ name: recipientName, fromLabel: senderLabel,
        conversationId: conv.id }) });
  } catch (e) { console.warn("message notify skipped:", e.message); }
}

async function displayName(userId) {
  const prov = await providerOf(userId);
  if (prov?.display_name) return prov.display_name;
  const prof = await profileOf(userId);
  return prof?.display_name || "A provider";
}

async function postMessage(conv, p, body) {
  // Rate limit: 30 messages/hour/sender.
  const since = new Date(Date.now() - 3600e3).toISOString();
  const recent = await db(
    `messages?sender_id=eq.${p.id}&created_at=gte.${encodeURIComponent(since)}&select=id&limit=31`)
    .catch(() => []);
  if ((recent || []).length >= 30)
    throw httpErr(429, "Too many messages — please wait a bit before sending more.");
  const role = senderRole(conv, p);
  const [msg] = await db("messages", { method: "POST",
    prefer: "return=representation",
    body: { conversation_id: conv.id, sender_id: p.id,
      sender_role: role, body } });
  await db(`message_conversations?id=eq.${conv.id}`, { method: "PATCH",
    body: { last_message_at: msg.created_at } }).catch(() => {});
  await ensureParticipant(conv.id, p.id, role);
  await db(`message_participants?conversation_id=eq.${conv.id}&user_id=eq.${p.id}`,
    { method: "PATCH", body: { last_read_at: msg.created_at } }).catch(() => {});
  // A new message resurfaces the thread for everyone who had
  // archived or deleted their own view of it.
  await db(`message_participants?conversation_id=eq.${conv.id}`,
    { method: "PATCH", body: { archived_at: null, deleted_at: null } })
    .catch(() => {});
  // Email notification (no body content, link to inbox only).
  if (conv.kind === "provider") {
    const parts = await participantsOf(conv.id);
    const otherId = parts.map((x) => x.user_id).find((id) => id !== p.id) ||
      (conv.provider_user_id === p.id ? conv.created_by : conv.provider_user_id);
    const target = await profileOf(otherId);
    await notify({ conv, senderLabel: await displayName(p.id),
      recipientEmail: target?.email, recipientName: target?.display_name });
  } else if (role === "provider") {
    const label = await displayName(p.id);
    await notify({ conv, senderLabel: label,
      recipientEmail: "admin@dronemapcanada.ca", recipientName: "Drone Map Canada admin" });
    if (conv.province) {
      const [desk] = await db(
        `provinces?code=eq.${conv.province}&select=admin_email,admin_name`).catch(() => []);
      if (desk?.admin_email &&
          desk.admin_email.toLowerCase() !== "admin@dronemapcanada.ca")
        await notify({ conv, senderLabel: label,
          recipientEmail: desk.admin_email, recipientName: desk.admin_name });
    }
  } else {
    const target = await profileOf(conv.provider_user_id);
    await notify({ conv,
      senderLabel: role === "platform_admin"
        ? "Drone Map Canada admin" : `Drone Map Canada ${conv.province || ""} desk`.trim(),
      recipientEmail: target?.email, recipientName: target?.display_name });
    await logAudit({ user: { id: p.id, email: p.email }, role: p.role,
      province: conv.province, action: "admin_message_provider",
      target: target?.email || conv.provider_user_id,
      details: `conversation ${conv.id}` });
  }
  return msg;
}

async function threadSummaries(p, box = "inbox") {
  // Admin threads by scope + provider threads I participate in
  // (platform admin sees provider threads too, for moderation).
  let adminConvs = [];
  if (isPlatform(p)) {
    adminConvs = await db("message_conversations?select=*&order=last_message_at.desc&limit=300");
  } else if (deskCode(p)) {
    adminConvs = await db(`message_conversations?kind=eq.admin&or=(provider_user_id.eq.${p.id},province.eq.${deskCode(p)})&select=*&order=last_message_at.desc&limit=200`);
  } else {
    adminConvs = await db(`message_conversations?kind=eq.admin&provider_user_id=eq.${p.id}&select=*&order=last_message_at.desc&limit=50`);
  }
  let convs = adminConvs || [];
  if (!isPlatform(p)) {
    const mine = await db(
      `message_participants?user_id=eq.${p.id}&select=conversation_id`).catch(() => []);
    const have = new Set(convs.map((c) => c.id));
    const extraIds = (mine || []).map((x) => x.conversation_id)
      .filter((id) => !have.has(id));
    if (extraIds.length) {
      const extra = await db(
        `message_conversations?id=in.(${extraIds.join(",")})&kind=eq.provider&select=*`)
        .catch(() => []);
      convs = convs.concat(extra || []);
    }
  }
  convs.sort((a, b) =>
    String(b.last_message_at).localeCompare(String(a.last_message_at)));
  if (!convs.length) return { conversations: [], unread: 0 };
  const ids = convs.map((c) => c.id).join(",");
  const [msgs, parts, providers, pilots, profiles] = await Promise.all([
    db(`messages?conversation_id=in.(${ids})&select=id,conversation_id,sender_id,sender_role,body,created_at&order=created_at.desc&limit=1000`).catch(() => []),
    db(`message_participants?conversation_id=in.(${ids})&select=conversation_id,user_id,last_read_at,archived_at,deleted_at`)
      .catch(() => db(`message_participants?conversation_id=in.(${ids})&select=conversation_id,user_id,last_read_at`).catch(() => [])),
    db("provider_profiles?select=user_id,display_name,city,province,verified,avatar_url").catch(() => []),
    db("pilot_profiles?select=user_id,display_name,photo_url").catch(() => []),
    db("profiles?select=id,email,display_name,role").catch(() => []),
  ]);
  const readAt = new Map((parts || []).filter((x) => x.user_id === p.id)
    .map((x) => [x.conversation_id, x.last_read_at]));
  const ownState = new Map((parts || []).filter((x) => x.user_id === p.id)
    .map((x) => [x.conversation_id, x]));
  // Own-view archive/delete: deleted never lists; archived only
  // in the Archived box. The other person keeps their copy.
  convs = convs.filter((c) => {
    const st = ownState.get(c.id) || {};
    if (st.deleted_at) return false;
    return box === "archived" ? Boolean(st.archived_at) : !st.archived_at;
  });
  if (!convs.length) return { conversations: [], unread: 0 };
  const provByUser = new Map((providers || []).filter((x) => x.user_id)
    .map((x) => [x.user_id, x]));
  const profById = new Map((profiles || []).map((x) => [x.id, x]));
  const pilotByUser = new Map((pilots || []).filter((x) => x.user_id)
    .map((x) => [x.user_id, x]));
  const nameOf = (uid) => provByUser.get(uid)?.display_name ||
    pilotByUser.get(uid)?.display_name ||
    profById.get(uid)?.display_name || "Provider";
  const avatarOf = (uid) => provByUser.get(uid)?.avatar_url ||
    pilotByUser.get(uid)?.photo_url || "";
  const placeOf = (uid) => {
    const prov = provByUser.get(uid);
    return prov ? [prov.city, prov.province].filter(Boolean).join(", ") : "";
  };
  let unreadTotal = 0;
  const conversations = convs.map((c) => {
    const mine = (msgs || []).filter((m) => m.conversation_id === c.id);
    const last = mine[0] || null;
    const seen = readAt.get(c.id);
    const unread = mine.filter((m) => m.sender_id !== p.id &&
      (!seen || m.created_at > seen)).length;
    if (box !== "archived") unreadTotal += unread;
    let title, subtitle, otherUserId = null;
    if (c.kind === "provider") {
      const partIds = (parts || []).filter((x) => x.conversation_id === c.id)
        .map((x) => x.user_id);
      otherUserId = partIds.find((id) => id !== p.id) ||
        (c.provider_user_id === p.id ? c.created_by : c.provider_user_id);
      title = nameOf(otherUserId);
      subtitle = placeOf(otherUserId) || "Provider";
    } else if (c.provider_user_id === p.id) {
      title = "Drone Map Canada admin";
      subtitle = "Platform admin & your province desk";
      otherUserId = null;
    } else {
      title = nameOf(c.provider_user_id);
      subtitle = placeOf(c.provider_user_id) || c.province || "";
      otherUserId = c.provider_user_id;
    }
    return {
      id: c.id, kind: c.kind, province: c.province,
      provider_user_id: c.provider_user_id, other_user_id: otherUserId,
      title, subtitle,
      provider_name: c.kind === "admin" ? nameOf(c.provider_user_id) : title,
      avatar_url: otherUserId ? avatarOf(otherUserId) : "/logo.png",
      own_name: nameOf(p.id), own_avatar_url: avatarOf(p.id),
      provider_email: (isAdminish(p) && c.kind === "admin")
        ? (profById.get(c.provider_user_id)?.email || null) : null,
      last_message_at: c.last_message_at,
      last_preview: last ? last.body.slice(0, 140) : "",
      last_sender_role: last?.sender_role || null,
      archived: Boolean(ownState.get(c.id)?.archived_at),
      unread: box === "archived" ? 0 : unread,
    };
  });
  return { conversations, unread: unreadTotal };
}

// ---------- Notifications centre (bell) ----------
// Derived from real events (unread messages, bookings, onboarding,
// admin notices) and persisted with dedupe keys so read state
// sticks. If the notifications table is not installed yet, the
// derived list is returned read-only with migration_pending.
async function derivedNotifications(p) {
  const items = [];
  let pending = false;
  try {
    const { conversations } = await threadSummaries(p);
    for (const c of conversations.filter((x) => x.unread > 0)) {
      items.push({ kind: "message",
        title: `New message from ${c.title}`,
        body: c.last_preview || "Open My Messages to read and reply.",
        link: `/messages?c=${c.id}`,
        dedupe_key: `msg:${c.id}:${c.last_message_at}`,
        created_at: c.last_message_at });
    }
  } catch (e) { if (migrationPending(e)) pending = true; }
  // Booking updates (candidate + provider sides).
  try {
    const bookings = await db(
      `bookings?or=(candidate_id.eq.${p.id},provider_user_id.eq.${p.id})&select=id,service_title,provider_name,scheduled_date,status,updated_at,candidate_id,provider_user_id&order=updated_at.desc&limit=20`)
      .catch(() => []);
    const cutoff = Date.now() - 30 * 86400e3;
    for (const b of bookings || []) {
      if (!["scheduled", "completed", "disputed", "cancelled"].includes(b.status))
        continue;
      if (new Date(b.updated_at).getTime() < cutoff) continue;
      const asProvider = b.provider_user_id === p.id;
      const label = { scheduled: "Booking scheduled",
        completed: "Booking completed", disputed: "Booking disputed",
        cancelled: "Booking cancelled" }[b.status];
      items.push({ kind: "booking", title: label,
        body: [b.service_title, b.scheduled_date].filter(Boolean).join(" · "),
        link: asProvider ? "/provider?tab=bookings" : "/bookings",
        dedupe_key: `booking:${b.id}:${b.status}:${b.updated_at}`,
        created_at: b.updated_at });
    }
  } catch (e) { /* bookings optional */ }
  // Onboarding nudge for incomplete providers (weekly).
  try {
    const prov = await providerOf(p.id);
    if (prov && !prov.suspended) {
      const services = await db(
        `services?provider_id=eq.${prov.id}&select=id&limit=1`).catch(() => []);
      if (!prov.verified || !(services || []).length) {
        const d = new Date();
        const week = `${d.getUTCFullYear()}-W${String(Math.ceil(((d - Date.UTC(d.getUTCFullYear(),0,1)) / 86400e3 + 1) / 7)).padStart(2,"0")}`;
        items.push({ kind: "onboarding",
          title: "Finish setting up your profile",
          body: !prov.verified
            ? "Your profile is awaiting verification — check your checklist for the next step."
            : "Add at least one service so pilots can book you.",
          link: "/onboarding",
          dedupe_key: `onboard:${week}`,
          created_at: new Date().toISOString() });
      }
    }
  } catch (e) { /* optional */ }
  // Admin notices: reports + incomplete onboarding (daily snapshot).
  if (isAdminish(p)) {
    const day = new Date().toISOString().slice(0, 10);
    try {
      let reports = await db(
        "message_reports?select=id,conversation_id,created_at&order=created_at.desc&limit=100")
        .catch(() => null);
      if (reports !== null && !isPlatform(p)) {
        // Desk bell counts only its own province's admin-thread
        // reports, matching msg_reports visibility.
        const convIds = [...new Set(reports.map((r) => r.conversation_id)
          .filter(Boolean))];
        const convs = convIds.length ? await db(
          `message_conversations?id=in.(${convIds.join(",")})&select=id,kind,province`)
          .catch(() => []) : [];
        const byId = new Map((convs || []).map((c) => [c.id, c]));
        reports = reports.filter((r) => {
          const c = byId.get(r.conversation_id);
          return c && c.kind === "admin" && c.province === deskCode(p);
        });
      }
      if (reports === null) pending = true;
      else if (reports.length) {
        const recent = reports.filter((r) =>
          Date.now() - new Date(r.created_at).getTime() < 30 * 86400e3);
        if (recent.length) items.push({ kind: "admin",
          title: "Message reports to review",
          body: `${recent.length} report${recent.length === 1 ? "" : "s"} in the last 30 days.`,
          link: "/platform?tab=messages",
          dedupe_key: `reports:${day}:${recent.length}`,
          created_at: recent[0].created_at });
      }
    } catch (e) { if (migrationPending(e)) pending = true; }
    try {
      let q = "provider_profiles?verified=eq.false&suspended=eq.false&select=id";
      if (!isPlatform(p) && deskCode(p)) q += `&province=eq.${deskCode(p)}`;
      const incomplete = await db(q + "&limit=200").catch(() => []);
      if ((incomplete || []).length) items.push({ kind: "admin",
        title: "Providers still onboarding",
        body: `${incomplete.length} provider${incomplete.length === 1 ? "" : "s"} not verified yet — check who is stuck.`,
        link: "/platform?tab=onboarding",
        dedupe_key: `incomplete:${day}:${incomplete.length}`,
        created_at: new Date().toISOString() });
    } catch (e) { /* optional */ }
  }
  items.sort((a, b) =>
    String(b.created_at).localeCompare(String(a.created_at)));
  return { items, pending };
}

async function notificationsFor(p) {
  const { items, pending } = await derivedNotifications(p);
  let stored = null;
  try {
    if (items.length) {
      // on_conflict target is required: without it PostgREST
      // dedupes on the PK only and re-inserting an existing
      // dedupe_key violates the unique constraint, which made
      // the bell fail on every load after the first.
      await db("notifications?on_conflict=user_id,dedupe_key", { method: "POST",
        prefer: "resolution=ignore-duplicates",
        body: items.map((n) => ({ user_id: p.id, kind: n.kind,
          title: n.title, body: n.body, link: n.link,
          dedupe_key: n.dedupe_key, created_at: n.created_at })) });
    }
    stored = await db(
      `notifications?user_id=eq.${p.id}&select=id,kind,title,body,link,read_at,created_at&order=created_at.desc&limit=50`);
  } catch (e) {
    // Never break the bell: fall back to the derived list
    // read-only on any storage error (missing table, grants,
    // dedupe conflict) and log the real cause server-side.
    console.warn("notifications storage fallback:", e.message);
    return { notifications: items.slice(0, 50).map((n) => ({ ...n, id: null, read_at: null })),
      unread: items.length, migration_pending: true };
  }
  const list = (stored || []).map((n) => ({ ...n, read: Boolean(n.read_at) }));
  return { notifications: list,
    unread: list.filter((n) => !n.read).length,
    migration_pending: pending || undefined };
}

// ---------- Provider directory (phase 2) ----------
async function directory(p) {
  const senderProv = await providerOf(p.id);
  if (!isAdminish(p) && (!senderProv || senderProv.suspended))
    throw httpErr(403, "Provider messaging is for providers with a profile.");
  const [providers, profiles, services, blocks] = await Promise.all([
    db("provider_profiles?verified=eq.true&suspended=eq.false&select=id,user_id,display_name,city,province&order=display_name.asc&limit=300"),
    db("profiles?accept_provider_messages=eq.true&select=id,accept_provider_messages").catch(() => null),
    db("services?is_active=eq.true&select=provider_id,title&limit=1000").catch(() => []),
    db(`message_blocks?or=(blocker_id.eq.${p.id},blocked_id.eq.${p.id})&select=blocker_id,blocked_id`).catch(() => []),
  ]);
  if (profiles === null) {
    const e = new Error("Messaging is being installed — please try again shortly.");
    e.migration = true; throw e;
  }
  const optedIn = new Set((profiles || []).map((x) => x.id));
  const blockedIds = new Set((blocks || []).map((b) =>
    b.blocker_id === p.id ? b.blocked_id : b.blocker_id));
  const svcByProvider = new Map();
  for (const s of services || []) {
    if (!svcByProvider.has(s.provider_id)) svcByProvider.set(s.provider_id, []);
    const arr = svcByProvider.get(s.provider_id);
    if (arr.length < 4 && !arr.includes(s.title)) arr.push(s.title);
  }
  const adminish = isAdminish(p);
  const list = (providers || [])
    .filter((prov) => prov.user_id && prov.user_id !== p.id &&
      (adminish
        ? (isPlatform(p) || prov.province === deskCode(p))
        : optedIn.has(prov.user_id) && !blockedIds.has(prov.user_id)))
    .map((prov) => ({ provider_id: prov.id, user_id: prov.user_id,
      name: prov.display_name, city: prov.city, province: prov.province,
      accepts_provider_messages: optedIn.has(prov.user_id),
      services: svcByProvider.get(prov.id) || [] }));
  return { providers: list };
}

async function resolveProviderTarget(req) {
  let targetUserId = UUID.test(req.body.user_id || "") ? req.body.user_id : null;
  let prov = null;
  if (UUID.test(req.body.provider_id || "")) {
    [prov] = await db(
      `provider_profiles?id=eq.${req.body.provider_id}&select=id,user_id,display_name,city,province,verified,suspended`);
    if (prov) targetUserId = prov.user_id;
  }
  if (targetUserId && !prov) prov = await providerOf(targetUserId);
  return { targetUserId, prov };
}

// Actions: msg_unread, msg_list, msg_thread, msg_send (reply),
// msg_message_admin, msg_admin_message_provider,
// msg_directory, msg_message_provider, msg_block, msg_unblock,
// msg_report, msg_reports (admin moderation),
// msg_notifications, msg_notification_read, msg_notifications_read_all,
// msg_settings_get/set (accept_provider_messages).
export async function handleMessages(req, res, user) {
  const action = req.body?.action;
  try {
    const p = await me(user);
    if (action === "msg_settings_get" || action === "msg_settings_set") {
      try {
        if (action === "msg_settings_set")
          await db(`profiles?id=eq.${p.id}`, { method: "PATCH",
            body: { accept_provider_messages: !!req.body.accept } });
        const [row] = await db(
          `profiles?id=eq.${p.id}&select=accept_provider_messages`);
        return res.status(200).json({
          accept_provider_messages: !!row?.accept_provider_messages });
      } catch (e) {
        if (migrationPending(e))
          return res.status(200).json({ accept_provider_messages: false,
            migration_pending: true });
        throw e;
      }
    }
    if (action === "msg_notifications") {
      return res.status(200).json(await notificationsFor(p));
    }
    if (action === "msg_notification_read" ||
        action === "msg_notifications_read_all") {
      try {
        const now = new Date().toISOString();
        if (action === "msg_notifications_read_all") {
          await db(`notifications?user_id=eq.${p.id}&read_at=is.null`,
            { method: "PATCH", body: { read_at: now } });
        } else if (UUID.test(req.body.notification_id || "")) {
          await db(`notifications?id=eq.${req.body.notification_id}&user_id=eq.${p.id}`,
            { method: "PATCH", body: { read_at: now } });
        } else return res.status(400).json({ error: "bad_notification" });
        return res.status(200).json({ ok: true });
      } catch (e) {
        if (migrationPending(e))
          return res.status(200).json({ ok: true, migration_pending: true });
        throw e;
      }
    }
    if (action === "msg_unread") {
      let unread = 0, notifUnread = 0, pending = false;
      try { unread = (await threadSummaries(p)).unread; }
      catch (e) { if (migrationPending(e)) pending = true; else throw e; }
      try { notifUnread = (await notificationsFor(p)).unread; }
      catch (e) { if (migrationPending(e)) pending = true; }
      return res.status(200).json({ unread,
        notifications_unread: notifUnread,
        migration_pending: pending || undefined });
    }
    if (action === "msg_list") {
      try {
        return res.status(200).json(await threadSummaries(p,
          req.body.box === "archived" ? "archived" : "inbox"));
      } catch (e) {
        console.warn("msg_list fallback:", e.message);
        return res.status(200).json({ conversations: [], unread: 0,
          migration_pending: migrationPending(e) || undefined,
          load_error: true });
      }
    }
    if (action === "msg_directory") {
      return res.status(200).json(await directory(p));
    }
    if (action === "msg_reports") {
      if (!isAdminish(p)) return res.status(403).json({ error: "admin_only" });
      const reports = await db(
        "message_reports?select=id,conversation_id,reporter_id,reason,created_at&order=created_at.desc&limit=100");
      const convIds = [...new Set((reports || [])
        .map((r) => r.conversation_id).filter(Boolean))];
      let convs = [];
      if (convIds.length) convs = await db(
        `message_conversations?id=in.(${convIds.join(",")})&select=id,kind,province,provider_user_id`)
        .catch(() => []);
      const convById = new Map((convs || []).map((c) => [c.id, c]));
      const visible = (reports || []).filter((r) => {
        if (isPlatform(p)) return true;
        const c = convById.get(r.conversation_id);
        return c && c.kind === "admin" && c.province === deskCode(p);
      });
      const out = [];
      for (const r of visible) {
        out.push({ ...r, kind: convById.get(r.conversation_id)?.kind || null,
          province: convById.get(r.conversation_id)?.province || null,
          reporter_name: await displayName(r.reporter_id).catch(() => "Provider") });
      }
      return res.status(200).json({ reports: out });
    }
    if (action === "msg_thread") {
      const id = String(req.body.conversation_id || "");
      if (!UUID.test(id)) return res.status(400).json({ error: "bad_conversation" });
      const [conv] = await db(`message_conversations?id=eq.${id}&select=*`);
      if (!conv || !(await canAccess(conv, p)))
        return res.status(404).json({ error: "not_found" });
      const ownState = await ownViewState(id, p.id);
      if (ownState.deleted_at)
        return res.status(404).json({ error: "not_found" });
      const msgs = await db(
        `messages?conversation_id=eq.${id}&select=id,sender_id,sender_role,body,created_at&order=created_at.asc&limit=500`);
      await ensureParticipant(id, p.id, senderRole(conv, p));
      await db(`message_participants?conversation_id=eq.${id}&user_id=eq.${p.id}`,
        { method: "PATCH", body: { last_read_at: new Date().toISOString() } })
        .catch(() => {});
      await db(`notifications?user_id=eq.${p.id}&link=eq.${encodeURIComponent(`/messages?c=${id}`)}&read_at=is.null`,
        { method: "PATCH", body: { read_at: new Date().toISOString() } })
        .catch(() => {});
      let title, subtitle, otherUserId = null, blocked = false;
      if (conv.kind === "provider") {
        const parts = await participantsOf(id);
        otherUserId = parts.map((x) => x.user_id).find((uid) => uid !== p.id) ||
          (conv.provider_user_id === p.id ? conv.created_by : conv.provider_user_id);
        const otherProv = await providerOf(otherUserId);
        title = otherProv?.display_name || await displayName(otherUserId);
        subtitle = otherProv
          ? [otherProv.city, otherProv.province].filter(Boolean).join(", ")
          : "Provider";
        blocked = (await blockedBetween(p.id, otherUserId))
          .some((b) => b.blocker_id === p.id);
      } else if (conv.provider_user_id === p.id) {
        title = "Drone Map Canada admin";
        subtitle = "Platform admin & your province desk";
      } else {
        const prov = await providerOf(conv.provider_user_id);
        title = prov?.display_name || await displayName(conv.provider_user_id);
        subtitle = prov
          ? [prov.city, prov.province].filter(Boolean).join(", ")
          : (conv.province || "");
        otherUserId = conv.provider_user_id;
      }
      const senderIds = [...new Set((msgs || []).map((m) => m.sender_id).filter(Boolean))];
      const [senderProvs, senderPilots, senderProfs, myProv, myPilot] =
        await Promise.all([
          senderIds.length ? db(`provider_profiles?user_id=in.(${senderIds.join(",")})&select=user_id,display_name,avatar_url`).catch(() => []) : [],
          senderIds.length ? db(`pilot_profiles?user_id=in.(${senderIds.join(",")})&select=user_id,display_name,photo_url`).catch(() => []) : [],
          senderIds.length ? db(`profiles?id=in.(${senderIds.join(",")})&select=id,display_name`).catch(() => []) : [],
          providerOf(p.id),
          db(`pilot_profiles?user_id=eq.${p.id}&select=display_name,photo_url`).catch(() => []),
        ]);
      const senderName = new Map(), senderAvatar = new Map();
      for (const x of senderProfs || []) senderName.set(x.id, x.display_name);
      for (const x of senderPilots || []) {
        senderName.set(x.user_id, x.display_name);
        if (x.photo_url) senderAvatar.set(x.user_id, x.photo_url);
      }
      for (const x of senderProvs || []) {
        senderName.set(x.user_id, x.display_name);
        if (x.avatar_url) senderAvatar.set(x.user_id, x.avatar_url);
      }
      const otherProv = otherUserId ? await providerOf(otherUserId) : null;
      const [otherPilot] = otherUserId ? await db(
        `pilot_profiles?user_id=eq.${otherUserId}&select=photo_url`).catch(() => []) : [];
      return res.status(200).json({
        conversation: { id: conv.id, kind: conv.kind, province: conv.province,
          provider_user_id: conv.provider_user_id, other_user_id: otherUserId,
          title, subtitle, blocked_by_me: blocked,
          archived: Boolean(ownState.archived_at),
          avatar_url: otherUserId
            ? (otherProv?.avatar_url || otherPilot?.photo_url || "")
            : "/logo.png",
          own_name: myProv?.display_name || myPilot?.[0]?.display_name ||
            p.display_name || "You",
          own_avatar_url: myProv?.avatar_url || myPilot?.[0]?.photo_url || "" },
        messages: (msgs || []).map((m) => ({ ...m, mine: m.sender_id === p.id,
          sender_name: m.sender_role === "platform_admin" ||
              m.sender_role === "province_admin"
            ? "Drone Map Canada admin"
            : (senderName.get(m.sender_id) || "Provider"),
          sender_avatar_url: m.sender_role === "platform_admin" ||
              m.sender_role === "province_admin"
            ? "/logo.png" : (senderAvatar.get(m.sender_id) || "") })),
      });
    }
    if (action === "msg_archive" || action === "msg_unarchive" ||
        action === "msg_delete") {
      const id = String(req.body.conversation_id || "");
      if (!UUID.test(id)) return res.status(400).json({ error: "bad_conversation" });
      const [conv] = await db(`message_conversations?id=eq.${id}&select=*`);
      if (!conv || !(await canAccess(conv, p)))
        return res.status(404).json({ error: "not_found" });
      await ensureParticipant(id, p.id, senderRole(conv, p));
      const now = new Date().toISOString();
      const patch = action === "msg_archive" ? { archived_at: now }
        : action === "msg_unarchive" ? { archived_at: null }
        : { deleted_at: now, archived_at: null };
      const updated = await db(
        `message_participants?conversation_id=eq.${id}&user_id=eq.${p.id}`,
        { method: "PATCH", prefer: "return=representation", body: patch });
      // Never report Saved for a 0-row patch (participant row missing
      // or archive/delete columns not installed yet).
      if (!updated?.length)
        throw httpErr(503, "That change couldn't be saved — please try again shortly.");
      return res.status(200).json({ ok: true,
        archived: action === "msg_archive",
        deleted: action === "msg_delete" });
    }
    if (action === "msg_block" || action === "msg_unblock") {
      let targetId = UUID.test(req.body.user_id || "") ? req.body.user_id : null;
      if (!targetId && UUID.test(req.body.conversation_id || "")) {
        const [conv] = await db(
          `message_conversations?id=eq.${req.body.conversation_id}&select=*`);
        if (!conv || !(await canAccess(conv, p)))
          return res.status(404).json({ error: "not_found" });
        const parts = await participantsOf(conv.id);
        targetId = parts.map((x) => x.user_id).find((uid) => uid !== p.id) ||
          (conv.provider_user_id === p.id ? conv.created_by : conv.provider_user_id);
      }
      if (!targetId || targetId === p.id)
        return res.status(400).json({ error: "target_required" });
      if (action === "msg_block") {
        await db("message_blocks?on_conflict=blocker_id,blocked_id", { method: "POST",
          prefer: "resolution=ignore-duplicates",
          body: { blocker_id: p.id, blocked_id: targetId } });
      } else {
        await db(`message_blocks?blocker_id=eq.${p.id}&blocked_id=eq.${targetId}`,
          { method: "DELETE" });
      }
      return res.status(200).json({ ok: true, blocked: action === "msg_block" });
    }
    if (action === "msg_send" || action === "msg_message_admin" ||
        action === "msg_admin_message_provider" ||
        action === "msg_message_provider") {
      const body = cleanBody(req.body.body);
      if (!body) return res.status(400).json({ error: "empty_message",
        message: "Write a message first." });
      let conv = null;
      if (action === "msg_send") {
        const id = String(req.body.conversation_id || "");
        if (!UUID.test(id)) return res.status(400).json({ error: "bad_conversation" });
        [conv] = await db(`message_conversations?id=eq.${id}&select=*`);
        if (!conv || !(await canAccess(conv, p)))
          return res.status(404).json({ error: "not_found" });
        if (conv.kind === "provider" && !isPlatform(p)) {
          const parts = await participantsOf(id);
          const otherId = parts.map((x) => x.user_id)
            .find((uid) => uid !== p.id) ||
            (conv.provider_user_id === p.id ? conv.created_by : conv.provider_user_id);
          if ((await blockedBetween(p.id, otherId)).length)
            return res.status(403).json({ error: "blocked",
              message: "Messaging is blocked between you and this provider." });
          const other = await profileOf(otherId);
          if (other && other.accept_provider_messages === false)
            return res.status(403).json({ error: "opted_out",
              message: "This provider has turned off messages from other providers." });
        }
      } else if (action === "msg_message_admin") {
        conv = await getOrCreateAdminThread(p.id, p);
        if (!conv.province) {
          const prov = await providerOf(p.id);
          if (prov?.province) {
            conv.province = prov.province;
            await db(`message_conversations?id=eq.${conv.id}`,
              { method: "PATCH", body: { province: prov.province } }).catch(() => {});
          }
        }
      } else if (action === "msg_message_provider") {
        const senderProv = await providerOf(p.id);
        if (!isAdminish(p) && (!senderProv || senderProv.suspended))
          return res.status(403).json({ error: "provider_only",
            message: "Provider messaging is for providers with a profile." });
        const { targetUserId, prov } = await resolveProviderTarget(req);
        if (!targetUserId)
          return res.status(400).json({ error: "target_required",
            message: "Choose a provider to message." });
        if (targetUserId === p.id)
          return res.status(400).json({ error: "self",
            message: "You can't message yourself." });
        if (!prov || !prov.verified || prov.suspended)
          return res.status(403).json({ error: "not_available",
            message: "That provider isn't available for messages." });
        // A province desk peer-messages only its own province
        // (matching msg_directory); for admin contact with an
        // opted-out provider the desk uses the admin thread.
        // Only the platform admin bypasses opt-in/blocks here.
        if (!isPlatform(p) && deskCode(p) && prov.province !== deskCode(p))
          return res.status(403).json({ error: "desk_scope",
            message: "Province desks can only message providers in their own province." });
        if (!isPlatform(p)) {
          const target = await profileOf(targetUserId);
          if (!target?.accept_provider_messages)
            return res.status(403).json({ error: "opted_out",
              message: "This provider has turned off messages from other providers." });
          if ((await blockedBetween(p.id, targetUserId)).length)
            return res.status(403).json({ error: "blocked",
              message: "Messaging is blocked between you and this provider." });
        }
        conv = await getOrCreateProviderThread(p, targetUserId);
      } else {
        if (!isAdminish(p))
          return res.status(403).json({ error: "admin_only" });
        let targetUserId = UUID.test(req.body.user_id || "") ? req.body.user_id : null;
        if (!targetUserId && UUID.test(req.body.provider_id || "")) {
          const [prov] = await db(
            `provider_profiles?id=eq.${req.body.provider_id}&select=user_id,province,display_name`);
          if (!prov?.user_id)
            return res.status(400).json({ error: "provider_no_account",
              message: "That provider hasn't created an account yet — use email/invite instead." });
          targetUserId = prov.user_id;
          if (!isPlatform(p) && prov.province !== deskCode(p))
            return res.status(403).json({ error: "desk_scope" });
        }
        if (!targetUserId)
          return res.status(400).json({ error: "target_required" });
        if (!isPlatform(p)) {
          // Resolve scope before getOrCreateAdminThread so a
          // cross-province attempt creates no thread/participant.
          const targetProv = await providerOf(targetUserId);
          if (!targetProv || targetProv.province !== deskCode(p))
            return res.status(403).json({ error: "desk_scope" });
        }
        conv = await getOrCreateAdminThread(targetUserId, p);
        if (!(await canAccess(conv, p)))
          return res.status(403).json({ error: "desk_scope" });
      }
      const msg = await postMessage(conv, p, body);
      return res.status(200).json({ ok: true, conversation_id: conv.id,
        message: { ...msg, mine: true } });
    }
    if (action === "msg_report") {
      const id = String(req.body.conversation_id || "");
      if (!UUID.test(id)) return res.status(400).json({ error: "bad_conversation" });
      const [conv] = await db(`message_conversations?id=eq.${id}&select=*`);
      if (!conv || !(await canAccess(conv, p)))
        return res.status(404).json({ error: "not_found" });
      await db("message_reports", { method: "POST", body: {
        conversation_id: id, reporter_id: p.id,
        reason: cleanBody(req.body.reason).slice(0, 500) || null } });
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: "unknown_action" });
  } catch (e) {
    if (e.migration || migrationPending(e))
      return res.status(503).json({ error: "migration_pending",
        message: "Messaging is being installed — please try again shortly." });
    console.error("messages failed", e);
    return res.status(e.status || 500).json({ error: "messages_failed",
      message: e.status ? e.message : "Messages couldn't load — please try again." });
  }
}
