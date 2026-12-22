# Drone Map Canada — Stripe thorough audit (no real money)

Date: 2026-12-21. Code audited: `index.html` build marker
**Build 2026-12-20cu** (matches the requested head; the local snapshot is
not a git checkout, so commit `b95d35f` itself could not be verified
locally). Nothing was pushed, no Stripe/Supabase/Resend live or test-mode
API was called, no secrets were read, no provider was emailed.

## How it was tested

`tests/stripe-audit.test.mjs` (new, wired into `npm test`) mocks
`fetch` entirely — fabricated IDs, `sk_test_simulation_only`, no network.
It drives the real handlers: `create-checkout`, `stripe-webhook`,
`_confirm`, `complete-booking`, `_release`, `adminResolveDispute`, plus
`_fees`, `_rentals`, receipt PDF/ICS generation.

Result: **37 new checks pass, 7 known gaps documented** (asserting
current undesired behaviour so a fix breaks the check). Full suite:
**125 checks pass** (`npm test`, exit 0).

## Pass

- **Split math** (`api/_fees.js`): 70/25/5 on service+rental+tax, no
  customer platform fee, remainder method sums exactly incl. odd/tiny
  cents; legacy customer-fee bookings keep 70/30 + retained fee;
  partial refunds reduce the split base first. Platform 5% covers the
  estimated 2.9%+30¢ Stripe fee only above ≈$14.29 total.
- **Checkout** (`api/create-checkout.js`): tax lines (GST/PST from
  provider rates, only with charge_taxes + tax number), no-tax path
  (single line item, supplier tax number withheld), drone rental
  hourly ceil-billing + snapshot + terms-ack gate + ROC-A refusal,
  suspended/unverified refusal, slot-conflict 409 with no Stripe call,
  `transfer_group=booking_<id>`, split metadata, 1-hour expiry,
  WeChat excluded and no `payment_method_types` allowlist (card /
  Apple Pay / Google Pay / Link come from Dashboard settings), Stripe
  create failure cancels the pending booking.
- **Webhook** (`api/stripe-webhook.js`): HMAC signature + 5-min
  tolerance, livemode mismatch ignored, duplicate event acked,
  paid checkout → scheduled + candidate receipt (PDF+ICS) + provider +
  admin emails, expired/async-failed → cancelled, amount/currency
  mismatch refused on confirm, chargeback created → disputed + alert,
  won → restored, lost → cancelled + payout refunded, partial refund
  → cumulative recorded + payout split reduced, full refund after
  completion → disputed for manual reversal.
- **Receipt/calendar** (`api/_email.js`): PDF is a valid %PDF-1.4 with
  supplier name/tax number, rental row, tax rows, total; ICS is
  floating local time with correct duration, candidate copy carries
  no phone/notes, provider copy does.
- **Completion → payout** (`api/complete-booking.js`, `api/_release.js`):
  attestation + validation gates, immediate release of 70% provider /
  25% province with `source_transaction` = original charge,
  idempotency keys, 5% retained on platform, inactive Connect
  capability blocks release, missing province admin holds 25% pending
  (provider still paid), disputed and self-bookings cannot release.
- **Disputes** (`api/_bookings.js`): claim-before-Stripe, full refund
  reverses transfers before refunding, partial-after-release refused,
  Stripe-originated disputes blocked from Admin resolution, refund
  failure after reversals returns 500 and clears the claim for retry,
  candidate can dispute even after payout released.

## Fail / gaps (fix before advertising; ordered by severity)

1. **Webhook dedupe poisons retries** (`stripe-webhook.js:76`):
   `payment_events` row is inserted *before* handling; if handling
   throws (500 so Stripe retries), the retry hits the dedupe row and
   is acked as `duplicate` without ever being processed. Checkout has
   the confirm-booking fallback; dispute/refund events do not.
   Fix: record processed-at/status, delete-or-mark-failed on error,
   or insert only after success.
2. **Live webhook event list is incomplete** (per `ACCOUNT_TRACKER.md`:
   checkout completed, account updated, dispute created, refunded).
   Missing vs. code: `checkout.session.async_payment_succeeded`,
   `checkout.session.async_payment_failed`, `checkout.session.expired`,
   `charge.dispute.closed`. Without dispute.closed a won/lost
   chargeback never updates the booking. Verify in Dashboard; also
   verify the Accounts-v2 thin-event destination + `STRIPE_WEBHOOK_SECRET_V2`.
3. **Re-dispute cannot be resolved**: candidate dispute patch does not
   clear `dispute_resolution`; admin claim requires it `is.null`, so a
   second dispute on the same booking 409s forever as
   "resolution_in_progress". Clear it on dispute raise (and on
   chargeback-created).
4. **`warning_closed` treated as lost**: an inquiry closed with no
   chargeback cancels the booking and marks payout refunded. Also
   `charge_refunded` dispute status is unhandled (booking stays
   disputed). Handle inquiry/warning statuses separately.
5. **Prior-refund guard is DB-only**: `adminResolveDispute` reads
   `pi.latest_charge` expecting an object; Stripe returns an ID string
   unless expanded, so refunds made directly in Stripe (with a missed
   webhook) are invisible and remaining-amount math can over-refund
   until Stripe itself rejects. Expand `latest_charge` or fetch charge.
6. **Partially-refunded payouts are not cron-retried**:
   `release-payout.js` daily cron query covers pending/held/failed and
   paid-with-held-admin, not `partially_refunded`. A partial refund
   resolved after completion leaves the reduced payout unreleased
   until a manual payout_id release / candidate confirm / re-complete.
   Also dispute-refund resolution itself triggers no release.
7. **No automatic transfer reversal on chargeback/full-refund after
   release**: booking/payout state updates + admin email only;
   provider/province keep transfers until manual reversal in Stripe
   while Stripe debits the platform. Needs a documented manual SOP or
   code reversal. Same for dispute-lost payout amounts (status only,
   amounts not zeroed).
8. **Email is fire-and-forget**: receipt/provider/admin/payout emails
   have no outbox/retry or idempotency key; if Resend fails after the
   booking flips to scheduled, the receipt (PDF/ICS) is lost (duplicate
   webhook is a no-op). Payout emails can also duplicate on retry.
9. **Receipt PDF truncates every value at 42 chars** (location notes,
   rental terms, long supplier/service names) and has no invoice date,
   payment method, or supplier address beyond city/province — confirm
   GST/HST ITC sufficiency with the tax review. Rental row + subtotal
   (which already includes rental) can read as double-counting.
10. **Smaller items**: no `refund.updated`/failed-refund handling
    (test card 4000000000005126), no early-fraud-warning handling, no
    connected-account payout-failure visibility; paid-but-unmatched
    checkout (amount mismatch / cancelled race) only alerts admin, no
    auto-refund; guest candidates must create an account with the same
    email to dispute; checkout metadata values (service title/provider
    name) are not length-capped at Stripe's 500-char limit; slot
    conflict check is read-then-insert with no DB unique constraint
    (race); transfer idempotency keys expire in 24h while a failed
    transfer-ID persist could allow a duplicate transfer after that;
    Ontario/Scott live Connect onboarding was still outstanding in the
    tracker (2026-12-16) — verify current state before an ON booking.

## Exact browser / Stripe Dashboard steps still needed

Production uses live keys, so a true test-mode run needs an isolated
environment — do **not** swap production keys and do not use test cards
in live mode.

1. **Isolation**: Vercel Preview deployment with Preview-only env:
   `STRIPE_SECRET_KEY=sk_test_…`, publishable test key, a *separate*
   Supabase project (schema + migrations) or at minimum test-only
   provider/candidate accounts and mailboxes Robin controls, and
   Resend pointed at those mailboxes only. Set `SITE_URL` to the
   preview URL.
2. **Stripe Dashboard (test mode)**: Developers → Webhooks → Add
   endpoint `https://<preview>/api/stripe-webhook` with events
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `checkout.session.async_payment_failed`, `checkout.session.expired`,
   `account.updated`, `charge.dispute.created`, `charge.dispute.closed`,
   `charge.refunded`; put its signing secret in Preview
   `STRIPE_WEBHOOK_SECRET`. Add the Accounts-v2 thin-event destination
   if used live, secret in `STRIPE_WEBHOOK_SECRET_V2`.
   Settings → Payments: confirm card + Apple Pay + Google Pay + Link
   enabled, Klarna/WeChat off, matching live.
3. **Connect test onboarding**: as test provider and test province
   admin, complete hosted onboarding with Stripe test bank details;
   confirm dashboard shows transfers capability active and the site
   shows linked. Repeat with onboarding abandoned → completion must
   leave payout pending, then finish onboarding and release via
   Admin/cron.
4. **Checkout matrix** (any future expiry, any CVC): success
   `4242 4242 4242 4242` for (a) tax+rental, (b) no-tax, (c) guest,
   (d) signed-in; decline `4000 0000 0000 0002`; insufficient funds
   `4000 0000 0000 9995`; 3DS `4000 0025 0000 3155` (complete and
   abandon). Verify each: booking status, webhook 200 in Dashboard →
   Webhooks → event log, receipt email + PDF + ICS open correctly,
   slot freed after decline/expiry (let a session expire or expire it
   via Dashboard/API).
5. **Completion/payout**: submit completion; in Stripe test Dashboard
   verify two transfers (70/25, transfer group `booking_<id>`,
   source charge), platform balance retains 5% minus fee, payout
   emails arrive, payout row paid. Repeat with province admin
   unlinked → 25% held, then link and retry.
6. **Refund/dispute matrix**: candidate dispute → Admin partial refund
   (pre-completion) → complete → reduced 70/25/5 releases; candidate
   dispute after release → Admin full refund → both reversals precede
   refund in Dashboard; partial-after-release refused in UI. Dashboard
   partial + full refunds → booking/payout state updates. Chargeback
   cards: fraudulent `4000 0000 0000 0259`, product-not-received
   `4000 0000 0000 2685`, inquiry `4000 0000 0000 1976`; submit
   evidence text `winning_evidence` / `losing_evidence` in the dispute
   page and verify booking restoration/cancellation (needs
   dispute.closed subscribed, item 2 above).
7. **Live Dashboard checks (read-only)**: webhook endpoint events +
   recent deliveries all 200, payment methods, Connect platform
   profile/branding, statement descriptor, payout schedule/bank,
   Radar rules; Vercel → Cron Jobs shows daily `/api/release-payout`
   succeeding. Then monitor the first real booking end-to-end as
   already planned.


## Update — Build 2026-12-21a fixes shipped in code

Fixed in code: webhook dedupe claim/retry (status lifecycle + delete-on-
error pre-migration), dispute inquiry/won/lost/charge_refunded handling,
re-dispute resolution clearing + stale-value admin claim, prior-refund
guard fetching string latest_charge and failing closed, cron retry of
partially_refunded payouts, automatic target-based transfer reversals
(dispute lost/charge_refunded, full/partial Dashboard refunds, admin
refund), payout zeroing, paid-unmatched checkout auto-refund,
refund.updated failure flagging, early-fraud + payout.failed alerts,
durable email outbox with deterministic idempotency keys + cron retry
(in-process retry pre-migration), receipt PDF wrapping/invoice date/
payment method/supplier address/tax note/rental-included wording,
checkout metadata caps, stale-pending cleanup + slot exclusion 409,
transfer reuse lookup after 24h idempotency expiry. SOP: STRIPE_SOP.md.
Migration: supabase/migrations/2026-12-21-stripe-hardening.sql (must be
run in Supabase; expect 5 verification rows ok=true — if the overlap
constraint row is false, overlapping bookings exist and need cleanup
then re-run). Remaining manual: Dashboard webhook event list (see SOP),
isolated test-mode matrix, first-real-booking monitoring, legal/tax.
