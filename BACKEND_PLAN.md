# Drone Map Canada — Stage 3 Backend + Stripe Connect Plan

Status: planning/prep. No keys collected, nothing live. Stage 1–2 front end
(`index.html`, demo auth + simulated ledger in localStorage) stays as the UI;
this stage replaces the simulation with real accounts, data, and payments.

## Recommended stack (free tier)

| Layer | Choice | Why |
|---|---|---|
| Hosting (front end + API) | **Vercel** (Hobby, free) | Static `index.html` + serverless functions in `api/` from the same repo; custom domain `dronemapcanada.ca` + HTTPS included. Netlify is an equivalent fallback. GitHub Pages cannot run serverless functions or hold secrets, so hosting moves to Vercel at this stage. |
| Database + Auth | **Supabase** (Free: 500 MB Postgres, 50k MAU auth) | Postgres + row-level security (RLS) mirrors the Base44 entity permissions; email/password + Google sign-in built in; JS client works from the static page with the anon key. |
| Payments | **Stripe Connect (Express accounts)** | Marketplace-standard: reviewers/province admins onboard with Stripe-hosted KYC; platform collects, holds, then splits 70/25/5. No card data touches our code. |
| Email | Supabase auth emails (free tier) + later Resend free tier for booking notifications | Keep free until volume justifies. |

Alternatives considered: Firebase (Firestore rules are weaker for relational
ledger/reporting), self-hosted (cost + maintenance — rejected).

Free-tier watch-outs: Supabase free projects pause after ~1 week of
inactivity (upgrade or keep-alive ping when live); Vercel Hobby is
non-commercial per ToS — budget for Pro (~US$20/mo) once real revenue flows,
or use Netlify. Stripe itself has no monthly fee; per-transaction pricing
applies, plus Connect Express account/payout fees — confirm current CAD
pricing in the Stripe dashboard before launch.

## Data model

Schema: [`supabase/schema.sql`](supabase/schema.sql). Tables:

- `profiles` — one row per auth user: `id` (FK auth.users), `email`,
  `display_name`, `phone`, `role` (`candidate` | `provider` |
  `province_admin` | `platform_admin`), `province_admin_code`.
  Role changes are platform-admin-only (enforced by RLS + trigger guard).
- `provider_profiles` — reviewer listing profile: owner `user_id`,
  `invited_email` (admin-invite claim flow), display name, bio, credentials,
  `pilot_certificate` (`advanced_ops` | `level_1_complex`), `roc_a_examiner`,
  province/city/service area, lat/lng, `availability` (jsonb weekly windows),
  `verified`, `suspended`, rating aggregates, `stripe_account_id` +
  `stripe_onboarding_complete`. Public read; owner/admin write.
  `stripe_account_id` is never exposed to the public (column privileges /
  separate private table `provider_payout_accounts` — see schema).
- `services` — offerings: provider FKs, title, `service_type`
  (`prep_session` | `flight_review` | `roc_a_exam` | `training`),
  `offering_key` (preset), `price_cents`, `price_unit` (`flat` | `hour`),
  `duration_min`, province/city/lat/lng, image, tags, `is_active`,
  rating/bookings aggregates. Public read of active services.
- `bookings` — candidate, service/provider snapshots, province/city,
  `scheduled_date/time`, `duration_min`, `total_cents`, `status`
  (`pending_payment` | `scheduled` | `completed` | `disputed` |
  `cancelled`), notes, candidate name/email, aircraft,
  `stripe_checkout_session_id`, `stripe_payment_intent_id`, `paid_at`,
  `completed_at`, `tc_reference_number`, `candidate_confirmed`,
  `dispute_reason`, `dispute_window_ends`, `payout_released`.
  Readable only by candidate, booked provider, matching province admin,
  platform admin. All status transitions go through serverless functions
  using the service-role key — clients cannot update bookings directly.
- `payouts` — 70/25/5 ledger: booking FK, province, `gross_cents`,
  `provider_cents` (70%), `admin_cents` (25%), `platform_cents` (5%), provider/admin user ids,
  `status` (`pending` | `paid` | `failed` | `held`), Stripe transfer ids,
  `released_by`, `paid_at`, notes. Readable by the provider, matching
  province admin, platform admin; writable only by server functions.
- `provinces` — 13 provinces/territories: `code`, `name`, `is_active`,
  `admin_user_id`, admin name/email. Public read; platform-admin write.
- `reviews` — booking FK (unique), service/provider FKs, candidate,
  `rating` 1–5, comment, `provider_reply`. Public read; candidate creates
  once per completed booking; aggregates maintained by trigger.

Money is always integer cents CAD. The 70/25/5 split is computed server-side
at completion: `provider_cents = round(gross * 0.70)`,
`admin_cents = gross - provider_cents` (rounding remainder to province).

## Auth & roles

- Supabase Auth: email/password + Google OAuth. Front end uses anon key +
  user JWT; RLS does the authorization.
- Candidate = any signed-in user. Provider = user with a
  `provider_profiles` row. Province admin = `profiles.role =
  'province_admin'` + `province_admin_code`. Platform admin =
  `role = 'platform_admin'` (set manually in Supabase for Robin; never
  self-assignable — schema trigger blocks role escalation).
- Serverless functions verify the Supabase JWT, then use the service-role
  key for privileged writes (booking transitions, payouts).
- Admin-invited providers: platform admin creates `provider_profiles` with
  `invited_email`; on first sign-in with that email, a server function
  claims it (`user_id` set). Same flow as the Base44 original.

## Stripe Connect design

### Onboarding (reviewers + province admins)
- Express accounts, country CA, capabilities: `transfers` (and
  `card_payments` not needed for separate charges & transfers).
- `api/connect-onboarding.js`: creates/reuses the Express account, stores
  `stripe_account_id` server-side, returns a Stripe-hosted Account Link.
  Return/refresh URLs point back to the studio/desk.
- Webhook `account.updated` flips `stripe_onboarding_complete` when
  `charges_enabled`/`payouts_enabled` and requirements are clear.
- A provider cannot be booked for paid sessions until onboarding is
  complete (enforce in checkout + show status in studio). Province admin
  without an account → 25% share stays in platform balance as
  "platform treasury" ledger entry until they onboard.

### Checkout with escrow-style hold (separate charges & transfers)
1. Candidate picks slot → `api/create-checkout.js` verifies JWT, service,
   slot conflict (no overlapping `scheduled`/`pending_payment` booking;
   pending holds expire after 30 min), creates booking
   `pending_payment`, then a Stripe Checkout Session:
   - `mode: payment`, currency CAD, ad-hoc line item (service title,
     `price_cents`), `payment_intent_data.transfer_group = booking_<id>`,
     metadata `{ booking_id }`, success/cancel URLs back to the app.
   - **No destination charge / no immediate transfer** — funds land in the
     platform balance and are held there. This is the escrow-style hold
     (a ledger hold, not a regulated escrow — copy on site should say
     "held until your review is completed", as now).
2. Webhook `checkout.session.completed` (verified signature, idempotent)
   → booking `scheduled`, `paid_at`, payment intent id stored,
   `bookings_count` incremented. Never trust the browser return alone.
3. `checkout.session.expired` / payment failure → booking `cancelled`,
   slot freed.

### Completion & release (70/25/5)
1. Provider marks completed (TC reference number required for flight
   reviews) via server function → booking `completed`,
   payout row created and released immediately (see below).
2. Release policy (Robin's decision, 2026-12-15): **immediate** —
   transfers fire as soon as the provider submits completion details.
   No candidate confirmation, no dispute-window wait. Payouts that
   cannot release at completion (bank not linked, Stripe settling)
   stay `pending`; a scheduled job (Vercel Cron) or the platform-admin
   "Release" button retries via `api/release-payout.js`.
3. `api/release-payout.js` (platform admin or cron secret): creates two
   Stripe Transfers from platform balance, both with
   `transfer_group = booking_<id>` and idempotency keys
   `payout_<id>_provider` / `payout_<id>_admin`:
   - 70% → provider Express account
   - 25% → province admin
   - 5% → retained by platform (covers Stripe fees; remainder accrues to platform) Express account (or held as treasury if none)
   Records transfer ids, payout → `paid`, booking `payout_released = true`.

### Disputes & refunds
- Candidate raises dispute before release → booking `disputed`, payout
  `held`; no transfers fire. Platform admin resolves:
  - Release to provider/province as above, or
  - Refund candidate: Stripe Refund on the payment intent (full/partial),
    payout cancelled. (If transfers already fired, use transfer reversals
    first — immediate release makes post-release disputes harder.)
- Stripe chargebacks (`charge.dispute.created` webhook): flag booking,
  notify platform admin; evidence/response handled in Stripe dashboard.

### Webhooks
`api/stripe-webhook.js` — raw-body signature verification with
`STRIPE_WEBHOOK_SECRET`; handle `checkout.session.completed`,
`checkout.session.expired`, `account.updated`,
`charge.dispute.created`, `transfer.created` (reconciliation). All
handlers idempotent (check current DB status before transitioning).

## API functions (stubs in `api/`)

- `create-checkout.js` — auth + slot check + booking + Checkout Session.
- `stripe-webhook.js` — signature-verified event handling.
- `connect-onboarding.js` — Express account + Account Link.
- `release-payout.js` — 70/25/5 transfers (admin/cron only).

All read env vars only (see `.env.example`); no secrets in repo. Stubs
return `501 not_configured` until env vars exist, so deploying them early
is harmless.

## Migration path from stage 2 demo

1. Deploy front end + `api/` to Vercel (repo import), keep GitHub Pages
   until cutover.
2. Create Supabase project, run `supabase/schema.sql`, seed provinces +
   the 2 demo providers/services.
3. Front end: swap localStorage store for Supabase client queries +
   `create-checkout` call; remove demo role switcher and seeded accounts.
4. Stripe test mode end-to-end: onboard test Express accounts, pay with
   test card, complete, release, dispute, refund.
5. Connect `dronemapcanada.ca` DNS at Web Hosting Canada → Vercel,
   enforce HTTPS. Switch Stripe to live keys only after test pass +
   Robin's go-ahead.

## Decisions still needed from Robin

- Confirm stack (Supabase + Vercel) and create the accounts (below).
- Release policy: immediate on provider completion (chosen 2026-12-15).
- Who is province admin for BC/ON at launch; platform admin = Robin.
- Cancellation/refund policy wording (site currently has none) — needed
  before taking real payments, plus Terms/Privacy pages.
- Stripe account: existing Base44 sandbox was test-only; a real Stripe
  account with Connect enabled is required for live mode.
