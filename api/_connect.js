// Shared Stripe Connect helpers: create/reuse an Express account for a
// user, mint a hosted onboarding link (link your financial institution),
// and email that setup link to new providers / provincial admins.
import { db, stripe, siteUrl } from "./_lib.js";
import { sendEmail, payoutSetupEmail } from "./_email.js";

export async function ensureConnectAccount(userId, email) {
  let existing = null;
  try {
    [existing] = await db(
      `provider_payout_accounts?user_id=eq.${userId}&select=*`);
  } catch (e) {
    // Table/grant drift must not block onboarding; the insert below is
    // best-effort too, and release-payout reports lookup errors.
    console.error("payout account lookup", e);
  }
  if (existing?.stripe_account_id) return existing;
  let account;
  try {
    account = await stripe("accounts", {
      type: "express",
      country: "CA",
      email,
      capabilities: { transfers: { requested: true } },
      business_profile: {
        product_description:
          "Drone flight review / RPAS training services via Drone Map Canada",
        url: siteUrl(),
      },
      metadata: { supabase_user_id: userId },
    }, { idempotencyKey: `connect-acct-${userId}` });
  } catch (e) {
    // Dashboard Connect configuration can reject explicit capabilities;
    // retry minimal and let the platform configuration choose.
    console.error("connect account create, retrying minimal", e);
    account = await stripe("accounts", {
      type: "express",
      country: "CA",
      email,
      metadata: { supabase_user_id: userId },
    }, { idempotencyKey: `connect-acct-min-${userId}` });
  }
  try {
    await db("provider_payout_accounts?on_conflict=user_id", {
      method: "POST",
      prefer: "resolution=merge-duplicates",
      body: { user_id: userId, stripe_account_id: account.id },
    });
  } catch (e) {
    console.error("payout account save", e);
  }
  return { user_id: userId, stripe_account_id: account.id,
           stripe_onboarding_complete: false };
}

export async function connectOnboardingLink(accountId, returnPath) {
  const path = returnPath || "/#/provider";
  try {
    const link = await stripe("account_links", {
      account: accountId,
      type: "account_onboarding",
      refresh_url: `${siteUrl()}${path}?stripe=refresh`,
      return_url: `${siteUrl()}${path}?stripe=return`,
    });
    return link.url;
  } catch (e) {
    console.error("account link, retrying plain return url", e);
    const link = await stripe("account_links", {
      account: accountId,
      type: "account_onboarding",
      refresh_url: siteUrl(),
      return_url: siteUrl(),
    });
    return link.url;
  }
}

// Email the payout-setup (link your bank) link. Creates the Connect
// account if needed. No-op email until RESEND_API_KEY is set; never throws.
export async function emailPayoutSetup({ userId, email, name, role, province }) {
  try {
    if (!userId || !email) return { sent: false, skipped: "no_recipient" };
    const acct = await ensureConnectAccount(userId, email);
    if (acct.stripe_onboarding_complete)
      return { sent: false, skipped: "already_complete" };
    const returnPath = role === "province_admin" ? "/#/admin" : "/#/provider";
    const url = await connectOnboardingLink(acct.stripe_account_id, returnPath);
    return await sendEmail({ to: email,
      ...payoutSetupEmail({ name, role, province, url }) });
  } catch (e) {
    console.error("payout setup email", e);
    return { sent: false, error: String(e.message || e) };
  }
}
