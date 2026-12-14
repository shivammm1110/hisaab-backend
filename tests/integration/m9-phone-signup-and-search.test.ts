import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { getOutboxEmails } from "@/server/email/mailer";
import type { UserDto, UserPhoneSearchResultDto } from "@/validation/auth";
import type { GroupDetailDto, GroupMemberDto } from "@/validation/group";
import { apiReq } from "../helpers/auth-test-helper";
import {
  extractCookieHeader,
  startTestMongoHarness,
  TestMongoHarness,
} from "../helpers/mongo-test-env";

async function registerUserWithPhone(params: {
  name: string;
  email: string;
  phone: string;
}): Promise<{ cookie: string; userId: string }> {
  const password = "HisaabStrong#2026";
  const signUpRes = await apiReq("/api/auth/sign-up/email", "POST", {
    body: {
      name: params.name,
      email: params.email,
      password,
      phone: params.phone,
    },
  });
  if (signUpRes.status !== 200) {
    throw new Error(
      `Sign-up failed: ${signUpRes.status} ${await signUpRes.text()}`,
    );
  }

  const otpEmail = [...getOutboxEmails()]
    .reverse()
    .find((m) => m.to.toLowerCase() === params.email.toLowerCase() && m.otp);
  if (!otpEmail?.otp) {
    throw new Error(`Verification OTP not found for ${params.email}`);
  }

  const verifyRes = await apiReq("/api/auth/email-otp/verify-email", "POST", {
    body: { email: params.email, otp: otpEmail.otp },
  });
  if (verifyRes.status !== 200) {
    throw new Error(
      `Verify failed: ${verifyRes.status} ${await verifyRes.text()}`,
    );
  }
  const cookie = extractCookieHeader(verifyRes);
  const body = (await verifyRes.json()) as { user: { id: string } };
  return { cookie, userId: body.user.id };
}

describe("Phone signup, phone user search & direct registered member addition", () => {
  let harness: TestMongoHarness;

  beforeAll(async () => {
    harness = await startTestMongoHarness();
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  beforeEach(async () => {
    await harness.resetCollections();
  });

  it("captures unique canonical phones on sign-up, finds users by phone, and adds them on group create and member add", async () => {
    const alice = await registerUserWithPhone({
      name: "Alice Verma",
      email: "alice.phone@example.com",
      phone: "+91 98765 43210",
    });
    const bob = await registerUserWithPhone({
      name: "Bob Nair",
      email: "bob.phone@example.com",
      phone: "9123456789",
    });
    const charlie = await registerUserWithPhone({
      name: "Charlie Rao",
      email: "charlie.phone@example.com",
      phone: "09988776655",
    });

    // 1. Canonical phone stored & returned on /api/v1/me
    const aliceMe = ((
      await (
        await apiReq("/api/v1/me", "GET", { cookie: alice.cookie })
      ).json()
    ) as { data: UserDto }).data;
    expect(aliceMe.phone).toBe("+919876543210");

    // 2. Duplicate phone in different format rejected cleanly at sign-up
    const dupRes = await apiReq("/api/auth/sign-up/email", "POST", {
      body: {
        name: "Imposter",
        email: "imp@example.com",
        password: "HisaabStrong#2026",
        phone: "09876543210",
      },
    });
    expect(dupRes.status).toBe(400);
    const dupPhoneBody = (await dupRes.json()) as { message?: string };
    expect(dupPhoneBody.message).toContain(
      "An account with this phone number already exists",
    );

    // 2b. Duplicate email rejected cleanly with explicit message
    const dupEmailRes = await apiReq("/api/auth/sign-up/email", "POST", {
      body: {
        name: "Imposter Email",
        email: "alice.phone@example.com",
        password: "HisaabStrong#2026",
        phone: "9900001122",
      },
    });
    expect(dupEmailRes.status).toBe(400);
    const dupEmailBody = (await dupEmailRes.json()) as { message?: string };
    expect(dupEmailBody.message).toContain(
      "An account with this email already exists",
    );

    // 2c. Duplicate both email & phone returns combined message
    const dupBothRes = await apiReq("/api/auth/sign-up/email", "POST", {
      body: {
        name: "Imposter Both",
        email: "alice.phone@example.com",
        password: "HisaabStrong#2026",
        phone: "9876543210",
      },
    });
    expect(dupBothRes.status).toBe(400);
    const dupBothBody = (await dupBothRes.json()) as { message?: string };
    expect(dupBothBody.message).toContain(
      "email and phone number already exists",
    );

    // 3. Search by phone number returns name without leaking email
    const foundRes = await apiReq(
      "/api/v1/users/search?phone=9876543210",
      "GET",
      { cookie: bob.cookie },
    );
    expect(foundRes.status).toBe(200);
    const found = ((await foundRes.json()) as {
      data: UserPhoneSearchResultDto;
    }).data;
    expect(found).toEqual({
      found: true,
      isSelf: false,
      user: { id: alice.userId, name: "Alice Verma" },
    });
    expect("email" in (found.user ?? {})).toBe(false);

    // Searching own phone indicates isSelf=true
    const selfRes = await apiReq(
      "/api/v1/users/search?phone=%2B919123456789",
      "GET",
      { cookie: bob.cookie },
    );
    expect(
      ((await selfRes.json()) as { data: UserPhoneSearchResultDto }).data
        .isSelf,
    ).toBe(true);

    // Unknown phone returns found=false
    const missRes = await apiReq("/api/v1/users/search?phone=9000000001", "GET", {
      cookie: bob.cookie,
    });
    expect(
      ((await missRes.json()) as { data: UserPhoneSearchResultDto }).data,
    ).toEqual({
      found: false,
      isSelf: false,
      user: null,
    });

    // 4. Bob creates group passing Alice via memberUserIds + 1 placeholder
    const createGroupRes = await apiReq("/api/v1/groups", "POST", {
      cookie: bob.cookie,
      body: {
        name: "Pune Weekend",
        type: "trip",
        memberUserIds: [alice.userId],
        placeholderMemberNames: ["Guest"],
      },
    });
    expect(createGroupRes.status).toBe(201);
    const createdDetail = ((await createGroupRes.json()) as {
      data: GroupDetailDto;
    }).data;
    expect(createdDetail.members).toHaveLength(3);
    const aliceMember = createdDetail.members.find(
      (m) => m.userId === alice.userId,
    )!;
    expect(aliceMember.isPlaceholder).toBe(false);
    expect(aliceMember.displayName).toBe("Alice Verma");

    // Alice can immediately view the group without needing an invite
    const aliceViewRes = await apiReq(
      `/api/v1/groups/${createdDetail.group.id}`,
      "GET",
      { cookie: alice.cookie },
    );
    expect(aliceViewRes.status).toBe(200);

    // Alice received Added-to-group notification
    const aliceNotifs = await harness.db
      .collection("notifications")
      .find({ userId: new ObjectId(alice.userId), type: "member_joined" })
      .toArray();
    expect(aliceNotifs.length).toBeGreaterThanOrEqual(1);

    // 5. Bob directly adds Charlie by userId to existing group; adding Alice again returns 400
    const addCharlieRes = await apiReq(
      `/api/v1/groups/${createdDetail.group.id}/members`,
      "POST",
      {
        cookie: bob.cookie,
        body: { userId: charlie.userId },
      },
    );
    expect(addCharlieRes.status).toBe(201);
    const addedCharlie = (
      await apiReq(`/api/v1/groups/${createdDetail.group.id}/members`, "POST", {
        cookie: bob.cookie,
        body: { userId: alice.userId },
      })
    ).status;
    expect(addedCharlie).toBe(400);
    expect(
      ((await addCharlieRes.json()) as { data: GroupMemberDto }).data
        .displayName,
    ).toBe("Charlie Rao");
  });
});
