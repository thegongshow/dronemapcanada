# Drone Map Canada

Marketplace for Transport Canada flight reviewers and RPAS training across Canada.

- Stage 1: static front end (`index.html`, no build step) — public marketplace.
- Stage 2: demo accounts, bookings, dashboards (simulated, localStorage).
- Stage 3: front end wired to Supabase (auth, role routing, catalog,
  bookings/payouts queries, platform admin: assign provincial admins,
  manually add/invite providers, suspend/delete). It activates when the
  Supabase anon key is pasted into `index.html` (see below); until then it
  runs in local demo mode. Stripe/serverless functions in [`api/`](api/)
  return `501 not_configured` until Vercel env vars are set.

Preview: open `index.html` or serve the folder, e.g. `python3 -m http.server`.

## Stage 3 setup (Robin + Muse)

Do these in order; keys go into Vercel env settings via secure entry —
never paste secret keys in chat or commit them (see `.env.example`).

1. **Supabase** (free): create a project at supabase.com → SQL editor →
   run `supabase/schema.sql`. Note the project URL, anon key, and
   service-role key (Settings → API). Enable Google sign-in under
   Authentication → Providers if wanted.
2. **Stripe**: use/create a Stripe account → enable **Connect** in the
   dashboard → stay in **test mode** first. Note the test secret +
   publishable keys (Developers → API keys).
3. **Vercel** (free Hobby to start): import this GitHub repo → add every
   variable from `.env.example` (test keys first) → deploy. The static
   site and `api/` functions deploy together.
4. **Stripe webhook**: Dashboard → Developers → Webhooks → add endpoint
   `https://<vercel-domain>/api/stripe-webhook` with events
   `checkout.session.completed`, `checkout.session.expired`,
   `account.updated`, `charge.dispute.created`. Put its signing secret in
   Vercel as `STRIPE_WEBHOOK_SECRET`, redeploy.
5. **Seed + test**: Muse seeds provinces/providers/services, wires the
   front end to Supabase, and runs a full test-mode pass (onboard test
   reviewer → book with test card → complete → release 70/30 → dispute →
   refund).
6. **Go live** (only after test pass + Robin's go-ahead): swap in live
   Stripe keys + live webhook secret, connect `dronemapcanada.ca` DNS at
   Web Hosting Canada to Vercel, enforce HTTPS, set Robin's profile role
   to `platform_admin` in Supabase.

## Activating real accounts (anon key)

The front end already points at Supabase project
`https://rybrfcktxcvocigvdnui.supabase.co`. One paste turns it live:

1. Supabase dashboard → project **dronemapcanada** → **Project Settings →
   API Keys** → copy the **anon public** key.
2. In `index.html`, find `const SUPABASE_ANON_KEY = "REPLACE_ME";` and
   replace `REPLACE_ME` with that key (keep the quotes). Commit/push —
   Vercel redeploys. The anon key is public-safe (RLS protects data);
   never put the `service_role` key in the front end.
3. Also add the variables from `.env.example` in Vercel (Project →
   Settings → Environment Variables) so `api/` functions work:
   `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
   (server only), Stripe keys, `SITE_URL`, `CRON_SECRET`.
4. Make Robin platform admin: sign up on the site first, then in Supabase
   SQL editor run
   `update public.profiles set role='platform_admin' where email='ROBIN_EMAIL';`
5. Provincial admins: they sign up normally, then Robin assigns them in
   Platform admin → Provinces (by email). They then land on their province
   desk at login and only see that province (enforced by RLS).
6. Providers: Robin adds them in Platform admin → Providers (name, invite
   email, province, city, certificate, services auto-created). When the
   provider signs up with that email, `/api/claim-provider` links the
   profile to their account automatically.

## Provider taxes

Providers can charge taxes if they have a tax number: Studio → Profile →
Taxes (toggle, tax number, editable GST/HST/PST/QST rates defaulting by
province). Checkout, booking cards, and receipts show subtotal / each tax /
total; the 70/30 split applies to the pre-tax subtotal and tax is paid to
the provider in full to remit. Run
`supabase/migrations/2026-12-15-provider-taxes.sql` once in the Supabase SQL
editor to add `provider_profiles.tax_number/charge_taxes/tax_rates` and
`bookings.subtotal_cents/tax_cents/tax_breakdown`.
