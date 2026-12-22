# Drone Map Canada — launch checklist

Goal: live on `dronemapcanada.ca` with working hosted email, transactional
email (Resend), and Stripe in **live** mode.

## Where things stand (checked 2026-12-15 evening — historical)

> Superseded: the domain, mailboxes, Resend, custom SMTP and live
> Stripe all landed after this snapshot (see ACCOUNT_TRACKER.md and
> AUTH_EMAIL_AUDIT_2026-12-21.md). Canonical origin is
> `https://www.dronemapcanada.ca` everywhere below; where this file
> still says the apex, www wins.

- Site is live and working at https://dronemapcanada.vercel.app
  (Forest + sand scheme, full audit fixes deployed).
- `dronemapcanada.ca` DNS does **not** point at Vercel yet: the apex has a
  single A record (parking/hosting), and there are no `www`, MX, SPF/DKIM,
  DMARC, or Resend records. So the domain, hosted mailboxes, and Resend
  are all still to wire up — in that order.
- Stripe is in **test mode**; the full test flow (book → pay → escrow →
  complete → immediate 70/25/5 release) is verified. Live mode is not
  activated: identity verification, bank account, and business details
  are still outstanding, and Robin has no business bank account yet.
- Transactional email code is built and deployed; it stays a graceful
  no-op until `RESEND_API_KEY` is set in Vercel.
- The test webhook signing secret was pasted into chat once — treat it as
  exposed. Going live replaces it with a fresh live secret (below); also
  rotate/delete the old test endpoint.

## ⚠️ Decisions/blockers before charging real money

1. **Bank account** — Stripe live payouts need a Canadian bank account in
   Robin's / the business's name. No bank account = no live launch.
2. **Vercel plan** — the Hobby (free) plan is for personal,
   non-commercial use. Taking real payments is commercial: upgrade to
   Pro before go-live, or consciously accept the risk.
3. **Supabase free tier** — projects can pause after inactivity. Fine for
   launch week with daily traffic; budget for Pro if bookings are sparse.
4. **Legal/tax** — Privacy/Terms are drafts. Robin (ideally a lawyer)
   should approve cancellation/refund wording, BC governing law, and the
   tax treatment (70/25/5 split of the total including tax; each recipient
   remits tax on their share) before live payments.
5. **Test data cleanup** — delete/ignore test bookings and payouts in
   Admin panel → Providers → Clear bookings, so launch stats are clean.
   Confirm Robin's and Scott's prices, availability, tax settings, and
   verified status are launch-ready.

## Step 1 — Web Hosting Canada email addon

1. Log in at Web Hosting Canada → check the Business Email addon for
   `dronemapcanada.ca` shows as active/provisioned (it was still pending
   on 2026-12-15). If it's still not showing, contact WHC support — this
   blocks everything email-related.
2. Create mailboxes (passwords go in a password manager, never chat):
   - `admin@dronemapcanada.ca` — platform admin / public contact
     (already printed in Privacy, Terms, and email reply-to)
   - `hello@dronemapcanada.ca` — sending address for site email
   - `bc@dronemapcanada.ca` — BC provincial admin (swap in later)
3. WHC will show the DNS records the mailboxes need (MX, SPF, DKIM).
   Add them in WHC → cPanel → Zone Editor exactly as shown.
   **Do not delete these later when pointing the website at Vercel** —
   website records (A/CNAME) and mail records (MX/TXT) coexist.
4. Test: send mail to `admin@` from a personal account and reply from
   webmail. Both directions must work before moving on.

## Step 2 — Domain → Vercel

1. Vercel → project `dronemapcanada` → Settings → Domains → add
   `dronemapcanada.ca` and `www.dronemapcanada.ca`. Vercel shows the
   exact records it wants (typically A `76.76.21.21` for the apex and a
   CNAME for `www`) — use the values Vercel displays, not this file.
2. In WHC Zone Editor: replace the apex A record with Vercel's value and
   add the `www` CNAME. Leave all MX/TXT mail records untouched.
   Remove any GitHub Pages records if present.
3. Wait for Vercel to show both domains **Valid** with HTTPS issued
   (minutes to a few hours). Set one as primary and redirect the other.
4. Verify in a browser: `https://dronemapcanada.ca` loads the site,
   map/cards work, sign-in works, and mail still arrives at `admin@`.
5. Only **after** the domain verifies:
   - Vercel env `SITE_URL` → `https://www.dronemapcanada.ca`, redeploy.
     (Until then it must stay `https://dronemapcanada.vercel.app`, or
     Stripe return links will break.)
   - Supabase → Authentication → URL Configuration: Site URL →
     `https://www.dronemapcanada.ca`; redirect URLs per
     AUTH_EMAIL_AUDIT_2026-12-21.md (exact www paths; drop apex /
     vercel.app / localhost unless deliberately testing).
   - Google Cloud OAuth consent screen: update homepage/privacy URLs
     to the custom domain (helps the "Drone Map Canada" branding).
   - Stripe → Settings → Public details / Checkout branding: business
     name, logo, colours, support email `admin@dronemapcanada.ca`,
     statement descriptor.

## Step 3 — Resend (site emails)

1. resend.com → Domains → Add domain `dronemapcanada.ca`.
2. Add the DNS records Resend displays at WHC (DKIM TXT on
   `resend._domainkey`, SPF TXT + MX on the `send` subdomain).
   These sit alongside the WHC mailbox records — do not overwrite the
   root MX records from Step 1.
3. Add a DMARC TXT record at `_dmarc` if none exists — create/test
   the `dmarc@dronemapcanada.ca` mailbox/forwarder first, then
   `v=DMARC1; p=none; rua=mailto:dmarc@dronemapcanada.ca`
   (see AUTH_EMAIL_AUDIT_2026-12-21.md; do not add Resend to the
   root SPF record).
4. Wait for Resend to show **Verified**, then create an API key.
5. Vercel env: `RESEND_API_KEY` (server only),
   `EMAIL_FROM=Drone Map Canada <hello@dronemapcanada.ca>`,
   `EMAIL_REPLY_TO=admin@dronemapcanada.ca` → redeploy.
6. Test every email before live payments: provider welcome, invite,
   payout-setup link, booking receipt (guest + signed-in), new-booking
   notice to provider, completion notice, payout-released (70% + 25%; 5% platform retained).
   Check spam folders; fix SPF/DKIM alignment if anything lands there.

## Step 4 — Stripe live mode

Robin does identity/bank steps personally in Stripe — never share bank
details or secret keys in chat or email.

1. Stripe Dashboard → complete account activation: business details,
   identity verification, Canadian bank account for payouts, public
   details, statement descriptor, support email/phone.
2. Connect settings (live): confirm Express/hosted onboarding is on and
   the platform profile, branding, and liability acknowledgements are
   completed in live mode (test-mode settings do not carry over).
3. **Everyone re-onboards in live mode.** Test-mode connected accounts
   (Robin's, Scott's, provincial admins) do not exist in live mode.
   Robin completes live Connect onboarding for both reviewer (70%) and
   BC admin (30%) shares; Scott and each provincial admin do their own
   before their first paid booking can release.
4. Create the **live webhook endpoint**:
   `https://www.dronemapcanada.ca/api/stripe-webhook` with events
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `checkout.session.expired`, `account.updated`,
   `charge.dispute.created`, `charge.refunded`.
5. Vercel env (Production), then redeploy:
   - `STRIPE_SECRET_KEY` → live secret key
   - `STRIPE_PUBLISHABLE_KEY` → live publishable key
   - `STRIPE_WEBHOOK_SECRET` → the **live** endpoint's signing secret
   Secret and publishable keys must both be live; mixing modes breaks
   checkout. Keep the test keys saved somewhere safe for rollback.
6. Delete or rotate the old test webhook endpoint (its secret was
   exposed in chat).
7. First live test: book the cheapest real service with a real card,
   confirm the receipt email arrives, submit completion, and verify
   both transfers land (70% reviewer / 25% province / 5% platform) and the payout
   emails arrive. Refund it from Stripe if it was only a test, and
   confirm the booking shows refunded.
8. Confirm the daily payout-retry cron is running (Vercel → Cron Jobs)
   and `CRON_SECRET` is set.

## Step 5 — Final go/no-go checks

- [ ] `https://dronemapcanada.ca` + `www` load with HTTPS, no warnings
- [ ] Sign up (email + Google), sign in, password reset email arrives
- [ ] Guest booking end-to-end with a real card; receipt email received
- [ ] Provider sees the booking; completion releases 70/25/5 immediately
- [ ] Admin panel: map, providers, payouts, reviews all load
- [ ] `admin@` / `hello@` / `bc@` send and receive
- [ ] Test bookings/payouts cleared; provider prices/availability correct
- [ ] Privacy/Terms contact email (`admin@`) is a real, monitored inbox
- [ ] Google Search Console: add the domain, submit `sitemap.xml`

## Rollback

If anything misbehaves after the live swap: put the test Stripe keys and
test webhook secret back in Vercel and redeploy (site returns to test
mode), and/or point `SITE_URL` back to the vercel.app address. DNS and
mail records can stay as they are — they don't affect payments.
