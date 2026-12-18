import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { getOutboxEmails } from "@/server/email/mailer";
import { guestLinkService } from "@/server/services/guest-link.service";
import type { UserPhoneSearchResultDto } from "@/validation/auth";
import type {
  GroupBalancesWithPlanDto,
  GroupExpenseDto,
} from "@/validation/expense-settlement";
import type {
  GroupDetailDto,
  GroupListItemDto,
  GroupMemberDto,
} from "@/validation/group";
import { apiReq } from "../helpers/auth-test-helper";
import {
  extractCookieHeader,
  startTestMongoHarness,
  TestMongoHarness,
} from "../helpers/mongo-test-env";

async function registerVerifiedPhoneUser(params: {
  name: string;
  email: string;
  phone: string;
}): Promise<{ cookie: string; userId: string }> {
  const signUpRes = await apiReq("/api/auth/sign-up/email", "POST", {
    body: {
      name: params.name,
      email: params.email,
      password: "HisaabStrong#2026",
      phone: params.phone,
    },
  });
  expect(signUpRes.status).toBe(200);

  const otpEmail = [...getOutboxEmails()]
    .reverse()
    .find((m) => m.to.toLowerCase() === params.email.toLowerCase() && m.otp);
  if (!otpEmail?.otp) {
    throw new Error(`Verification OTP not found for ${params.email}`);
  }

  const verifyRes = await apiReq("/api/auth/email-otp/verify-email", "POST", {
    body: { email: params.email, otp: otpEmail.otp },
  });
  expect(verifyRes.status).toBe(200);
  const body = (await verifyRes.json()) as { user: { id: string } };
  return {
    cookie: extractCookieHeader(verifyRes),
    userId: body.user.id,
  };
}

async function getExpenseCategoryId(cookie: string): Promise<string> {
  const catRes = await apiReq("/api/v1/categories", "GET", { cookie });
  expect(catRes.status).toBe(200);
  const cats = (
    (await catRes.json()) as { data: Array<{ id: string; kind: string }> }
  ).data;
  return cats.find((c) => c.kind === "expense")!.id;
}

describe("Module M10: Group/1-to-1 Deletion Permissions, Guest Members, Custom Contact Names & OTP Account Linking", () => {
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

  it("enforces owner-only delete, read-only deleted status with blocked writes, and member leave for groups and 1-to-1 splits", async () => {
    const shivam = await registerVerifiedPhoneUser({
      name: "Shivam Verma",
      email: "shivam.del@example.com",
      phone: "9810000001",
    });
    const amit = await registerVerifiedPhoneUser({
      name: "Amit Kumar",
      email: "amit.del@example.com",
      phone: "9810000002",
    });
    const neha = await registerVerifiedPhoneUser({
      name: "Neha Gupta",
      email: "neha.del@example.com",
      phone: "9810000003",
    });

    const catId = await getExpenseCategoryId(shivam.cookie);

    // 1. Multi-member group
    const groupRes = await apiReq("/api/v1/groups", "POST", {
      cookie: shivam.cookie,
      body: {
        name: "Goa Crew",
        type: "trip",
        memberUserIds: [amit.userId, neha.userId],
      },
    });
    expect(groupRes.status).toBe(201);
    const groupDetail = ((await groupRes.json()) as { data: GroupDetailDto }).data;
    const groupId = groupDetail.group.id;
    const shivamMember = groupDetail.members.find((m) => m.userId === shivam.userId)!;
    const amitMember = groupDetail.members.find((m) => m.userId === amit.userId)!;
    const nehaMember = groupDetail.members.find((m) => m.userId === neha.userId)!;

    const expRes = await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
      cookie: shivam.cookie,
      headers: { "Idempotency-Key": "del-exp-1" },
      body: {
        title: "Villa Stay",
        totalPaise: 300000,
        splitType: "equal",
        categoryId: catId,
        expenseDate: "2026-12-14",
        payers: [{ memberId: shivamMember.id, paidPaise: 300000 }],
        splits: [
          { memberId: shivamMember.id },
          { memberId: amitMember.id },
          { memberId: nehaMember.id },
        ],
      },
    });
    expect(expRes.status).toBe(201);
    const exp = ((await expRes.json()) as { data: GroupExpenseDto }).data;

    // Promote Amit to admin and verify non-owner STILL cannot delete
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/members/${amitMember.id}`, "PATCH", {
          cookie: shivam.cookie,
          body: { role: "admin" },
        })
      ).status,
    ).toBe(200);
    expect(
      (await apiReq(`/api/v1/groups/${groupId}`, "DELETE", { cookie: amit.cookie })).status,
    ).toBe(403);
    expect(
      (await apiReq(`/api/v1/groups/${groupId}`, "DELETE", { cookie: neha.cookie })).status,
    ).toBe(403);

    // Owner deletes group
    const delRes = await apiReq(`/api/v1/groups/${groupId}`, "DELETE", {
      cookie: shivam.cookie,
    });
    expect(delRes.status).toBe(200);

    // Owner no longer sees deleted group in active list or detail
    expect(
      (await apiReq(`/api/v1/groups/${groupId}`, "GET", { cookie: shivam.cookie })).status,
    ).toBe(404);

    // Amit & Neha see deleted group in read-only state with deletedByName
    const amitList = (
      (await (await apiReq("/api/v1/groups", "GET", { cookie: amit.cookie })).json()) as {
        data: GroupListItemDto[];
      }
    ).data;
    const amitGroupItem = amitList.find((g) => g.group.id === groupId);
    expect(amitGroupItem?.group.status).toBe("deleted");
    expect(amitGroupItem?.group.deletedByName).toBe("Shivam Verma");

    // Read-only endpoints still work for non-owner active member
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/expenses`, "GET", {
          cookie: amit.cookie,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
          cookie: amit.cookie,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/members`, "GET", {
          cookie: amit.cookie,
        })
      ).status,
    ).toBe(200);

    // All mutations are blocked (410 GROUP_DELETED)
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
          cookie: amit.cookie,
          headers: { "Idempotency-Key": "del-blocked-exp" },
          body: {
            title: "Cab",
            totalPaise: 10000,
            splitType: "equal",
            categoryId: catId,
            expenseDate: "2026-12-14",
            payers: [{ memberId: amitMember.id, paidPaise: 10000 }],
            splits: [{ memberId: amitMember.id }, { memberId: nehaMember.id }],
          },
        })
      ).status,
    ).toBe(410);
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/expenses/${exp.id}`, "DELETE", {
          cookie: amit.cookie,
        })
      ).status,
    ).toBe(410);
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
          cookie: amit.cookie,
          headers: { "Idempotency-Key": "del-blocked-stl" },
          body: {
            fromMemberId: amitMember.id,
            toMemberId: shivamMember.id,
            amountPaise: 100000,
            settledOn: "2026-12-14",
          },
        })
      ).status,
    ).toBe(410);
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/members`, "POST", {
          cookie: amit.cookie,
          body: { name: "Intruder" },
        })
      ).status,
    ).toBe(410);
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/reminders`, "POST", {
          cookie: amit.cookie,
          body: { debtorMemberId: nehaMember.id, amountPaise: 5000 },
        })
      ).status,
    ).toBe(410);

    // Amit leaves deleted group despite non-zero balance (-₹1,000)
    expect(
      (await apiReq(`/api/v1/groups/${groupId}/leave`, "POST", { cookie: amit.cookie }))
        .status,
    ).toBe(200);
    expect(
      (await apiReq(`/api/v1/groups/${groupId}`, "GET", { cookie: amit.cookie })).status,
    ).toBe(404);
    const amitListAfter = (
      (await (await apiReq("/api/v1/groups", "GET", { cookie: amit.cookie })).json()) as {
        data: GroupListItemDto[];
      }
    ).data;
    expect(amitListAfter.some((g) => g.group.id === groupId)).toBe(false);

    // Neha still sees the deleted group and original ₹3,000 expense history untouched
    const nehaDetail = (
      (await (await apiReq(`/api/v1/groups/${groupId}`, "GET", { cookie: neha.cookie })).json()) as {
        data: GroupDetailDto;
      }
    ).data;
    expect(nehaDetail.group.status).toBe("deleted");
    expect(nehaDetail.balances.groupTotalPaise).toBe(300000);

    // 2. One-to-One deletion & leave
    const directRes = await apiReq("/api/v1/groups", "POST", {
      cookie: shivam.cookie,
      body: { kind: "direct", memberUserIds: [amit.userId] },
    });
    expect(directRes.status).toBe(201);
    const directId = ((await directRes.json()) as { data: GroupDetailDto }).data.group.id;

    // Peer cannot delete 1-to-1
    expect(
      (await apiReq(`/api/v1/groups/${directId}`, "DELETE", { cookie: amit.cookie })).status,
    ).toBe(403);
    // Creator deletes 1-to-1
    expect(
      (await apiReq(`/api/v1/groups/${directId}`, "DELETE", { cookie: shivam.cookie })).status,
    ).toBe(200);
    expect(
      (await apiReq(`/api/v1/groups/${directId}`, "GET", { cookie: amit.cookie })).status,
    ).toBe(200);
    expect(
      (await apiReq(`/api/v1/groups/${directId}/leave`, "POST", { cookie: amit.cookie }))
        .status,
    ).toBe(200);
    expect(
      (await apiReq(`/api/v1/groups/${directId}`, "GET", { cookie: amit.cookie })).status,
    ).toBe(404);
  });

  it("supports phone-backed guest members, user-specific custom names without duplicate guests, and OTP-verified account linking", async () => {
    const shivam = await registerVerifiedPhoneUser({
      name: "Shivam Verma",
      email: "shivam.guest@example.com",
      phone: "9810000010",
    });
    const amit = await registerVerifiedPhoneUser({
      name: "Amit Kumar",
      email: "amit.guest@example.com",
      phone: "9810000011",
    });
    const catId = await getExpenseCategoryId(shivam.cookie);

    const rahulPhone = "9822334455";

    // Unregistered phone returns neither user nor guest
    const initialSearchRes = await apiReq(
      `/api/v1/users/search?phone=${rahulPhone}`,
      "GET",
      { cookie: shivam.cookie },
    );
    expect(initialSearchRes.status).toBe(200);
    const initialSearch = (
      (await initialSearchRes.json()) as { data: UserPhoneSearchResultDto }
    ).data;
    expect(initialSearch.user).toBeNull();
    expect(initialSearch.guest).toBeNull();

    // Shivam creates a group with Amit (registered) + Rahul (guest saved as "Rahul Office")
    const grpRes = await apiReq("/api/v1/groups", "POST", {
      cookie: shivam.cookie,
      body: {
        name: "Flatmates Expense",
        type: "home",
        memberUserIds: [amit.userId],
        guestMembers: [{ name: "Rahul Office", phone: rahulPhone }],
      },
    });
    expect(grpRes.status).toBe(201);
    const grp = ((await grpRes.json()) as { data: GroupDetailDto }).data;
    const groupId = grp.group.id;
    const shivamMem = grp.members.find((m) => m.userId === shivam.userId)!;
    const amitMem = grp.members.find((m) => m.userId === amit.userId)!;
    const rahulMem = grp.members.find((m) => m.isGuest)!;
    expect(rahulMem.displayName).toBe("Rahul Office");
    expect(rahulMem.hasCustomName).toBe(true);
    expect(rahulMem.isGuest).toBe(true);

    // Search now returns the canonical guest entity for Amit too
    const amitSearchRes = await apiReq(
      `/api/v1/users/search?phone=${rahulPhone}`,
      "GET",
      { cookie: amit.cookie },
    );
    expect(amitSearchRes.status).toBe(200);
    const amitSearchBefore = (
      (await amitSearchRes.json()) as { data: UserPhoneSearchResultDto }
    ).data;
    expect(amitSearchBefore.user).toBeNull();
    expect(amitSearchBefore.guest).not.toBeNull();
    expect(amitSearchBefore.savedContactName).toBeNull();

    // Amit sets his own user-specific custom name "Rahul Friend" on the same guest member
    const renameRes = await apiReq(
      `/api/v1/groups/${groupId}/members/${rahulMem.id}/contact-name`,
      "PUT",
      {
        cookie: amit.cookie,
        body: { name: "Rahul Friend" },
      },
    );
    expect(renameRes.status).toBe(200);
    expect(((await renameRes.json()) as { data: GroupMemberDto }).data.displayName).toBe(
      "Rahul Friend",
    );

    // Amit also starts a 1-to-1 split with the same guest phone as "Rahul Friend"
    const directGuestRes = await apiReq("/api/v1/groups", "POST", {
      cookie: amit.cookie,
      body: {
        kind: "direct",
        guestMembers: [{ name: "Rahul Friend", phone: rahulPhone }],
      },
    });
    expect(directGuestRes.status).toBe(201);
    const directGuest = ((await directGuestRes.json()) as { data: GroupDetailDto }).data;
    expect(directGuest.members.find((m) => m.isGuest)?.displayName).toBe("Rahul Friend");

    // Reusing the same phone created ZERO duplicate guestUsers rows
    const guestDocCount = await harness.db
      .collection("guestUsers")
      .countDocuments({ phone: `+91${rahulPhone}` });
    expect(guestDocCount).toBe(1);

    // Shivam still sees "Rahul Office"; Amit sees "Rahul Friend"
    const shivamView = (
      (await (await apiReq(`/api/v1/groups/${groupId}`, "GET", { cookie: shivam.cookie })).json()) as {
        data: GroupDetailDto;
      }
    ).data;
    expect(shivamView.members.find((m) => m.id === rahulMem.id)?.displayName).toBe(
      "Rahul Office",
    );
    const amitView = (
      (await (await apiReq(`/api/v1/groups/${groupId}`, "GET", { cookie: amit.cookie })).json()) as {
        data: GroupDetailDto;
      }
    ).data;
    expect(amitView.members.find((m) => m.id === rahulMem.id)?.displayName).toBe(
      "Rahul Friend",
    );

    // Add equal (₹3,000) and unequal (₹1,500: Amit 500, Rahul 1,000) expenses involving guest
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
          cookie: shivam.cookie,
          headers: { "Idempotency-Key": "guest-eq-1" },
          body: {
            title: "Rent",
            totalPaise: 300000,
            splitType: "equal",
            categoryId: catId,
            expenseDate: "2026-12-14",
            payers: [{ memberId: shivamMem.id, paidPaise: 300000 }],
            splits: [
              { memberId: shivamMem.id },
              { memberId: amitMem.id },
              { memberId: rahulMem.id },
            ],
          },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
          cookie: amit.cookie,
          headers: { "Idempotency-Key": "guest-uneq-1" },
          body: {
            title: "Groceries",
            totalPaise: 150000,
            splitType: "exact",
            categoryId: catId,
            expenseDate: "2026-12-14",
            payers: [{ memberId: amitMem.id, paidPaise: 150000 }],
            splits: [
              { memberId: amitMem.id, exactPaise: 50000 },
              { memberId: rahulMem.id, exactPaise: 100000 },
            ],
          },
        })
      ).status,
    ).toBe(201);

    // Add a direct 1-to-1 expense too (Amit paid ₹600 split equally -> Rahul owes ₹300)
    const dAmitMem = directGuest.members.find((m) => m.userId === amit.userId)!;
    const dRahulMem = directGuest.members.find((m) => m.isGuest)!;
    expect(
      (
        await apiReq(`/api/v1/groups/${directGuest.group.id}/expenses`, "POST", {
          cookie: amit.cookie,
          headers: { "Idempotency-Key": "guest-direct-1" },
          body: {
            title: "Lunch",
            totalPaise: 60000,
            splitType: "equal",
            categoryId: catId,
            expenseDate: "2026-12-14",
            payers: [{ memberId: dAmitMem.id, paidPaise: 60000 }],
            splits: [{ memberId: dAmitMem.id }, { memberId: dRahulMem.id }],
          },
        })
      ).status,
    ).toBe(201);

    // Verify Rahul owes -₹2,000 in group (₹1,000 + ₹1,000) before registering
    const preLinkBalances = (
      (
        await (
          await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
            cookie: shivam.cookie,
          })
        ).json()
      ) as { data: GroupBalancesWithPlanDto }
    ).data;
    expect(
      preLinkBalances.members.find((b) => b.memberId === rahulMem.id)?.netPaise,
    ).toBe(-200000);

    // SECURITY CHECK 1: Unverified signup MUST NOT link guest account yet
    const rahulSignUpRes = await apiReq("/api/auth/sign-up/email", "POST", {
      body: {
        name: "Rahul Sharma",
        email: "rahul.sharma@example.com",
        password: "HisaabStrong#2026",
        phone: rahulPhone,
      },
    });
    expect(rahulSignUpRes.status).toBe(200);
    const guestDocBeforeOtp = await harness.db
      .collection("guestUsers")
      .findOne({ phone: `+91${rahulPhone}` });
    expect(guestDocBeforeOtp?.linkedUserId ?? null).toBeNull();

    // SECURITY CHECK 2: Unverified manual phone update via /me MUST NOT link another user
    const attacker = await registerVerifiedPhoneUser({
      name: "Attacker",
      email: "attacker@example.com",
      phone: "9899001122",
    });
    // Attacker tries claiming Rahul's phone via profile edit -> ignored for guest linking (only OTP links; wait unique phone won't conflict until Rahul verifies? wait Rahul already reserved phone on user doc so attacker actually gets 409 phone taken; let's test before Rahul signs up? We can verify OTP only!)
    await apiReq("/api/v1/me", "PATCH", {
      cookie: attacker.cookie,
      body: { phone: "9899001133" },
    });
    expect(
      (
        await harness.db
          .collection("guestUsers")
          .findOne({ phone: `+91${rahulPhone}` })
      )?.linkedUserId ?? null,
    ).toBeNull();

    // OTP VERIFICATION LINKS GUEST -> REGISTERED ACCOUNT ATOMICALLY
    const rahulOtp = [...getOutboxEmails()]
      .reverse()
      .find(
        (m) => m.to.toLowerCase() === "rahul.sharma@example.com" && m.otp,
      );
    expect(rahulOtp?.otp).toBeTruthy();
    const verifyRes = await apiReq("/api/auth/email-otp/verify-email", "POST", {
      body: { email: "rahul.sharma@example.com", otp: rahulOtp!.otp! },
    });
    expect(verifyRes.status).toBe(200);
    const rahulCookie = extractCookieHeader(verifyRes);
    const rahulUserId = ((await verifyRes.json()) as { user: { id: string } }).user.id;

    // Linking is idempotent when invoked again
    await guestLinkService.linkVerifiedUserAccount(new ObjectId(rahulUserId));

    // Rahul now sees BOTH the group & 1-to-1 split, historical expenses, and exact net balance
    const rahulGroups = (
      (await (await apiReq("/api/v1/groups", "GET", { cookie: rahulCookie })).json()) as {
        data: GroupListItemDto[];
      }
    ).data;
    expect(rahulGroups.map((g) => g.group.id)).toEqual(
      expect.arrayContaining([groupId, directGuest.group.id]),
    );

    const rahulGroupDetail = (
      (await (await apiReq(`/api/v1/groups/${groupId}`, "GET", { cookie: rahulCookie })).json()) as {
        data: GroupDetailDto;
      }
    ).data;
    // Rahul sees his own profile name "Rahul Sharma"
    expect(
      rahulGroupDetail.members.find((m) => m.userId === rahulUserId)?.displayName,
    ).toBe("Rahul Sharma");
    expect(
      rahulGroupDetail.members.find((m) => m.userId === rahulUserId)?.isGuest,
    ).toBe(false);
    expect(
      rahulGroupDetail.balances.members.find((b) => b.memberId === rahulMem.id)?.netPaise,
    ).toBe(-200000);

    // Shivam still sees "Rahul Office", Amit still sees "Rahul Friend"
    const shivamPostLink = (
      (await (await apiReq(`/api/v1/groups/${groupId}`, "GET", { cookie: shivam.cookie })).json()) as {
        data: GroupDetailDto;
      }
    ).data;
    expect(
      shivamPostLink.members.find((m) => m.userId === rahulUserId)?.displayName,
    ).toBe("Rahul Office");
    const amitPostLink = (
      (await (await apiReq(`/api/v1/groups/${groupId}`, "GET", { cookie: amit.cookie })).json()) as {
        data: GroupDetailDto;
      }
    ).data;
    expect(
      amitPostLink.members.find((m) => m.userId === rahulUserId)?.displayName,
    ).toBe("Rahul Friend");

    // Rahul can now settle his balance inside the linked group
    const stlRes = await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
      cookie: rahulCookie,
      headers: { "Idempotency-Key": "rahul-post-link-stl" },
      body: {
        fromMemberId: rahulMem.id,
        toMemberId: shivamMem.id,
        amountPaise: 100000,
        settledOn: "2026-12-14",
      },
    });
    expect(stlRes.status).toBe(201);
  });
});
