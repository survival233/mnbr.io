/** Operator email through Resend's HTTP API. Alerts go to staff only, never to shoppers or travelers. */
export interface AlertEmail {
  subject: string;
  text: string;
  /** Resend drops a repeat with the same key for 24h, so a retry does not send twice. */
  idempotencyKey?: string;
}

export async function sendAlertEmail({ subject, text, idempotencyKey }: AlertEmail): Promise<void> {
  const { RESEND_API_KEY: key, ALERT_EMAIL_FROM: from, ALERT_EMAIL_TO } = process.env;
  const to = (ALERT_EMAIL_TO ?? "").split(",").map((a) => a.trim()).filter(Boolean);
  if (!key || !from || !to.length) {
    throw new Error("alert email is not configured: set RESEND_API_KEY, ALERT_EMAIL_FROM and ALERT_EMAIL_TO");
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body: JSON.stringify({ from, to, subject, text }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`alert email was not accepted (${res.status}): ${(await res.text()).slice(0, 300)}`);
}
