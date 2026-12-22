# Drone Map Canada — auth-email audit (2026-12-21, Build 2026-12-21d)

Code/tests only. No live email was sent, no account was created, and no
dashboard was opened for this audit. Anything marked **live check** still
needs the parent/Robin pass in the real dashboards and test mailboxes
before it can be called verified.

## Verdict by flow

| Flow | Code verdict | Still needs live proof |
| --- | --- | --- |
| Email/password signup | Pass after fixes below | Confirmation email sender/branding, inbox placement, link landing |
| Resend confirmation | Pass (`sb.auth.resend({type:"signup"})`, 60 s cooldown, generic reply) | Same as signup; Supabase/SMTP rate limit |
| Forgot / reset password | Pass after fixes below | Reset email, expired-link behaviour, new password signs in |
| Invite (admin/referral/provider) | Pass: server record, 30-day single-use hashed token, email-bound, pre-verified accept, Google claim, duplicate blocked, resend rotates token | Invite email placement + accept on a fresh device, EN and FR |
| Google sign-in | Pass in code: GIS `signInWithIdToken` primary, Supabase OAuth fallback | Google Cloud origins, Supabase Google provider, chooser branding |
| EN/FR | Pass after fixes below for app + invite email; Supabase templates are dashboard-only | Template copy in dashboard, FR signup/reset end to end |
| SPF/DKIM/DMARC | Docs/config only — cannot pass from code | DNS records + message headers (below) |

## Fixes made in code (this audit)

1. **Canonical redirects everywhere.** `authEmailRedirect()` builds
   `https://www.dronemapcanada.ca` + path for signup confirm, resend,
   reset, and the Google OAuth fallback (previously OAuth used whatever
   origin the page was opened on — apex/preview could fall back to the
   Supabase Site URL or fail the allowlist). Signup/guest-signup now
   redirect to fixed `/login` instead of the current page
   (`/register`, `/services/…`), so the Supabase allowlist stays small
   and exact. Server `siteUrl()` canonicalizes an apex/http/
   trailing-slash `SITE_URL` to `https://www.dronemapcanada.ca` (a
   Vercel-preview `SITE_URL` is preserved), so invite/receipt/Stripe
   return links cannot leak the apex.
2. **Join intent + language survive the email round trip.** Redirects
   carry `?join=reviewer|pilot` and `?lang=fr` when French is active,
   so confirming on a different device still lands in onboarding /
   Hire a Pilot profile setup and in French. Join intent only chooses
   the landing page; it never assigns a role. Signup (register +
   guest) and invite-accept store `language: "en"|"fr"` in Supabase
   user metadata so dashboard templates can branch on
   `{{ .Data.language }}`.
3. **Expired/used email links.** A recovery link with an error (or no
   session) no longer strands the person on a reset form that fails
   with a raw English Supabase error: it shows a bilingual
   expired-link message and goes to `/forgot-password`. Other expired
   sign-in links go to `/login` with a bilingual message. The reset
   page itself warns when there is no recovery session, uses
   `autocomplete="new-password"`, and the recovery path no longer
   returns early before `onAuthStateChange` is registered.
4. **Customer invites are not "pilot" invites.** Candidate invites
   said "pilot / pilote" in the invite email subject/body, the
   register page, the token-accept note, and the admin invite list —
   confusing against the separate Hire a Pilot pilot account type.
   They now say customer / client everywhere; reviewer, provincial
   admin, and platform admin labels are unchanged.
5. **French invite links land in French.** The French half of
   `inviteEmail` / `providerInviteEmail` (button + plain-text URL)
   appends `lang=fr`; previously both halves used the same URL and a
   fresh device landed in English.
6. **French server messages actually reach French users.**
   `sbApi()` now prefers `message_fr` when the UI is French (it was
   returned by the API and ignored), the invite-peek note does the
   same, and `/api/accept-invite` returns `message_fr` for every
   error. Matching FR dictionary entries were added as a second net.
7. **Honest signup confirmation copy.** The post-signup toast no
   longer claims "Account created" when Supabase may have silently
   matched an existing account; it tells the person to confirm, or
   log in / use Forgot password if they already have an account.
   Register enforces the 6-character minimum client-side (matching
   reset/invite) instead of surfacing a raw Supabase error.

Regression coverage: `tests/auth-email.test.mjs` (wired into
`npm test`) — canonical `siteUrl()`, invite email EN/FR links and
customer labelling, redirect construction, callback/reset handling,
FR strings, and the dashboard checklist below staying documented.

## Live check 1 — Supabase Auth settings (dashboard)

Authentication → URL Configuration:

- **Site URL:** `https://www.dronemapcanada.ca` (www, https, no path).
- **Redirect URLs** — every URL the code can pass must be allowlisted
  or Supabase silently falls back to the Site URL root. Code now
  passes only these shapes; add them exactly (in Supabase patterns
  `?` is a single-character wildcard, so escape a literal query
  string as `\?`), or use `https://www.dronemapcanada.ca/**` if Robin
  accepts the broader own-domain wildcard:
  - `https://www.dronemapcanada.ca/login`
  - `https://www.dronemapcanada.ca/login\?join=reviewer`
  - `https://www.dronemapcanada.ca/login\?join=pilot`
  - `https://www.dronemapcanada.ca/login\?lang=fr`
  - `https://www.dronemapcanada.ca/login\?join=reviewer&lang=fr`
  - `https://www.dronemapcanada.ca/login\?join=pilot&lang=fr`
  - `https://www.dronemapcanada.ca/register` (+ the same
    `join`/`lang` variants, for the Google OAuth fallback)
  - `https://www.dronemapcanada.ca/reset-password`
  - `https://www.dronemapcanada.ca/reset-password\?lang=fr`
  - Remove apex / `dronemapcanada.vercel.app` / localhost entries
    unless deliberately kept for testing — every extra entry is a
    place an auth link can land.
- **Confirm email: ON.** Secure email change ON if offered. Password
  minimum at least 6 (code assumes 6); leaked-password protection on
  if the plan allows.
- **Custom SMTP (Resend):** sender name `Drone Map Canada`, sender
  `hello@dronemapcanada.ca`, host `smtp.resend.com`, username
  `resend`, password = a Resend API key (never in chat/repo). Confirm
  the auth **email rate limit** was raised from the default — a
  launch-day burst of signups/resets must not silently stop at a
  low hourly cap. Resend free tier (100/day) is shared with invite/
  receipt mail; watch the combined volume.
- **Email templates:** Confirm signup + Reset password at minimum;
  also Invite user, Magic link, Change email, Reauthentication, and
  security notifications if enabled, so nothing ever goes out with
  default Supabase branding. Bilingual (EN then FR, or branch on
  `{{ .Data.language }}` now that signup stores it), button href is
  `{{ .ConfirmationURL }}` (not a hand-built `{{ .SiteURL }}` link,
  which would ignore the redirect above), footer: Drone Map Canada,
  `admin@dronemapcanada.ca`, not Transport Canada, postal address
  once Robin approves `CASL_POSTAL_ADDRESS`. Subjects:
  `Confirm your Drone Map Canada account / Confirmez votre compte Drone Map Canada`
  and
  `Reset your Drone Map Canada password / Réinitialisez votre mot de passe Drone Map Canada`.
- **CAPTCHA / abuse:** decide on Supabase Auth CAPTCHA (Turnstile)
  for signup/resend/reset — code does not send a captcha token
  today, so enabling it in the dashboard alone would break auth;
  it needs a small code change first. Until then, rate limits are
  the only brake on confirmation-email bombing.

## Live check 2 — Google sign-in

- Primary path is Google Identity Services in-page
  (`signInWithIdToken`, nonce-checked): Google Cloud OAuth client
  **Authorized JavaScript origins** must include
  `https://www.dronemapcanada.ca` (and the apex only if people
  actually start there). No redirect URI is used by this path, and
  the chooser shows the site domain, not Supabase.
- Fallback path (GIS script blocked/failed) is Supabase OAuth:
  Supabase → Authentication → Providers → Google enabled with the
  same project's client ID/secret, and Google Cloud **Authorized
  redirect URIs** must contain the Supabase callback
  (`https://<project-ref>.supabase.co/auth/v1/callback`, copy it from
  the Supabase provider page). This path's consent screen shows the
  Supabase domain unless a custom auth domain is bought — known,
  accepted for now.
- Test both: normal Google sign-in (GIS), and with
  `accounts.google.com` blocked (fallback). Each time: new Google
  account, existing email/password account with the same email,
  invited email via Google (invite role applied), FR UI (GIS button
  locale follows the site language).

## Live check 3 — SPF / DKIM / DMARC (DNS at WHC + headers)

Two different senders share the domain; keep their records separate:

1. **Resend** (site email + Supabase custom SMTP, From
   `hello@dronemapcanada.ca`): publish exactly the records Resend
   shows for the verified domain — DKIM (TXT `resend._domainkey…`
   or the newer CNAME form), SPF TXT on the `send` subdomain
   (`v=spf1 include:amazonses.com ~all` shape), and the `send` MX
   for bounces. Copy values from Resend; do not guess the selector
   or region host. **Do not add Resend to the root SPF record** —
   SPF is checked against the `send.` return-path, and DMARC passes
   on relaxed SPF alignment plus DKIM `d=dronemapcanada.ca`.
2. **WHC mailboxes** (`admin@`, `hello@`, `bc@`, `on@` sending from
   Outlook/webmail): root SPF TXT must list WHC's include and end in
   `-all`/`~all`, exactly **one** root SPF record total; WHC DKIM
   selector published as WHC shows it; root MX unchanged.
3. **DMARC:** one TXT at `_dmarc`. Create/test the
   `dmarc@dronemapcanada.ca` mailbox or forwarder **first**, then
   `v=DMARC1; p=none; rua=mailto:dmarc@dronemapcanada.ca`.
   Keep default relaxed alignment (`aspf`/`adkim` unset — strict
   `aspf=s` would break Resend's `send.` return-path alignment).
   Monitor aggregate reports 2–4 weeks, confirm Resend, Supabase
   SMTP, and WHC mailbox mail all align, then step
   `p=quarantine` → `p=reject`. (Older docs said
   `rua=mailto:admin@…`; `dmarc@` is the current plan — one record,
   one destination, don't publish both.)
4. **Prove it from headers, not dashboards:** send one of each —
   signup confirmation, resend confirmation, password reset,
   invite, invite resend, receipt — to fresh Gmail and Outlook test
   mailboxes. For each: inbox vs junk, From
   `Drone Map Canada <hello@dronemapcanada.ca>`, Reply-To
   `admin@dronemapcanada.ca` (auth mail reply-to depends on SMTP
   sender settings — check it), and `Authentication-Results`
   showing `spf=pass`, `dkim=pass` with `d=dronemapcanada.ca`, and
   `dmarc=pass`. Any `fail`/`none` stops the line: fix DNS before
   changing copy.

## Live check 4 — end-to-end matrix (fresh test mailboxes)

EN and FR, desktop + phone, ideally one run confirming on a
different device/browser than signup:

1. Signup as customer / reviewer / pilot → confirmation email →
   lands signed in on bookings / onboarding / pilot profile.
2. Resend confirmation from login (wait out the 60 s cooldown;
   second resend inside a minute stays disabled).
3. Forgot password → reset email → new password → sign in with it;
   reuse the same reset link → expired-link message, not a form.
4. Invite each role (customer, reviewer, province admin) → accept
   with password (no second confirmation email) and, separately,
   accept via Google with the invited email; wrong-email Google
   account must not claim it. Resend invite → old link dead, new
   link works. FR half of the invite email lands on the French site.
5. Google sign-in new + returning; email/password attempt on a
   Google-only account shows the Continue-with-Google guidance.
6. Record inbox/junk + SPF/DKIM/DMARC header result per message
   (check 3) and the exact landing URL per link.
