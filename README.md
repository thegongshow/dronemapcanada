# Drone Map Canada

Marketplace for Transport Canada flight reviewers and RPAS training across Canada.

- Stage 1: static front end (`index.html`, no build step) — public marketplace.
- Stage 2: demo accounts, bookings, dashboards (simulated, localStorage).
- Stage 3 (prep): real backend + Stripe Connect — see
  [`BACKEND_PLAN.md`](BACKEND_PLAN.md), [`supabase/schema.sql`](supabase/schema.sql),
  and serverless stubs in [`api/`](api/). Nothing is live yet; API functions
  return `501 not_configured` until env vars are set.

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
