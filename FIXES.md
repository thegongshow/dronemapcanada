# Onboarding + SEO fixes (branch fix/onboarding-seo)

## In code
- Stripe-last bookable: verified + services + availability = bookable;
  Stripe required only for payout release (already enforced in
  api/_release.js; checkout holds funds in escrow). Checklist now says
  so instead of implying Stripe gates bookings.
- 70/25/5 split + held-until-complete + Stripe-last disclosure on
  join chooser, partnerships, and reviewer register pages.
- Header no longer shows a disabled "Loading…" button while the
  session restores; it shows Become a reviewer / Sign in immediately,
  with a 5s watchdog fallback if session restore stalls.
- Homepage "Join as a reviewer" strip (header/footer CTA already existed).
- X-Robots-Tag noindex for register/login/account/admin etc.;
  /register removed from sitemap.xml. vercel.app noindex header,
  hub/guide pages, dynamic-sitemap slugs (same slug functions as
  internal links) and true 404s were already in the repo.

## Not code — do in DNS / Resend (Robin)
1. DMARC: add TXT record at `_dmarc.dronemapcanada.ca`:
   `v=DMARC1; p=none; rua=mailto:admin@dronemapcanada.ca; adkim=s; aspf=s`
   Start p=none, monitor reports 2-4 weeks, then p=quarantine, then p=reject.
   (SPF/DKIM already verified in Resend on the send. subdomain.)
2. Resend tracking: Resend dashboard → Domains → dronemapcanada.ca →
   Tracking → enable open + click tracking. Note: click tracking
   rewrites links through a tracking subdomain — verify it shows
   Verified after enabling, and send yourself a test invite.
3. Resend region is us-east-1 (default; no Canadian region offered).
   Changing region means re-adding the domain and new DNS records;
   it affects data residency, not Canadian deliverability.

## Deploy (Robin)
Review branch, merge to main (Vercel auto-deploys), then verify:
homepage header, /register?join=reviewer disclosure, a verified
no-Stripe reviewer's checklist says bookable, sitemap.xml has no
/register, vercel.app still noindex.
