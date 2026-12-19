import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { resetEnvCache } from "@/lib/env";
import { getCollections } from "@/server/db/collections";
import { getOutboxEmails } from "@/server/email/mailer";
import { apiReq } from "../helpers/auth-test-helper";
import {
  extractCookieHeader,
  startTestMongoHarness,
  TestMongoHarness,
} from "../helpers/mongo-test-env";

function callApi(
  path: string,
  method: string,
  body?: unknown,
  cookie?: string,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  return apiReq(path, method, {
    body,
    cookie,
    headers: extraHeaders,
  });
}

describe("M1 Authentication & Users API (Real MongoDB Replica Set)", () => {
  let harness: TestMongoHarness | undefined;

  beforeAll(async () => {
    harness = await startTestMongoHarness();
  });

  beforeEach(async () => {
    await harness?.resetCollections();
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it("GET /api/v1/health verifies MongoDB connectivity", async () => {
    const res = await callApi("/api/v1/health", "GET");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const body = (await res.json()) as { data: { status: string; database: string } };
    expect(body.data.status).toBe("ok");
    expect(body.data.database).toBe("hisaab_test");
  });

  it("handles Express CORS preflight and unknown route JSON 404 cleanly", async () => {
    const allowedPreflight = await callApi("/api/v1/me", "OPTIONS", undefined, undefined, {
      Origin: "http://localhost:3000",
    });
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:3000",
    );

    const blockedPreflight = await callApi("/api/v1/me", "OPTIONS", undefined, undefined, {
      Origin: "https://evil.example.com",
    });
    expect(blockedPreflight.status).toBe(403);

    const notFound = await callApi("/api/v1/does-not-exist", "GET");
    expect(notFound.status).toBe(404);
    const nfBody = (await notFound.json()) as { error: { code: string } };
    expect(nfBody.error.code).toBe("NOT_FOUND");
  });

  it("rejects weak/common passwords and verifies email via 6-digit OTP flow", async () => {
    // 1. Common password rejected
    const weakRes = await callApi("/api/auth/sign-up/email", "POST", {
      name: "Priya Verma",
      email: "priya@example.com",
      password: "password123",
      phone: "9811111111",
    });
    expect(weakRes.status).toBe(400);

    // 1b. Missing or non-10-digit phone rejected
    const missingPhoneRes = await callApi("/api/auth/sign-up/email", "POST", {
      name: "Priya Verma",
      email: "priya@example.com",
      password: "PriyaStrongPassword#2026",
    });
    expect(missingPhoneRes.status).toBe(400);
    const badPhoneRes = await callApi("/api/auth/sign-up/email", "POST", {
      name: "Priya Verma",
      email: "priya@example.com",
      password: "PriyaStrongPassword#2026",
      phone: "98765",
    });
    expect(badPhoneRes.status).toBe(400);

    // 2. Valid registration sends 6-digit verification OTP
    const signUpRes = await callApi("/api/auth/sign-up/email", "POST", {
      name: "Priya Verma",
      email: "priya@example.com",
      password: "PriyaStrongPassword#2026",
      phone: "9811111111",
    });
    expect(signUpRes.status).toBe(200);

    const emails = getOutboxEmails();
    expect(emails.length).toBe(1);
    const otp = emails[0]?.otp;
    expect(otp).toMatch(/^\d{6}$/);

    // 3. Unverified user cannot call /api/v1/me
    const unauthMe = await callApi("/api/v1/me", "GET");
    expect(unauthMe.status).toBe(401);

    // 4. Verify 6-digit OTP and receive httpOnly session cookie
    const verifyRes = await callApi("/api/auth/email-otp/verify-email", "POST", {
      email: "priya@example.com",
      otp,
    });
    expect(verifyRes.status).toBe(200);

    const setCookieRaw = verifyRes.headers.get("set-cookie") ?? "";
    expect(setCookieRaw.toLowerCase()).toContain("httponly");
    expect(setCookieRaw.toLowerCase()).toContain("samesite=lax");

    const cookie = extractCookieHeader(verifyRes);
    expect(cookie.length).toBeGreaterThan(0);

    // 5. GET /api/v1/me returns user profile with ObjectId string id
    const meRes = await callApi("/api/v1/me", "GET", undefined, cookie);
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as {
      data: {
        id: string;
        email: string;
        emailVerified: boolean;
        timezone: string;
        theme: string;
        currency: string;
      };
    };
    expect(ObjectId.isValid(meBody.data.id)).toBe(true);
    expect(meBody.data.email).toBe("priya@example.com");
    expect(meBody.data.emailVerified).toBe(true);
    expect(meBody.data.timezone).toBe("Asia/Kolkata");
    expect(meBody.data.theme).toBe("light");
    expect(meBody.data.currency).toBe("INR");
  });

  it("supports profile updates, CSRF origin check, password reset, and session revocation", async () => {
    // Sign up & verify
    await callApi("/api/auth/sign-up/email", "POST", {
      name: "Asha Patel",
      email: "asha@example.com",
      password: "AshaInitialPassword#2026",
      phone: "9822222222",
    });
    const verifyOtp = getOutboxEmails()[0]!.otp!;
    const verifyRes = await callApi("/api/auth/email-otp/verify-email", "POST", {
      email: "asha@example.com",
      otp: verifyOtp,
    });
    const cookie1 = extractCookieHeader(verifyRes);

    // Cross-origin request blocked by CSRF check
    const csrfBlocked = await callApi(
      "/api/v1/me",
      "PATCH",
      { name: "Evil" },
      cookie1,
      { Origin: "https://evil.example.com" },
    );
    expect(csrfBlocked.status).toBe(403);

    // Unexpected object keys rejected (Section E7)
    const unexpectedKeyRes = await callApi(
      "/api/v1/me",
      "PATCH",
      { name: "Asha Updated", extraAdminFlag: true },
      cookie1,
    );
    expect(unexpectedKeyRes.status).toBe(422);

    // Valid PATCH /api/v1/me
    const patchRes = await callApi(
      "/api/v1/me",
      "PATCH",
      { name: "Asha Updated", theme: "dark", timezone: "UTC" },
      cookie1,
    );
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as {
      data: { name: string; theme: string; timezone: string };
    };
    expect(patchBody.data.name).toBe("Asha Updated");
    expect(patchBody.data.theme).toBe("dark");
    expect(patchBody.data.timezone).toBe("UTC");

    // Sign in from a second device session
    const login2Res = await callApi("/api/auth/sign-in/email", "POST", {
      email: "asha@example.com",
      password: "AshaInitialPassword#2026",
    });
    expect(login2Res.status).toBe(200);
    const cookie2 = extractCookieHeader(login2Res);

    // List active sessions -> should show 2
    const listRes = await callApi("/api/v1/me/sessions", "GET", undefined, cookie2);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      data: Array<{ id: string; isCurrent: boolean }>;
    };
    expect(listBody.data.length).toBe(2);
    expect(listBody.data.filter((s) => s.isCurrent).length).toBe(1);

    // Revoke other sessions from session 2
    const revokeRes = await callApi(
      "/api/v1/me/sessions",
      "DELETE",
      undefined,
      cookie2,
    );
    expect(revokeRes.status).toBe(200);
    const revokeBody = (await revokeRes.json()) as { data: { revokedCount: number } };
    expect(revokeBody.data.revokedCount).toBe(1);

    // Session 1 should now be invalid
    const session1After = await callApi("/api/v1/me", "GET", undefined, cookie1);
    expect(session1After.status).toBe(401);

    // Forgot & reset password via 6-digit OTP
    const reqResetRes = await callApi(
      "/api/auth/email-otp/request-password-reset",
      "POST",
      {
        email: "asha@example.com",
      },
    );
    expect(reqResetRes.status).toBe(200);
    const resetOtp = getOutboxEmails().at(-1)!.otp!;

    const resetRes = await callApi("/api/auth/email-otp/reset-password", "POST", {
      email: "asha@example.com",
      otp: resetOtp,
      password: "AshaNewStrongPassword#2026",
    });
    expect(resetRes.status).toBe(200);

    // Sign in with new password succeeds
    const loginNewRes = await callApi("/api/auth/sign-in/email", "POST", {
      email: "asha@example.com",
      password: "AshaNewStrongPassword#2026",
    });
    expect(loginNewRes.status).toBe(200);

    // Verify /api/auth/get-session works via GET handler
    const cookieNew = extractCookieHeader(loginNewRes);
    const sessionCheck = await callApi(
      "/api/auth/get-session",
      "GET",
      undefined,
      cookieNew,
    );
    expect(sessionCheck.status).toBe(200);
  });

  it("anonymises user and erases personal data on account deletion while keeping group ledger intact", async () => {
    await callApi("/api/auth/sign-up/email", "POST", {
      name: "Bilal Khan",
      email: "bilal@example.com",
      password: "BilalStrongPassword#2026",
      phone: "9833333333",
    });
    const verifyOtp = getOutboxEmails()[0]!.otp!;
    const verifyRes = await callApi("/api/auth/email-otp/verify-email", "POST", {
      email: "bilal@example.com",
      otp: verifyOtp,
    });
    const cookie = extractCookieHeader(verifyRes);
    const meBody = (await (
      await callApi("/api/v1/me", "GET", undefined, cookie)
    ).json()) as { data: { id: string } };
    const userId = new ObjectId(meBody.data.id);

    // Seed personal transaction & group membership directly to verify transactional cleanup
    const cols = await getCollections();
    const catId = new ObjectId();
    const groupId = new ObjectId();
    await cols.personalTransactions.insertOne({
      _id: new ObjectId(),
      userId,
      kind: "expense",
      amountPaise: 45000,
      categoryId: catId,
      txnDate: "2026-12-11",
      note: "Private lunch",
      idempotencyKey: "k1",
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    });
    await cols.groupMembers.insertOne({
      _id: new ObjectId(),
      groupId,
      userId,
      displayNameSnapshot: "Bilal Khan",
      role: "member",
      status: "active",
      joinedAt: new Date(),
    });

    // Wrong password rejected
    const wrongPassRes = await callApi(
      "/api/v1/me/delete",
      "POST",
      { password: "WrongPassword#2026", confirmation: "DELETE" },
      cookie,
    );
    expect(wrongPassRes.status).toBe(422);

    // Valid delete account request
    const delRes = await callApi(
      "/api/v1/me/delete",
      "POST",
      { password: "BilalStrongPassword#2026", confirmation: "DELETE" },
      cookie,
    );
    expect(delRes.status).toBe(200);

    // Personal transactions erased, user anonymised, groupMembers preserved
    expect(await cols.personalTransactions.countDocuments({ userId })).toBe(0);
    const retainedUser = await cols.users.findOne({ _id: userId });
    expect(retainedUser?.name).toBe("Deleted user");
    expect(retainedUser?.deletedAt).toBeInstanceOf(Date);

    const retainedMember = await cols.groupMembers.findOne({ groupId, userId });
    expect(retainedMember?.displayNameSnapshot).toBe("Deleted user");
    expect(retainedMember?.status).toBe("left");

    // Deleted session no longer authenticates
    const afterMe = await callApi("/api/v1/me", "GET", undefined, cookie);
    expect(afterMe.status).toBe(401);
  });

  it("accepts 000000 OTP alongside real OTPs when in test mode and rejects 000000 when test OTP is disabled", async () => {
    const signUpRes = await callApi("/api/auth/sign-up/email", "POST", {
      name: "Test Otp User",
      email: "testotp@example.com",
      password: "TestOtpStrongPassword#2026",
      phone: "9844444444",
    });
    expect(signUpRes.status).toBe(200);

    // Other invalid codes are still rejected
    const badOtpRes = await callApi("/api/auth/email-otp/verify-email", "POST", {
      email: "testotp@example.com",
      otp: "111111",
    });
    expect(badOtpRes.status).toBe(400);

    // When test OTP is disabled in production without ALLOW_TEST_OTP=true, 000000 is rejected
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAllowTestOtp = process.env.ALLOW_TEST_OTP;
    try {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete process.env.ALLOW_TEST_OTP;
      resetEnvCache();

      const prodBlocked = await callApi("/api/auth/email-otp/verify-email", "POST", {
        email: "testotp@example.com",
        otp: "000000",
      });
      expect(prodBlocked.status).toBe(400);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
      if (prevAllowTestOtp === undefined) delete process.env.ALLOW_TEST_OTP;
      else process.env.ALLOW_TEST_OTP = prevAllowTestOtp;
      resetEnvCache();
    }

    // Back in NODE_ENV=test, 000000 verifies email cleanly
    const verifyRes = await callApi("/api/auth/email-otp/verify-email", "POST", {
      email: "testotp@example.com",
      otp: "000000",
    });
    expect(verifyRes.status).toBe(200);
    const cookie = extractCookieHeader(verifyRes);
    const meRes = await callApi("/api/v1/me", "GET", undefined, cookie);
    expect(meRes.status).toBe(200);

    // Password reset also accepts 000000 in test mode
    const reqResetRes = await callApi(
      "/api/auth/email-otp/request-password-reset",
      "POST",
      { email: "testotp@example.com" },
    );
    expect(reqResetRes.status).toBe(200);

    const resetRes = await callApi("/api/auth/email-otp/reset-password", "POST", {
      email: "testotp@example.com",
      otp: "000000",
      password: "TestOtpResetStrong#2026",
    });
    expect(resetRes.status).toBe(200);

    const loginRes = await callApi("/api/auth/sign-in/email", "POST", {
      email: "testotp@example.com",
      password: "TestOtpResetStrong#2026",
    });
    expect(loginRes.status).toBe(200);
  });

  it("issues rotating refresh tokens, refreshes expired access sessions, blocks reuse attacks, and revokes on sign-out", async () => {
    await callApi("/api/auth/sign-up/email", "POST", {
      name: "Refresh User",
      email: "refresh@example.com",
      password: "RefreshStrongPassword#2026",
      phone: "9855555555",
    });
    const verifyRes = await callApi("/api/auth/email-otp/verify-email", "POST", {
      email: "refresh@example.com",
      otp: "000000",
    });
    expect(verifyRes.status).toBe(200);

    const cookie1 = extractCookieHeader(verifyRes);
    expect(cookie1).toContain("better-auth.session_token=");
    expect(cookie1).toContain("hisaab.refresh_token=");

    const me1 = await callApi("/api/v1/me", "GET", undefined, cookie1);
    expect(me1.status).toBe(200);
    const me1Body = (await me1.json()) as { data: { id: string } };
    const userId = new ObjectId(me1Body.data.id);

    // Expire active Better Auth session in MongoDB while refresh token remains valid
    const cols = await getCollections();
    await cols.sessions.updateMany(
      { userId: { $in: [userId, userId.toHexString()] } as never },
      { $set: { expiresAt: new Date(Date.now() - 60_000) } },
    );
    const expiredMe = await callApi("/api/v1/me", "GET", undefined, cookie1);
    expect(expiredMe.status).toBe(401);

    // Rotate refresh token via POST /api/auth/refresh (cookie + empty JSON body)
    const refreshRes = await callApi("/api/auth/refresh", "POST", {}, cookie1);
    expect(refreshRes.status).toBe(200);
    const cookie2 = extractCookieHeader(refreshRes, cookie1);
    expect(cookie2).not.toBe(cookie1);

    const refreshBody = (await refreshRes.json()) as {
      status: boolean;
      accessExpiresAt: string;
      refreshExpiresAt: string;
    };
    expect(refreshBody.status).toBe(true);
    expect(Date.parse(refreshBody.accessExpiresAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(refreshBody.refreshExpiresAt)).toBeGreaterThan(
      Date.parse(refreshBody.accessExpiresAt),
    );

    // New access session works immediately & superseded session was cleaned up
    const meAfterRefresh = await callApi("/api/v1/me", "GET", undefined, cookie2);
    expect(meAfterRefresh.status).toBe(200);
    const activeSessions = await cols.sessions.countDocuments({
      userId: { $in: [userId, userId.toHexString()] } as never,
      expiresAt: { $gt: new Date() },
    });
    expect(activeSessions).toBe(1);

    // Reuse detection: replaying the old rotated refresh token revokes the entire token family + session
    const reuseRes = await callApi("/api/auth/refresh", "POST", {}, cookie1);
    expect(reuseRes.status).toBe(401);

    const meAfterReuse = await callApi("/api/v1/me", "GET", undefined, cookie2);
    expect(meAfterReuse.status).toBe(401);
    const refreshAfterReuse = await callApi("/api/auth/refresh", "POST", {}, cookie2);
    expect(refreshAfterReuse.status).toBe(401);

    // Phone login via /api/auth/sign-in/identifier also issues a fresh refresh token,
    // and sign-out revokes it cleanly.
    const phoneLoginRes = await callApi("/api/auth/sign-in/identifier", "POST", {
      identifier: "9855555555",
      password: "RefreshStrongPassword#2026",
    });
    expect(phoneLoginRes.status).toBe(200);
    const phoneCookie = extractCookieHeader(phoneLoginRes);
    expect(phoneCookie).toContain("hisaab.refresh_token=");

    const signOutRes = await callApi("/api/auth/sign-out", "POST", {}, phoneCookie);
    expect(signOutRes.status).toBe(200);
    const refreshAfterSignOut = await callApi(
      "/api/auth/refresh",
      "POST",
      {},
      phoneCookie,
    );
    expect(refreshAfterSignOut.status).toBe(401);
  });

  it("supports forgot/reset password via both email and phone number with 000000 OTP and revokes prior tokens", async () => {
    await callApi("/api/auth/sign-up/email", "POST", {
      name: "Reset Phone User",
      email: "reset.phone@example.com",
      password: "InitialResetPassword#2026",
      phone: "9866666666",
    });
    const verifyRes = await callApi("/api/auth/email-otp/verify-email", "POST", {
      email: "reset.phone@example.com",
      otp: "000000",
    });
    expect(verifyRes.status).toBe(200);
    const initialCookie = extractCookieHeader(verifyRes);

    // Invalid phone/email format rejected cleanly
    const badFormatReq = await callApi("/api/auth/password-reset/request", "POST", {
      identifier: "12345",
    });
    expect(badFormatReq.status).toBe(422);

    // Non-existent phone returns 200 to prevent account enumeration
    const unknownReq = await callApi("/api/auth/password-reset/request", "POST", {
      identifier: "9800000000",
    });
    expect(unknownReq.status).toBe(200);

    // Request password reset by 10-digit phone number
    const reqByPhone = await callApi("/api/auth/password-reset/request", "POST", {
      identifier: "9866666666",
    });
    expect(reqByPhone.status).toBe(200);
    expect(getOutboxEmails().at(-1)?.to).toBe("reset.phone@example.com");

    // In production without ALLOW_TEST_OTP=true, 000000 is still rejected on phone reset
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAllowTestOtp = process.env.ALLOW_TEST_OTP;
    try {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete process.env.ALLOW_TEST_OTP;
      resetEnvCache();

      const blockedPhoneReset = await callApi(
        "/api/auth/password-reset/confirm",
        "POST",
        {
          identifier: "9866666666",
          otp: "000000",
          password: "PhoneResetStrong#2026",
        },
      );
      expect(blockedPhoneReset.status).toBe(400);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
      if (prevAllowTestOtp === undefined) delete process.env.ALLOW_TEST_OTP;
      else process.env.ALLOW_TEST_OTP = prevAllowTestOtp;
      resetEnvCache();
    }

    // Confirm password reset using 10-digit phone + 000000 test OTP
    const confirmByPhone = await callApi(
      "/api/auth/password-reset/confirm",
      "POST",
      {
        identifier: "9866666666",
        otp: "000000",
        password: "PhoneResetStrong#2026",
      },
    );
    expect(confirmByPhone.status).toBe(200);

    // Old session & refresh token are revoked after password reset
    const oldMeRes = await callApi("/api/v1/me", "GET", undefined, initialCookie);
    expect(oldMeRes.status).toBe(401);
    const oldRefreshRes = await callApi(
      "/api/auth/refresh",
      "POST",
      {},
      initialCookie,
    );
    expect(oldRefreshRes.status).toBe(401);

    // Old password fails, new password works via both phone & email
    const oldLoginFail = await callApi("/api/auth/sign-in/identifier", "POST", {
      identifier: "9866666666",
      password: "InitialResetPassword#2026",
    });
    expect(oldLoginFail.status).toBe(401);

    const newLoginPhone = await callApi("/api/auth/sign-in/identifier", "POST", {
      identifier: "9866666666",
      password: "PhoneResetStrong#2026",
    });
    expect(newLoginPhone.status).toBe(200);

    // Also verify email reset flow via /api/auth/password-reset/request & /confirm
    const reqByEmail = await callApi("/api/auth/password-reset/request", "POST", {
      identifier: "reset.phone@example.com",
    });
    expect(reqByEmail.status).toBe(200);
    const confirmByEmail = await callApi(
      "/api/auth/password-reset/confirm",
      "POST",
      {
        identifier: "reset.phone@example.com",
        otp: "000000",
        password: "EmailResetStrong#2026",
      },
    );
    expect(confirmByEmail.status).toBe(200);

    const finalLogin = await callApi("/api/auth/sign-in/email", "POST", {
      email: "reset.phone@example.com",
      password: "EmailResetStrong#2026",
    });
    expect(finalLogin.status).toBe(200);
  });
});
