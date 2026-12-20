# Drone Map Canada — Amazing steps 3–10

Build target: 2026-12-20ce. No live Hire a Pilot charge and no outreach
was sent as part of this work.

## 3. Booking conversion + reschedule/cancel safety
- Service page shows date/time, duration, tax-inclusive total due today,
  held-until-complete wording, guest/account privacy, and Terms link.
- Scheduled bookings offer **Request reschedule** and **Request
  cancellation**. These create a private request/message for review;
  they do not move money, cancel, or promise a refund until Robin's
  cancellation policy is approved and implemented server-side.
- Decision needed: notice periods, weather/no-show rules, partial
  refunds, provider/candidate cancellation fees, dispute deadline.

## 4. City/province SEO landing pages
- `/flight-reviewers/<province>` and
  `/flight-reviewers/<province>/<city>` render from the verified public
  catalogue only, with provider/service counts, cards, FAQ, canonical,
  hreflang, and sitemap entries. Empty locations are not indexed as
  landing pages.
- French uses `?lang=fr`; user-generated names/cities stay unchanged.

## 5. Hire a Pilot payment readiness — design only
Recommended sequence after legal/tax approval:
1. Quote accepted in writing with scope, date, deliverables, travel,
   cancellation, insurance/credential evidence, and tax supplier.
2. Stripe Connect onboarding for pilot/company; identity/bank checks.
3. Deposit or full amount as a separate charge with platform fee and
   tax snapshot; funds held until client confirms delivery or timeout.
4. Completion evidence, client confirmation/dispute window, release,
   refund/chargeback handling, receipt/invoice, screened review.
5. Success fee or featured listing only after quote volume proves value.
Blockers: legal terms, tax supplier/GST-HST treatment, insurance,
credential verification, dispute evidence, Connect account type, fee %.

## 6. Messaging response badges / SLA
- Directory/admin copy states the service standard without inventing
  per-person statistics: aim to reply within one business day.
- A real badge requires enough message history, minimum sample size,
  median first-response calculation, privacy review, and opt-out.
- Admin SLA queue should sort unanswered admin threads by age.

## 7. Privacy-safe analytics funnel
- Aggregate events only: page/provider/service views, checkout,
  confirmed booking, pilot view/quote, onboarding/message milestones.
- No user/session/IP/user-agent/email/free-text/exact-location fields.
- Migration: `2026-12-20-analytics-events.sql` (expect 3 ok=true).
- Admin funnel is platform-admin only and degrades before migration.

## 8. Help videos, scripts, checklists
Scripts are ready to record; no video was published:
- Candidate 60s: choose reviewer → date/time → total/tax → guest or
  account → confirmation/calendar → documents to bring.
- Provider 90s: profile → services/prices → availability → locations/
  pins → Stripe linked → completion details → payout.
- Hire a Pilot 60s: profile/services → service area → quote request →
  scope in writing → no online payment yet.
Checklists live on Help; captions/transcripts required before publish.

## 9. Performance / accessibility / share image
- 1200×630 `og-share.svg`, descriptive alt text, keyboard focus,
  reduced-motion respect, aria labels/live summary where added.
- Remaining: rendered mobile/desktop audit, screen-reader pass,
  Lighthouse on production, PNG share export if a platform rejects SVG.

## 10. Partnerships
- `/partnerships` page for flight schools, associations, insurers,
  retailers, and training providers. It invites contact; it does not
  claim endorsement or affiliation.
- Outreach drafts below are **not sent** and need Robin approval.

### Draft — flight school / training provider
Subject: A simpler way for candidates to find your flight reviewers

Hello [Name], Drone Map Canada helps candidates find verified flight
reviewers and RPAS training across Canada, book a time, and pay securely
online. Providers set their own services, prices, availability, and
locations. Would you be open to a short look at how your reviewers could
be listed? — Robin Bloch, Drone Map Canada

### Draft — association / retailer / insurer
Subject: Helping Canadian drone pilots find reviewers and training

Hello [Name], Drone Map Canada is building a bilingual map of flight
reviewers, RPAS training, and pilots offering drone services. We would
value a conversation about a resource link or member benefit that helps
pilots complete certification and find qualified help. No endorsement is
implied. — Robin Bloch, Drone Map Canada
