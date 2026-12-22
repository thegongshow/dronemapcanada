# Drone Map Canada — Stripe chargeback / refund SOP

Code handles the common paths automatically (Build 2026-12-21a):
webhook dedupe retries, inquiry (`warning_*`) vs chargeback, won/lost/
`charge_refunded` dispute closure, automatic provider/province transfer
reversals on dispute-lost and full/partial refunds, payout zeroing,
paid-unmatched checkout auto-refund, failed-refund flagging, early
fraud warning and connected payout-failure alerts, email outbox retry.

## When a chargeback opens
1. Admin alert email arrives. Do not refund/release in Admin.
2. In Stripe Dashboard → Payments → dispute: read reason + evidence
   deadline. Submit evidence before the deadline (booking record,
   completion details, candidate communications, terms acceptance).
3. Transfers are NOT reversed while the dispute is open. If won, the
   booking restores automatically. If lost, code reverses provider +
   province transfers and zeroes the payout.

## If reversal fails
Webhook returns 500 and Stripe retries; dedupe claim is marked failed,
not processed. Check Vercel logs for `webhook handler error`, fix the
cause (usually connected-account balance), then use Stripe Dashboard →
Webhooks → resend the event. Manual fallback: Dashboard → Connect →
Transfers → reverse each transfer for the booking transfer group
`booking_<id>`, then verify payout row is refunded/zeroed.

## Refunds
- Candidate dispute: Admin → Resolve dispute. Full refund reverses
  transfers first. Partial after release is refused in Admin (manual
  Stripe partial refund is supported by webhook: proportional reversal
  + reduced payout).
- Dashboard refunds are safe: webhook records cumulative amount,
  reverses proportionally, and cron retries the reduced payout.
- Failed refund: booking is flagged `stripe_refund_failed`; retry from
  Admin after checking the candidate's payment method with Stripe.

## Required Dashboard webhook events (live + test)
Platform destination (secret in STRIPE_WEBHOOK_SECRET):
checkout.session.completed, checkout.session.async_payment_succeeded,
checkout.session.async_payment_failed, checkout.session.expired,
charge.dispute.created, charge.dispute.updated,
charge.dispute.closed, charge.refunded, refund.updated,
radar.early_fraud_warning.created.
Connect destination — "Events on connected accounts", same URL
(secret in STRIPE_WEBHOOK_SECRET_CONNECT): account.updated,
payout.failed. account.updated refreshes stripe_onboarding_complete
from the account's stripe_transfers capability for every user row
sharing that Stripe account.
Accounts-v2 thin events keep their own destination +
STRIPE_WEBHOOK_SECRET_V2. The endpoint verifies against all three
secrets, so destinations can share the URL; test and live secrets
must never be mixed in one environment.

## First real booking
Monitor payment → webhook 200 → receipt PDF/ICS → completion →
70/25 transfers (transfer group booking_<id>) → payout emails.
Platform retains 5% minus Stripe fee. Any alert email naming a state
(mismatch/unmatched/failed) means check Stripe before manual action.
