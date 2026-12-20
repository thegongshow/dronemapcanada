# Drone Map Canada — pre-advertising hardening

Updated 2026-12-20, Build 2026-12-20cd. Soft launch / invited
providers. Do not advertise publicly until the P0 manual items below
are closed or Robin consciously accepts the risk. No real booking is
required for the code/test work in this pass.

## Done in code (Build cd)

- **Database privacy scoped API:** every direct browser table call was
  removed from `index.html` (34 calls: provider_profiles, services,
  profiles, reviews, bookings, payouts). The browser now uses Supabase
  Auth only. Own profile/provider/services, provider create/update,
  service save/update/delete/order, admin verify/suspend/delete, and
  review moderation are server-authorized in `api/_privacy.js`, folded
  into the existing `/api/claim-provider` endpoint (still 12 Vercel
  functions). Privileged fields (verified, suspended, tax, certificate,
  school, invited email) cannot be set through the provider patch.
- **Grant revocation prepared, not run:**
  `supabase/migrations/2026-12-20-privacy-grants-hardening-v3.sql`
  dynamically revokes anon/authenticated access to every public table,
  sequence, and non-extension function, enables RLS, grants service
  role, and returns 8 verification rows. Run only after Build cd is
  deployed and the role matrix below passes.
- **Dispute/refund safety fixes:** resolution claims the booking
  before touching Stripe, DB transitions require exactly one updated
  row, cumulative refunds are capped against Stripe/DB state, partial
  refunds reduce the payout split, Stripe chargeback/refund-after-
  completion bookings cannot be released/refunded again in Admin, and
  the webhook dedupes events, handles dispute-closed, records
  cumulative refunds, updates payout state, and alerts on orphans.
- **Dispute/refund simulation:** `tests/pre-advertising.test.mjs`
  mocks Supabase/Stripe/Cloudflare/Resend (no credentials, no money)
  and covers full refund transfer-reversal order, partial-after-release
  refusal, partial-before-completion return to scheduled, release to
  completed, privacy authorization, Turnstile, and CASL suppression.
  Run `npm test` (17 checks at Build cd). A Stripe test-mode
  raise→refund run is still recommended before advertising.
- **CASL code:** invite/referral/reminder email carries a visible
  bilingual signed unsubscribe link plus List-Unsubscribe one-click
  headers; suppressed addresses are skipped server-side. Run
  `supabase/migrations/2026-12-20-email-suppressions.sql` (3 checks)
  before advertising. Email footer shows `CASL_POSTAL_ADDRESS` only
  when Robin sets that Vercel env var — no address was invented.
- **Legal/privacy factual updates:** Privacy names Supabase, Vercel,
  Resend, Mapbox, Google, and Cloudflare Turnstile (when enabled), and
  labels `admin@dronemapcanada.ca` as the privacy contact. Email
  footer wording now says payments are held through Stripe/platform
  instead of formal escrow/fiducie. Welcome email no longer claims
  preset Mon–Fri 7–7 availability.
- **Turnstile readiness:** site/secret keys must be set together;
  half-configured guest checkout fails closed. Server validates
  success, hostname, and `guest_checkout` action. Cloudflare 5xx /
  network outage fails open only with honeypot, timing, and rate
  limits still applied. Config endpoint reports `turnstile_enabled`
  without exposing the secret.
- **Auth email code:** signup/resend/reset redirects canonicalize to
  `https://www.dronemapcanada.ca`. Invite acceptance remains
  pre-verified with no second confirmation email. Supabase dashboard
  templates/SMTP still need the manual test below.

## Migration / deployment run order

1. Push/deploy Build cd; confirm map attribution says
   `Build 2026-12-20cd` on desktop and Robin's phone.
2. Role smoke test before grant revocation:
   signed-out catalogue/Hire a Pilot; candidate own bookings;
   provider own profile/services/order/availability/locations;
   BC desk own province only; Ontario desk own province only;
   another province desk cannot see BC/ON private data;
   platform admin all. Confirm tax numbers, invited emails,
   certificate number/PDF, school affiliation, candidate contact/
   notes, and other provinces' bookings are invisible where intended.
3. Run `2026-12-20-email-suppressions.sql` (3 rows, all `ok=true`)
   and `2026-12-20-payment-events-dedupe.sql` (3 rows, all
   `ok=true`). Send one invite to a test mailbox, unsubscribe, resend,
   and confirm the second invite is skipped.
4. Run the read-only audit at the bottom of the v3 privacy file and
   save the result.
5. Run `2026-12-20-privacy-grants-hardening-v3.sql` in staging if
   available, repeat the role matrix, then production in a quiet
   window. Expect 8 rows, all `ok=true`. Repeat the matrix.
6. Do not roll back by re-granting broad table access; fix forward
   through scoped API actions.

Already run 2026-12-20: dispute-resolution migration, 5 rows all
`ok=true`. Do not run the older privacy v1/v2 files; v3 supersedes
them because no client table grants are needed anymore.

## P0 manual / decision blockers

1. **Commercial tiers (USD, official pricing checked 2026-12-20).**
   - Recommended lean: **$45/mo** = Vercel Pro $20 + Supabase Pro $25.
     Vercel Hobby is personal/non-commercial; a payment-taking
     marketplace needs Pro. Supabase Free can pause after about a week
     of low activity; Pro includes daily backups and spend cap.
   - Add Resend Pro **+$20/mo = $65/mo** before sustained volume
     approaches 80–100 emails/day. Free is 3,000/mo and 100/day; one
     booking sends several emails.
   - Mapbox: 50,000 free map loads/mo, then about $5/1,000, no hard
     spend cap. Confirm payment method on file (trial cap is only
     5,000 loads/mo without one), URL restrictions, and 40k/50k alerts.
   - Turnstile Free is sufficient. Stripe is per-transaction.
   - Robin decision: approve $45 or $65, or consciously accept
     Hobby/Free terms and pause/cap risk. No purchase was made.
   - Sources: https://vercel.com/pricing ·
     https://supabase.com/pricing · https://resend.com/pricing ·
     https://www.mapbox.com/pricing ·
     https://developers.cloudflare.com/turnstile/plans
2. **Mapbox geocoding terms.** Address autocomplete/reverse geocode
   currently use temporary geocoding, and selected results can be
   saved in provider locations. Mapbox temporary results must not be
   stored/cached; permanent geocoding has no free tier
   (about $5/1,000). Robin choice before scaling locations:
   (a) permanent geocode only on location save, accepting the charge;
   or (b) stop persisting Mapbox-derived address/coordinate data and
   keep only user-typed address + user-placed pin/coordinates.
3. **CASL identity.** Robin chooses a mailing address (P.O. Box is
   acceptable) and sets `CASL_POSTAL_ADDRESS` in Vercel Production,
   then redeploys and checks a real email footer. Lawyer should
   classify invite/referral/reminder consent basis and confirm which
   transactional messages need identification/unsubscribe treatment.
   Keep consent records; suppression is now enforced in code once the
   migration runs.
4. **DMARC reporting.** Create/test `dmarc@dronemapcanada.ca`
   mailbox or forwarder first, then WHC TXT at `_dmarc`:
   `v=DMARC1; p=none; rua=mailto:dmarc@dronemapcanada.ca`.
   Monitor 2–4 weeks, confirm Resend/WHC/Supabase SMTP alignment,
   then step to quarantine/reject. Do not add Resend to root SPF.
5. **Turnstile activation.** Cloudflare → Turnstile → Add widget
   (managed) for `www.dronemapcanada.ca` + `dronemapcanada.ca`; set
   `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` together in Vercel
   Production; redeploy; guest checkout passes with widget and is
   rejected with token removed. Signed-in checkout, Hire a Pilot
   inquiries, and referrals still rely on honeypot/rate limits.
6. **Legal/tax professional review.** Still needed: legal operator
   identity and mailing address in Terms/Privacy/email; escrow
   wording across site/Terms; cancellation notice/no-show/weather/
   dispute deadline/chargeback allocation; provider insurance and
   rental damage terms; privacy officer designation, retention
   periods, Québec Law 25/minors; supplier-tax model, platform
   GST/HST registration threshold and remittance on 25%/5% shares,
   receipt sufficiency for input tax credits. Robin/Scott tax legal
   names/numbers still must be entered before relying on receipts.
7. **First real booking monitored** end-to-end when it happens:
   payment, webhook, receipt/PDF/calendar, completion, 70/25/5
   release, refund readiness. This was excluded from this pass.

## Auth email live test (manual/browser)

Use fresh test mailboxes, not real providers. Record inbox/junk and
SPF/DKIM/DMARC header results for each:

1. Email/password signup → confirmation from
   `Drone Map Canada <hello@dronemapcanada.ca>`, no Supabase branding,
   link lands on www, account type matches join choice.
2. Resend confirmation → same sender/branding, link works.
3. Forgot password → branded reset email, link lands
   `/reset-password`, new password signs in.
4. Provider and customer invite accept → pre-verified, no second
   confirmation email, checklist/account type correct.
5. Google sign-in → chooser shows dronemapcanada.ca; account type and
   invite claim still correct.
6. Outlook + Gmail placement; headers show SPF/DKIM/DMARC pass.

Supabase dashboard checks: Auth confirm-email ON; Site URL
`https://www.dronemapcanada.ca`; redirect allowlist includes www,
apex, and Vercel backup only as intended; custom SMTP sender
`Drone Map Canada <hello@dronemapcanada.ca>`; templates bilingual.

Suggested Supabase template copy (paste in dashboard, keep the
`{{ .ConfirmationURL }}` variable Supabase provides):

- Confirm signup subject:
  `Confirm your Drone Map Canada account / Confirmez votre compte Drone Map Canada`
- Confirm signup body: welcome, one confirm button/link, ignore-if-not-you,
  then the same in French. Footer: Drone Map Canada, admin@ contact,
  not Transport Canada, postal address once Robin approves it.
- Reset password subject:
  `Reset your Drone Map Canada password / Réinitialisez votre mot de passe Drone Map Canada`
- Reset body: one reset button/link, expiry/ignore-if-not-you, then
  French. Same footer.

## P1 / P2 remaining

- Stripe test-mode dispute raise→refund with candidate/provider
  emails and booking/payout state; simulation is done, live test-mode
  is not.
- Email outbox/retry for critical notices; webhook orphan alert/retry.
- Slot unique constraint; transfer persistence reconciliation.
- Scott Hire a Pilot pin linkage; Robin/Scott tax legal names.
- Manual logo uploads: Google OAuth consent, Facebook/Instagram,
  Mapbox/Vercel avatars. Stripe Branding is done.
- 1200×630 OG share image; prerendering provider/service pages.
- Search Console is verified with sitemaps submitted; indexing of
  Hire a Pilot/FAQ was requested 2026-12-20.
