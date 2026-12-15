// POST /api/send-email
// Body: { type: "welcome_provider", name?, city?, province? }
// Auth: Supabase JWT. Sends the welcome email to the signed-in user
// (used after reviewer onboarding; invite claim sends it server-side).
// Graceful no-op ({sent:false, skipped}) until RESEND_API_KEY is set.
import { requireUser } from "./_lib.js";
import { sendEmail, welcomeProviderEmail } from "./_email.js";

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const user = await requireUser(req);
  if (!user?.email) return res.status(401).json({ error: "sign_in_required" });

  const { type, name, city, province } = req.body || {};
  if (type !== "welcome_provider")
    return res.status(400).json({ error: "unknown_type" });

  const msg = welcomeProviderEmail({ name, city, province });
  const result = await sendEmail({ to: user.email, ...msg });
  return res.status(200).json(result);
}
