# Drone Map Canada — Account Tracker

Updated: December 16, 2026
Important: This tracker intentionally contains NO passwords, API keys, webhook secrets, bank details, or ID details. Those stay only in each service's secure settings / Vercel environment variables.

## Live site
- Website: https://www.dronemapcanada.ca (root dronemapcanada.ca redirects to www)
- Backup URL: https://dronemapcanada.vercel.app
- Platform admin: admin@dronemapcanada.ca
- Backup platform admin: dronemapcanada@gmail.com
- BC province desk: bc@dronemapcanada.ca (Province desk only, no Admin panel)
- Ontario province desk: on@dronemapcanada.ca (Province desk only, no Admin panel)
- Sender email: hello@dronemapcanada.ca, reply-to admin@dronemapcanada.ca
- Old therealrobinbloch@gmail.com site account: removed December 16, 2026 after Robin's provider profile was relinked to admin@dronemapcanada.ca. Note: GitHub/Google sign-in for developer services may still use that Google account until separately changed.

## Web Hosting Canada (WHC)
- Purpose: domain registrar + Business Email / Email Pro for dronemapcanada.ca; authoritative DNS zone
- Service page: https://clients.whc.ca/nca/services/email/320458
- Plan: Business Email, 10 accounts / 50 GB, $7.49/month, renews January 15, 2027 (verify in WHC)
- Mailboxes (10 GB each): admin@, bc@, hello@, on@dronemapcanada.ca — passwords set by Robin, added to Outlook
- DNS: A record to Vercel, www CNAME to Vercel, MX preserved for email, Resend DKIM/CNAME records added
- Do not delete/recreate mailboxes without explicit confirmation.
- Province desk forwarding (bc@/on@ to province admins' personal email, no mailbox access) still to set up in WHC cPanel Forwarders once recipient addresses are confirmed.

## Vercel
- Purpose: website hosting + API/payment code
- Dashboard: https://vercel.com/thegongshow/dronemapcanada
- Team: thegongshow (Hobby/free). Sign in with Continue with GitHub as thegongshow — NOT Google/westcoastrpas team.
- Environment variables (Production, values not listed here): SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, SITE_URL, CRON_SECRET, STRIPE_PUBLISHABLE_KEY (live), STRIPE_SECRET_KEY (live), STRIPE_WEBHOOK_SECRET (live), RESEND_API_KEY, EMAIL_FROM, EMAIL_REPLY_TO
- Not set yet: TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY
- Note: Hobby plan has deployment limits and a non-commercial caveat to review before advertising at scale.

## Supabase
- Purpose: database, user accounts/auth, provider/booking/payout/review/school records
- Dashboard: https://supabase.com/dashboard/project/rybrfcktxcvocigvdnui
- Organization: Drone Map Canada (Free), project: dronemapcanada, region Canada (Central)
- Sign-in: Continue with GitHub (no Supabase email/password)
- Auth Site URL: https://www.dronemapcanada.ca
- Custom SMTP enabled December 16, 2026: sender hello@dronemapcanada.ca via Resend, so auth emails are Drone Map Canada-branded
- Migrations run: combined pending migrations (platform fee, candidate phone, experience years, TC flight schools) and provider_schools (multiple schools per provider), both verified ok=true December 16, 2026
- Google sign-in screen still shows the Supabase domain; custom auth domain/branding fix still to investigate (may require paid plan).

## Stripe
- Purpose: live payments, escrow-style hold, 70% reviewer / 25% province / 5% platform split of service+tax, no customer platform fee; platform 5% covers Stripe fees, remainder accrues to platform
- Account: Drone Map Canada, live account activated December 16, 2026; identity verified; Connect integration confirmed
- Dashboard sign-in email: dronemapcanada@gmail.com (Google). Stripe profile business email: admin@dronemapcanada.ca, website https://www.dronemapcanada.ca, profile private, address not public
- Live payment methods: Cards, Apple Pay, Google Pay, Link. Klarna disabled; WeChat Pay blocked for connected accounts / ineligible on platform.
- Live webhook: dronemapcanada-www to https://www.dronemapcanada.ca/api/stripe-webhook (checkout completed, account updated, dispute created, refunded). Signing secret lives only in Vercel.
- Payouts: Robin reviewer bank linked (RBC) and BC desk bank linked (RBC), verified December 16, 2026. Ontario/Scott live Connect onboarding still to do.
- Branding colours set (navy/sky); logo/icon upload still optional.
- No monthly Stripe fee; per-transaction Stripe fee is covered from the platform 5% share; remainder accrues to the platform. Radar extra and Stripe Tax were skipped.
- A real-money test was skipped by Robin's choice; monitor the first real booking closely (payment, webhook, receipt/PDF, completion, payout release).

## GitHub
- Purpose: code repository
- Account: thegongshow, repo https://github.com/thegongshow/dronemapcanada
- Sign-in: Continue with Google (therealrobinbloch@gmail.com linked). GitHub does not support password sign-in for this account.
- Also: thegongshow/tcdroneflightschools (Transport Canada flight schools tracker, separate project)

## Resend
- Purpose: sending site email (receipts, invites, booking/payout/review/dispute/school notices) from hello@dronemapcanada.ca
- Account email: dronemapcanada@gmail.com
- Domain dronemapcanada.ca verified (DKIM/CNAMEs). One active sending API key; value lives only in Vercel + Supabase SMTP settings.
- Test invites delivered December 16, 2026. Other templates (receipt/PDF, guest confirmation, setup, dispute, school) still to test end to end.

## Google Cloud / Google sign-in
- Purpose: Continue with Google for site users
- Project: Drone Map Canada (drone-map-canada-517820), OAuth published. Setup owner was info@precisionrpas.ca; moving backend ownership to dronemapcanada@gmail.com still to confirm.
- Backup admin Google account: dronemapcanada@gmail.com

## Base44 (original app, no longer needed)
- Original: https://dronemapcanada.base44.app — rebuilt outside Base44 so updates don't need credits. Base44 payment system no longer used.

## Other / future
- Cloudflare Turnstile (bot protection): code supports it, keys not set yet.
- Flight schools (Precision RPAS Thermal Ltd, Pitt Meadows BC; Stren Aviation Services, Vaughan ON): private platform-admin-only tracking in Admin panel; company notification emails on flight-review completion. Affiliations are admin-assigned only; multiple schools per provider supported.
- Test bookings/finances cleared to zero December 16, 2026.

## Still to do before advertising / official launch
1. Ontario/Scott live Stripe Connect onboarding.
2. First real booking monitoring; dispute/refund/review end-to-end checks.
3. Supabase Google sign-in domain branding; Google OAuth homepage/privacy URL update.
4. Turnstile keys; backend privacy/security must-fix sweep.
5. Province desk email forwarding in WHC.
6. Robin visual checks in Edge/mobile (Studio, map, French, checkout).
7. Legal/tax review; Vercel/Supabase plan review for commercial use.
8. Future: branded Advanced / Level 1 Complex flight review rubrics and candidate e-sign waiver.
