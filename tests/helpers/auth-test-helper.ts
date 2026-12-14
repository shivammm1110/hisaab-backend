import { getOutboxEmails } from "@/server/email/mailer";
import type { TestRequestOptions } from "./express-test-client";
import { extractCookieHeader, getTestServer } from "./mongo-test-env";

export const TEST_ORIGIN = "http://localhost:3000";

let testPhoneSeq = 0;
function nextTestPhone10Digits(): string {
  testPhoneSeq += 1;
  return `8${String(testPhoneSeq).padStart(9, "0")}`;
}

export function apiReq(
  path: string,
  method: string,
  options: TestRequestOptions = {},
): Promise<Response> {
  return getTestServer().request(path, method, options);
}

export async function registerAndSignInUser(params: {
  name: string;
  email: string;
  password?: string;
  phone?: string;
}): Promise<{ cookie: string; userId: string; email: string }> {
  const password = params.password ?? "HisaabStrong#2026";
  const phone = params.phone ?? nextTestPhone10Digits();

  const signUpRes = await apiReq("/api/auth/sign-up/email", "POST", {
    body: {
      name: params.name,
      email: params.email,
      password,
      phone,
    },
  });
  if (signUpRes.status !== 200) {
    throw new Error(`Sign-up failed: ${signUpRes.status} ${await signUpRes.text()}`);
  }

  const otpEmail = [...getOutboxEmails()]
    .reverse()
    .find((m) => m.to.toLowerCase() === params.email.toLowerCase() && m.otp);
  if (!otpEmail?.otp) {
    throw new Error(`Verification OTP not found in outbox for ${params.email}`);
  }

  const verifyRes = await apiReq("/api/auth/email-otp/verify-email", "POST", {
    body: {
      email: params.email,
      otp: otpEmail.otp,
    },
  });
  if (verifyRes.status !== 200) {
    throw new Error(`Verify email failed: ${verifyRes.status} ${await verifyRes.text()}`);
  }

  const cookie = extractCookieHeader(verifyRes);
  const body = (await verifyRes.json()) as {
    user?: { id: string; email: string };
  };

  if (!cookie || !body.user?.id) {
    throw new Error("Missing session cookie or user id after verification.");
  }

  return {
    cookie,
    userId: body.user.id,
    email: body.user.email,
  };
}
