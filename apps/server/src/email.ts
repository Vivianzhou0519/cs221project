import type { Notifier } from "@pooled/core";

/**
 * Email through Resend's HTTP API. Without RESEND_API_KEY, emails are only logged (subject
 * only), so local runs and tests never send anything.
 * EMAIL_FROM must be on a domain verified in Resend; the default test sender
 * (onboarding@resend.dev) can only deliver to the Resend account owner's own address.
 */
export function createNotifier(env: NodeJS.ProcessEnv = process.env): Notifier & { live: boolean } {
  const key = env.RESEND_API_KEY;
  const from = env.EMAIL_FROM ?? "Pooled <onboarding@resend.dev>";
  if (!key)
    return {
      live: false,
      async send(m) {
        console.error(`[pooled] email not sent (no RESEND_API_KEY): "${m.subject}"`);
      },
    };
  return {
    live: true,
    async send(m) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from, to: [m.to], subject: m.subject, text: m.text }),
      });
      if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 300)}`);
    },
  };
}
