// In-account messaging, Phase 1: provider <-> admin (platform admin
// all provinces; province desk own province only). Folded into
// /api/claim-provider msg_* actions (Vercel function cap).
// Phase 2 ready: kind='provider' conversations, participants,
// blocks/reports, profiles.accept_provider_messages (default OFF).
// Server-side only; tables have RLS with no anon/authenticated grants.
// Graceful migration_pending until 2026-12-20-in-account-messaging.sql runs.
import { db } from "./_lib.js";
import { sendEmail, newMessageEmail } from "./_email.js";
import { logAudit } from "./_audit.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cleanBody = (v) => String(v ?? "")
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
  .trim().slice(0, 4000);
const migrationPending = (e) =>
  /message_conversations|message_participants|public\.messages|accept_provider_messages|schema cache|does not exist/i
    .test(e?.message || "");

async function me(user) {
  const [p] = await db(
    `profiles?id=eq.${user.id}&select=id,email,display_name,role,province_admin_code`);
  return p || { id: user.id, email: user.email, role: "candidate" };
}
const isPlatform = (p) => p?.role === "platform_admin";
const deskCode = (p) => p?.province_admin_code ||
  (p?.role === "province_admin" ? null : null);

async function providerOf(userId) {
  const [prov] = await db(
    `provider_profiles?user_id=eq.${userId}&select=id,display_name,city,province,verified,suspended`)
    .catch(() => []);
  return prov || null;
}

// Who may see/reply in a Phase 1 admin thread.
function canAccess(conv, p) {
  if (!conv) return false;
  if (conv.kind !== "admin") return false; // provider threads: phase 2
  if (conv.provider_user_id === p.id) return true;
  if (isPlatform(p)) return true;
  const code = deskCode(p);
  return Boolean(code && conv.province === code);
}
function senderRole(conv, p) {
  if (conv.provider_user_id === p.id) return "provider";
  if (isPlatform(p)) return "platform_admin";
  return "province_admin";
}

async function ensureParticipant(convId, userId, roleLabel) {
  await db("message_participants", { method: "POST",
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

async function notify({ conv, sender, senderLabel, recipientEmail, recipientName }) {
  if (!recipientEmail) return;
  try {
    await sendEmail({ to: recipientEmail,
      ...newMessageEmail({ name: recipientName, fromLabel: senderLabel,
        conversationId: conv.id }) });
  } catch (e) { console.warn("message notify skipped:", e.message); }
}

async function postMessage(conv, p, body) {
  // Rate limit: 30 messages/hour/sender.
  const since = new Date(Date.now() - 3600e3).toISOString();
  const recent = await db(
    `messages?sender_id=eq.${p.id}&created_at=gte.${encodeURIComponent(since)}&select=id&limit=31`)
    .catch(() => []);
  if ((recent || []).length >= 30) {
    const err = new Error("Too many messages — please wait a bit before sending more.");
    err.status = 429; throw err;
  }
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
  // Email notification (no body content, link to inbox only).
  if (role === "provider") {
    const prov = await providerOf(p.id);
    const label = prov?.display_name || p.display_name || "A provider";
    await notify({ conv, sender: p, senderLabel: label,
      recipientEmail: "admin@dronemapcanada.ca", recipientName: "Drone Map Canada admin" });
    if (conv.province) {
      const [desk] = await db(
        `provinces?code=eq.${conv.province}&select=admin_email,admin_name`).catch(() => []);
      if (desk?.admin_email &&
          desk.admin_email.toLowerCase() !== "admin@dronemapcanada.ca")
        await notify({ conv, sender: p, senderLabel: label,
          recipientEmail: desk.admin_email, recipientName: desk.admin_name });
    }
  } else {
    const [target] = await db(
      `profiles?id=eq.${conv.provider_user_id}&select=email,display_name`).catch(() => []);
    await notify({ conv, sender: p,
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

async function threadSummaries(p) {
  let convs;
  if (isPlatform(p)) {
    convs = await db("message_conversations?kind=eq.admin&select=*&order=last_message_at.desc&limit=200");
  } else if (deskCode(p)) {
    convs = await db(`message_conversations?kind=eq.admin&or=(provider_user_id.eq.${p.id},province.eq.${deskCode(p)})&select=*&order=last_message_at.desc&limit=200`);
  } else {
    convs = await db(`message_conversations?kind=eq.admin&provider_user_id=eq.${p.id}&select=*&order=last_message_at.desc&limit=50`);
  }
  convs = convs || [];
  if (!convs.length) return { conversations: [], unread: 0 };
  const ids = convs.map((c) => c.id).join(",");
  const [msgs, parts, providers, profiles] = await Promise.all([
    db(`messages?conversation_id=in.(${ids})&select=id,conversation_id,sender_id,sender_role,body,created_at&order=created_at.desc&limit=1000`).catch(() => []),
    db(`message_participants?conversation_id=in.(${ids})&user_id=eq.${p.id}&select=conversation_id,last_read_at`).catch(() => []),
    db("provider_profiles?select=user_id,display_name,city,province,verified").catch(() => []),
    db("profiles?select=id,email,display_name,role").catch(() => []),
  ]);
  const readAt = new Map((parts || []).map((x) => [x.conversation_id, x.last_read_at]));
  const provByUser = new Map((providers || []).filter((x) => x.user_id)
    .map((x) => [x.user_id, x]));
  const profById = new Map((profiles || []).map((x) => [x.id, x]));
  let unreadTotal = 0;
  const conversations = convs.map((c) => {
    const mine = (msgs || []).filter((m) => m.conversation_id === c.id);
    const last = mine[0] || null;
    const seen = readAt.get(c.id);
    const unread = mine.filter((m) => m.sender_id !== p.id &&
      (!seen || m.created_at > seen)).length;
    unreadTotal += unread;
    const prov = provByUser.get(c.provider_user_id);
    const prof = profById.get(c.provider_user_id);
    const isMine = c.provider_user_id === p.id;
    return {
      id: c.id, kind: c.kind, province: c.province,
      provider_user_id: c.provider_user_id,
      title: isMine ? "Drone Map Canada admin"
        : (prov?.display_name || prof?.display_name || prof?.email || "Provider"),
      subtitle: isMine ? "Platform admin & your province desk"
        : [prov?.city, prov?.province || c.province].filter(Boolean).join(", "),
      provider_name: prov?.display_name || prof?.display_name || null,
      provider_email: (isPlatform(p) || deskCode(p)) ? (prof?.email || null) : null,
      last_message_at: c.last_message_at,
      last_preview: last ? last.body.slice(0, 140) : "",
      last_sender_role: last?.sender_role || null,
      unread,
    };
  });
  return { conversations, unread: unreadTotal };
}

// Actions: msg_unread, msg_list, msg_thread, msg_send (reply),
// msg_message_admin (provider -> admin, creates thread),
// msg_admin_message_provider (admin/desk -> provider by user_id or
// provider_id), msg_settings_get/set (accept_provider_messages).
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
    if (action === "msg_unread" || action === "msg_list") {
      const out = await threadSummaries(p);
      return res.status(200).json(action === "msg_unread"
        ? { unread: out.unread } : out);
    }
    if (action === "msg_thread") {
      const id = String(req.body.conversation_id || "");
      if (!UUID.test(id)) return res.status(400).json({ error: "bad_conversation" });
      const [conv] = await db(`message_conversations?id=eq.${id}&select=*`);
      if (!conv || !canAccess(conv, p))
        return res.status(404).json({ error: "not_found" });
      const msgs = await db(
        `messages?conversation_id=eq.${id}&select=id,sender_id,sender_role,body,created_at&order=created_at.asc&limit=500`);
      await ensureParticipant(id, p.id, senderRole(conv, p));
      await db(`message_participants?conversation_id=eq.${id}&user_id=eq.${p.id}`,
        { method: "PATCH", body: { last_read_at: new Date().toISOString() } })
        .catch(() => {});
      const prov = await providerOf(conv.provider_user_id);
      const [prof] = await db(
        `profiles?id=eq.${conv.provider_user_id}&select=email,display_name`).catch(() => []);
      const isMine = conv.provider_user_id === p.id;
      return res.status(200).json({
        conversation: { id: conv.id, kind: conv.kind, province: conv.province,
          provider_user_id: conv.provider_user_id,
          title: isMine ? "Drone Map Canada admin"
            : (prov?.display_name || prof?.display_name || "Provider"),
          subtitle: isMine ? "Platform admin & your province desk"
            : [prov?.city, prov?.province || conv.province].filter(Boolean).join(", ") },
        messages: (msgs || []).map((m) => ({ ...m, mine: m.sender_id === p.id })),
      });
    }
    if (action === "msg_send" || action === "msg_message_admin" ||
        action === "msg_admin_message_provider") {
      const body = cleanBody(req.body.body);
      if (!body) return res.status(400).json({ error: "empty_message",
        message: "Write a message first." });
      let conv = null;
      if (action === "msg_send") {
        const id = String(req.body.conversation_id || "");
        if (!UUID.test(id)) return res.status(400).json({ error: "bad_conversation" });
        [conv] = await db(`message_conversations?id=eq.${id}&select=*`);
        if (!conv || !canAccess(conv, p))
          return res.status(404).json({ error: "not_found" });
      } else if (action === "msg_message_admin") {
        // Any signed-in provider (or candidate becoming one) messages admin.
        conv = await getOrCreateAdminThread(p.id, p);
        if (!conv.province) {
          const prov = await providerOf(p.id);
          if (prov?.province) {
            conv.province = prov.province;
            await db(`message_conversations?id=eq.${conv.id}`,
              { method: "PATCH", body: { province: prov.province } }).catch(() => {});
          }
        }
      } else {
        if (!isPlatform(p) && !deskCode(p))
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
        conv = await getOrCreateAdminThread(targetUserId, p);
        if (!canAccess(conv, p))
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
      if (!conv || !canAccess(conv, p))
        return res.status(404).json({ error: "not_found" });
      await db("message_reports", { method: "POST", body: {
        conversation_id: id, reporter_id: p.id,
        reason: cleanBody(req.body.reason).slice(0, 500) || null } });
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: "unknown_action" });
  } catch (e) {
    if (migrationPending(e))
      return res.status(503).json({ error: "migration_pending",
        message: "Messaging is being installed — please try again shortly." });
    console.error("messages failed", e);
    return res.status(e.status || 500).json({ error: "messages_failed",
      message: e.status ? e.message : "Messages couldn't load — please try again." });
  }
}
