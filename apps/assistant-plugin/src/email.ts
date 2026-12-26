/** Sends sign-in codes. */
export type SendCode = (email: string, code: string) => Promise<void>;

/** Local testing only: the code appears in the terminal instead of an inbox. */
export const printCode: SendCode = async (email, code) => {
  console.log(`\n  Sign-in code for ${email}: ${code}\n`);
};

/** Through Resend's HTTP API, like the staff alerts in apps/api/src/alerts/email.ts. */
export const resendCode = (key: string, from: string): SendCode => async (email, code) => {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      from, to: [email], subject: `${code} is your MNBR code`,
      text: `Your MNBR code is ${code}. It works for 10 minutes.\n\nIt connects an AI assistant to your MNBR account. Never share it. If you didn't ask for it, ignore this email.`,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`sign-in email was not accepted (${res.status})`);
};
