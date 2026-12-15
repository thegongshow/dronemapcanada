// Shared Stripe Connect helpers: create/reuse an Express account for a
// user, mint a hosted onboarding link (link your financial institution),
// and email that setup link to new providers / provincial admins.
import { db, stripe, siteUrl } from "./_lib.js";
import { sendEmail, payoutSetupEmail } from "./_email.js";

export async function ensureConnectAccount(userId, email) {
  const [existing] = await db(
    `provider_payout_accounts?user_id=eq.${userId}&select=*`);
  if (existing?.stripe_account_id) return existing;
  const account = await stripe("accounts", {
    type: "express",
    country: "CA",
    email,
    capabilities: { transfers: { requested: true } },
    metadata: { supabase_user_id: userId },
  });
  await db("provider_payout_accounts", {
    method: "POST",
    prefer: "resolution=merge-duplicates",
    body: { user_id: userId, stripe_account_id: account.id },
  });
  return { user_id: userId, stripe_account_id: account.id,
           stripe_onboarding_complete: false };
}

export async function connectOnboardingLink(accountId, returnPath) {
  const path = returnPath || "/#/provider";
  const link = await stripe("account_links", {
    account: accountId,
    type: "account_onboarding",
    refresh_url: `${siteUrl()}${path}?stripe=refresh`,
    return_url: `${siteUrl()}${path}?stripe=return`,
  });
  return link.url;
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
