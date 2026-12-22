// Shared Stripe Connect helpers (Accounts v2): create/reuse a recipient
// connected account for a user, mint a hosted onboarding link (link your
// financial institution), track onboarding completion, and email the
// payout-setup prompt to new providers / provincial admins.
//
// Accounts v1 (type:"express") is rejected for new Connect platforms, so
// accounts are created via POST /v2/core/accounts with the `recipient`
// configuration + stripe_balance.stripe_transfers capability (the account
// only receives 70%/25% transfers; the platform is merchant of record and
// collects fees/losses). Onboarding links use POST /v2/core/account_links.
// Payouts still move via the v1 Transfers API (destination = acct id),
// which is unchanged for v2 recipient accounts.
import { db, stripeV2, stripeV2Get, siteUrl } from "./_lib.js";
import { sendEmail, payoutSetupEmail } from "./_email.js";

async function savePayoutAccount(userId, accountId, complete) {
  try {
    await db("provider_payout_accounts?on_conflict=user_id", {
      method: "POST",
      prefer: "resolution=merge-duplicates",
      body: { user_id: userId, stripe_account_id: accountId,
              ...(complete !== undefined
                ? { stripe_onboarding_complete: complete } : {}) },
    });
  } catch (e) {
    // Table/grant drift must not block onboarding; release-payout
    // re-checks status with Stripe directly.
    console.error("payout account save", e);
  }
}

// Retrieve a v2 account and derive onboarding completion: the
// stripe_transfers capability is active once identity + bank details are
// verified. Returns null if Stripe can't return it (e.g. a legacy v1
// account id, which v2 endpoints reject).
export async function fetchConnectStatus(accountId) {
  try {
    const account = await stripeV2Get(`core/accounts/${accountId}`,
      ["configuration.recipient", "requirements"]);
    const cap = account?.configuration?.recipient?.capabilities
      ?.stripe_balance?.stripe_transfers;
    // A missing capability object is unknown, not proof of incomplete
    // onboarding. Returning complete:false here let a shape/include
    // hiccup overwrite a previously verified linked status (Robin
    // showed Stripe incomplete while Admin/payouts were linked).
    if (!cap?.status) return null;
    return { account, complete: cap.status === "active",
             capabilityStatus: cap.status };
  } catch (e) {
    console.error("connect status lookup", accountId, e);
    return null;
  }
}

// Refresh + persist stripe_onboarding_complete from Stripe (webhooks can
// lag or, for v2 thin events, need a separate event destination).
// Returns the (possibly updated) payout-account row.
export async function refreshOnboardingStatus(acct) {
  if (!acct?.stripe_account_id) return acct;
  const status = await fetchConnectStatus(acct.stripe_account_id);
  if (!status) return acct;
  if (Boolean(acct.stripe_onboarding_complete) !== status.complete) {
    acct = { ...acct, stripe_onboarding_complete: status.complete };
    if (acct.user_id)
      await savePayoutAccount(acct.user_id, acct.stripe_account_id, status.complete);
  }
  return acct;
}

// Read-only status for the payout panel on page load: never creates a
// Connect account or mints a link. Refreshes completion from Stripe so
// returning from hosted onboarding shows linked right away.
export async function getConnectStatus(userId) {
  let existing = null;
  try {
    [existing] = await db(
      `provider_payout_accounts?user_id=eq.${userId}&select=*`);
  } catch (e) {
    console.error("payout account lookup", e);
  }
  if (!existing?.stripe_account_id)
    return { linked: false, complete: false };
  const refreshed = await refreshOnboardingStatus(existing);
  return { linked: true,
           complete: Boolean(refreshed.stripe_onboarding_complete) };
}

export async function ensureConnectAccount(userId, email, name) {
  let existing = null;
  try {
    [existing] = await db(
      `provider_payout_accounts?user_id=eq.${userId}&select=*`);
  } catch (e) {
    console.error("payout account lookup", e);
  }
  if (existing?.stripe_account_id) {
    // Reuse only if it's a v2 account; a stored v1 id (created before
    // this migration, if any) can't onboard via v2 account links.
    const status = await fetchConnectStatus(existing.stripe_account_id);
    if (status)
      return { ...existing, stripe_onboarding_complete: status.complete };
    if (existing.stripe_onboarding_complete)
      throw new Error("Stripe status temporarily unavailable; existing linked account preserved");
    console.warn("stored Connect account not usable via v2, recreating",
      existing.stripe_account_id);
  }
  const account = await stripeV2("core/accounts", {
    contact_email: email,
    display_name: name || email,
    dashboard: "express",
    identity: { country: "ca" },
    defaults: { responsibilities: {
      fees_collector: "application",
      losses_collector: "application",
    } },
    configuration: { recipient: { capabilities: {
      stripe_balance: { stripe_transfers: { requested: true } },
    } } },
    metadata: { supabase_user_id: userId },
    include: ["configuration.recipient", "identity", "requirements"],
  }, { idempotencyKey: `connect-acct-v2-${userId}-${
      existing?.stripe_account_id
        ? existing.stripe_account_id.slice(-8)
        : "initial"}` });
  await savePayoutAccount(userId, account.id, false);
  return { user_id: userId, stripe_account_id: account.id,
           stripe_onboarding_complete: false };
}

export async function connectOnboardingLink(accountId, returnPath) {
  const path = returnPath || "/provider";
  const link = (refresh_url, return_url) => stripeV2("core/account_links", {
    account: accountId,
    use_case: {
      type: "account_onboarding",
      account_onboarding: {
        configurations: ["recipient"],
        refresh_url,
        return_url,
      },
    },
  });
  try {
    return (await link(`${siteUrl()}${path}?stripe=refresh`,
                       `${siteUrl()}${path}?stripe=return`)).url;
  } catch (e) {
    console.error("account link, retrying plain return url", e);
    return (await link(siteUrl(), siteUrl())).url;
  }
}

// Email the payout-setup prompt. Account-link URLs are single-use and
// expire in minutes, and Stripe says not to email them — so the email
// points at the signed-in desk/studio, where "Set up payouts" mints a
// fresh link. Creates the Connect account if needed. No-op email until
// RESEND_API_KEY is set; never throws.
export async function emailPayoutSetup({ userId, email, name, role, province }) {
  try {
    if (!userId || !email) return { sent: false, skipped: "no_recipient" };
    const acct = await ensureConnectAccount(userId, email, name);
    if (acct.stripe_onboarding_complete)
      return { sent: false, skipped: "already_complete" };
    const returnPath = role === "province_admin" ? "/admin" : "/provider";
    return await sendEmail({ to: email,
      ...payoutSetupEmail({ name, role, province,
                            url: `${siteUrl()}${returnPath}` }) });
  } catch (e) {
    console.error("payout setup email", e);
    return { sent: false, error: String(e.message || e) };
  }
}

// Share one Stripe Connect account between two Drone Map Canada users
// (e.g. Scott's reviewer login and the on@ Ontario desk login are the
// same person): copy the source user's stripe_account_id onto the
// target user's payout-account row, so the 70% provider share and the
// 25% province share both transfer to the same Stripe account / bank.
// provider_payout_accounts is keyed by user_id with no uniqueness on
// stripe_account_id, so both rows can point at one account; release
// already sends two transfers with distinct share metadata and
// idempotency keys. Onboarding either login completes both. The
// target's previous account (if any) is only un-associated, never
// deleted at Stripe. Throws if the copy cannot be verified persisted.
export async function sharePayoutAccount(sourceUserId, targetUserId,
    { force = false } = {}) {
  const [source] = await db(
    `provider_payout_accounts?user_id=eq.${sourceUserId}&select=*`);
  if (!source?.stripe_account_id) {
    const e = new Error("source_not_linked: the provider has no Stripe payout account yet");
    e.status = 409; throw e;
  }
  const refreshedSource = await refreshOnboardingStatus(source);
  const complete = Boolean(refreshedSource.stripe_onboarding_complete);
  let [target] = await db(
    `provider_payout_accounts?user_id=eq.${targetUserId}&select=*`);
  if (target?.stripe_account_id === source.stripe_account_id) {
    if (Boolean(target.stripe_onboarding_complete) !== complete)
      await savePayoutAccount(targetUserId, source.stripe_account_id, complete);
    return { shared: true, already_shared: true, replaced: false,
             complete, account_tail: "…" + source.stripe_account_id.slice(-8) };
  }
  let replaced = false;
  if (target?.stripe_account_id) {
    target = await refreshOnboardingStatus(target);
    if (target.stripe_onboarding_complete && !force) {
      const e = new Error("target_already_linked: the desk already has a completed Stripe account — confirm to replace it with the provider's account");
      e.status = 409; throw e;
    }
    replaced = true;
  }
  await savePayoutAccount(targetUserId, source.stripe_account_id, complete);
  const [check] = await db(
    `provider_payout_accounts?user_id=eq.${targetUserId}&select=*`);
  if (check?.stripe_account_id !== source.stripe_account_id)
    throw new Error("share_failed: payout account copy was not saved");
  return { shared: true, already_shared: false, replaced, complete,
           account_tail: "…" + source.stripe_account_id.slice(-8) };
}

// Unlink a user's Stripe payout account from Drone Map Canada: removes
// our association row so the next "Set up payouts" creates/links a fresh
// account. The Stripe account itself is not deleted (balance/history
// stay with Stripe); pending shares simply can't release until a new
// account is linked. Returns { unlinked, was_complete }.
export async function unlinkConnectAccount(userId) {
  let existing = null;
  [existing] = await db(
    `provider_payout_accounts?user_id=eq.${userId}&select=*`);
  if (!existing?.stripe_account_id)
    return { unlinked: false, was_complete: false };
  const deleted = await db(
    `provider_payout_accounts?user_id=eq.${userId}`,
    { method: "DELETE", prefer: "return=representation" });
  if (!Array.isArray(deleted) || !deleted.length)
    throw new Error("unlink_failed: payout account row was not removed");
  return { unlinked: true,
           was_complete: Boolean(existing.stripe_onboarding_complete) };
}
