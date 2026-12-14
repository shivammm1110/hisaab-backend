import { getEnv } from "@/lib/env";

export interface OutboxEmail {
  to: string;
  subject: string;
  text: string;
  otp?: string;
  sentAt: Date;
}

const testOutbox: OutboxEmail[] = [];

export function getOutboxEmails(): readonly OutboxEmail[] {
  return testOutbox;
}

export function clearOutboxEmails(): void {
  testOutbox.length = 0;
}

export async function sendTransactionalEmail(params: {
  to: string;
  subject: string;
  text: string;
  otp?: string;
}): Promise<void> {
  const env = getEnv();

  if (env.nodeEnv !== "production") {
    testOutbox.push({
      to: params.to,
      subject: params.subject,
      text: params.text,
      otp: params.otp,
      sentAt: new Date(),
    });
  }

  if (env.resendApiKey) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.resendApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: env.smtpFrom,
        to: [params.to],
        subject: params.subject,
        text: params.text,
      }),
    });
    if (!res.ok) {
      throw new Error(`Email delivery failed with status ${res.status}`);
    }
    return;
  }

  // Never log raw OTPs or email addresses in production logs (Section E7).
  if (env.nodeEnv === "development") {
    console.info(`[Hisaab Dev Mail] Subject: "${params.subject}" (OTP=${params.otp ?? "n/a"})`);
  }
}
