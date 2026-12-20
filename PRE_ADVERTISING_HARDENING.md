# Drone Map Canada — pre-advertising hardening (2026-12-20)

Status: soft launch / invited providers. Do not advertise publicly until
the P0 items below are closed or Robin consciously accepts the risk.

## P0 — before public advertising

1. **Database privacy grants / role isolation (biggest blocker).**
   The browser still reads/writes Supabase directly
   (`provider_profiles`, `services`, `profiles`, `reviews`, `bookings`,
   `payouts` in `index.html`), so
   `supabase/migrations/2026-12-16-privacy-grants-hardening.sql` and the
   newer `2026-12-20-privacy-grants-hardening-v2.sql` must **not** be run
   yet — they would break live pages. Plan: move each direct client
   access behind scoped API actions (public catalogue already is),
   then run the v2 migration in a staging copy, then production.
   Test matrix before/after, signed out and as candidate, provider,
   BC desk, Ontario desk, another province desk, platform admin:
   tax numbers, invited emails, certificate number/PDF path, school
   affiliation, candidate contact/notes, province-admin identity, and
   other provinces' bookings must be invisible except where intended.
   A read-only audit query is included at the top of the v2 file.

2. **Dispute / refund exit — code shipped Build 2026-12-20cb.**
   Admin → Bookings → Resolve dispute on a disputed booking:
   full refund (reverses payout transfers first, then Stripe refund),
   partial refund before payout release, or release/return to normal.
   Partial refund after payout release is refused in-app (manual
   Stripe). Run `2026-12-20-dispute-resolution.sql` (prepared, safe,
   idempotent) to store resolution metadata; code degrades without it.
   Still needed: one test-mode dispute end-to-end (raise → refund →
   candidate/provider emails → booking/payout state) before advertising.

3. **First real booking monitored end-to-end.** No real-money test was
   run. Watch payment, webhook, receipt/PDF/calendar, completion,
   70/25/5 release, and refund readiness on the first live booking.

4. **Commercial tiers / costs (USD, checked Dec 2026).**
   - Vercel Hobby is personal/non-commercial only → **Pro $20/mo**
     (one developer seat, includes $20 usage credit) before advertising.
   - Supabase Free can pause after inactivity → **Pro from $25/mo**
     recommended before advertising; daily traffic only delays pausing.
   - Resend Free: 3,000/mo, 100/day → **Pro $20/mo** (50,000/mo) when
     invites/receipts approach 100/day.
   - Mapbox: 50,000 free map loads/mo, then ~$5/1,000; alerts at
     40k/50k are set, but there is **no hard spend cap** — check usage
     weekly once advertising.
   - Turnstile: free. Stripe: per-transaction, covered by platform 5%.
   - Lean commercial stack: **~$45/mo** (Vercel Pro + Supabase Pro),
     **~$65/mo** with Resend Pro. Decision for Robin: approve upgrades
     or consciously accept Hobby/Free risk.

5. **Legal / tax review (lawyer + accountant, not code).**
   Terms/Privacy were factually updated 2026-12-20 (Hire a Pilot,
   drone rental, messages/locations, Mapbox, My Dashboard rename),
   but still need professional review: cancellation/refund wording
   (candidate-cancel notice periods are vague), BC governing law,
   escrow wording (funds are held by Stripe/platform, not a formal
   trust), supplier-tax model, platform GST/HST registration
   threshold and remittance on the 25%/5% shares, CASL postal address
   in email footers, and DMARC reporting (`dmarc@` mailbox/forwarder,
   then `_dmarc` TXT `v=DMARC1; p=none; rua=mailto:dmarc@dronemapcanada.ca; fo=1`).

## P1 — Turnstile readiness

Code is ready: guest checkout renders the widget when
`TURNSTILE_SITE_KEY` is set and verifies server-side with
`TURNSTILE_SECRET_KEY`; honeypot + timing + rate limits always apply.
Robin/manual: Cloudflare dashboard → Turnstile → Add widget for
`www.dronemapcanada.ca` + `dronemapcanada.ca` (managed mode) → put the
site key and secret key in Vercel Production env (never chat/email) →
redeploy → guest-book a test service and confirm the widget passes and
a missing token is rejected. Note: if the secret is set without the
site key, guest checkout will block — set both together. Signed-in
checkout, Hire a Pilot inquiries, and referrals rely on honeypot/rate
limits only; extend Turnstile there if abuse appears.

## P1 — Auth email test plan (branded, from hello@)

Use a fresh test mailbox (not a real provider):
1. Sign up email/password → confirmation email from
   `Drone Map Canada <hello@dronemapcanada.ca>`, no Supabase branding,
   link lands on www, account type matches the join choice.
2. Forgot password → reset email branded, link works, new password signs in.
3. Invite accept (provider + customer) → pre-verified, no second
   verification email, checklist/account type correct.
4. Google sign-in → chooser shows dronemapcanada.ca.
5. Check inbox vs junk on Outlook + Gmail; verify SPF/DKIM/DMARC pass
   in message headers. Do not add Resend to root SPF (already aligned).
Supabase dashboard checks: Auth confirm-email ON, Site URL
`https://www.dronemapcanada.ca`, redirect allowlist, custom SMTP sender
`Drone Map Canada <hello@dronemapcanada.ca>`, EN/FR templates.

## P2 — remaining known gaps

- Email outbox/retry for critical notices (webhook orphan alert/retry).
- Slot unique constraint; transfer persistence reconciliation.
- Scott Hire a Pilot pin linkage; Robin/Scott tax legal names entered.
- Manual logo uploads: Stripe Branding, Google OAuth consent,
  Facebook/Instagram, Mapbox/Vercel avatars.
- 1200×630 OG share image; prerendering provider/service pages for SEO.
