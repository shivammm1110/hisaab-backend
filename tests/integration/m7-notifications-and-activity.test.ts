import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { GroupDetailDto } from "@/validation/group";
import type { CreatedInviteDto } from "@/validation/invite";
import type {
  GroupActivityPageDto,
  NotificationDto,
  NotificationsPageDto,
} from "@/validation/notification";
import type { CategoryDto } from "@/validation/personal";
import { apiReq, registerAndSignInUser } from "../helpers/auth-test-helper";
import {
  startTestMongoHarness,
  TestMongoHarness,
} from "../helpers/mongo-test-env";

describe("Module M7: Notifications & Activity", () => {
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

  it("paginates notifications, enforces user isolation, tracks unreadCount & mark-read / mark-all-read", async () => {
    const owner = await registerAndSignInUser({
      name: "Aarav",
      email: "aarav.m7@example.com",
    });
    const alice = await registerAndSignInUser({
      name: "Alice",
      email: "alice.m7@example.com",
    });
    const outsider = await registerAndSignInUser({
      name: "Outsider",
      email: "outsider.m7@example.com",
    });

    const categories = ((
      await (
        await apiReq("/api/v1/categories", "GET", { cookie: owner.cookie })
      ).json()
    ) as { data: CategoryDto[] }).data;
    const foodCat = categories.find((c) => c.name === "Food & Dining")!;

    const detail = ((
      await (
        await apiReq("/api/v1/groups", "POST", {
            cookie: owner.cookie,
            body: { name: "Weekend Retreat", type: "trip" },
          })
      ).json()
    ) as { data: GroupDetailDto }).data;
    const groupId = detail.group.id;
    const ownerMemberId = detail.callerMember.id;

    // Invite Alice and have her accept -> generates member_joined for owner
    const inv = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/invites`, "POST", {
            cookie: owner.cookie,
            body: { expiryDays: 7 },
          })
      ).json()
    ) as { data: CreatedInviteDto }).data;

    const acceptBody = ((
      await (
        await apiReq(`/api/v1/invites/${inv.rawToken}/accept`, "POST", {
            cookie: alice.cookie,
          })
      ).json()
    ) as { data: { memberId: string } }).data;
    const aliceMemberId = acceptBody.memberId;

    // Create 2 expenses + 1 reminder + 1 settlement -> >= 3 unread notifications for Alice
    await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
        cookie: owner.cookie,
        headers: { "Idempotency-Key": "m7-exp-1" },
        body: {
          title: "Breakfast",
          totalPaise: 40000,
          splitType: "equal",
          categoryId: foodCat.id,
          expenseDate: "2026-12-10",
          payers: [{ memberId: ownerMemberId, paidPaise: 40000 }],
          splits: [{ memberId: ownerMemberId }, { memberId: aliceMemberId }],
        },
      });
    await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
        cookie: owner.cookie,
        headers: { "Idempotency-Key": "m7-exp-2" },
        body: {
          title: "Dinner",
          totalPaise: 60000,
          splitType: "equal",
          categoryId: foodCat.id,
          expenseDate: "2026-12-11",
          payers: [{ memberId: ownerMemberId, paidPaise: 60000 }],
          splits: [{ memberId: ownerMemberId }, { memberId: aliceMemberId }],
        },
      });

    const remRes = await apiReq(`/api/v1/groups/${groupId}/reminders`, "POST", {
        cookie: owner.cookie,
        body: { debtorMemberId: aliceMemberId, amountPaise: 50000 },
      });
    expect(remRes.status).toBe(201);

    // 1. Alice paginates notifications (limit=2)
    const page1Res = await apiReq("/api/v1/notifications?limit=2", "GET", { cookie: alice.cookie });
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      data: NotificationsPageDto;
      meta: { nextCursor: string | null };
    };
    expect(page1.data.unreadCount).toBe(3);
    expect(page1.data.items).toHaveLength(2);
    expect(page1.data.items[0]!.type).toBe("payment_reminder");
    expect(page1.meta.nextCursor).toBeTruthy();

    const page2Res = await apiReq(
        `/api/v1/notifications?limit=2&cursor=${page1.meta.nextCursor}`,
        "GET",
        { cookie: alice.cookie },);
    const page2 = (await page2Res.json()) as {
      data: NotificationsPageDto;
      meta: { nextCursor: string | null };
    };
    expect(page2.data.items).toHaveLength(1);
    expect(page2.meta.nextCursor).toBeNull();

    const aliceNotifId = page1.data.items[0]!.id;

    // 2. Outsider gets 404 when trying to mark Alice's notification read
    expect(
      (
        await apiReq(`/api/v1/notifications/${aliceNotifId}/read`, "POST", {
            cookie: outsider.cookie,
          })
      ).status,
    ).toBe(404);

    // 3. Alice marks 1 notification read -> unreadCount drops to 2
    const readRes = await apiReq(`/api/v1/notifications/${aliceNotifId}/read`, "POST", {
        cookie: alice.cookie,
      });
    expect(readRes.status).toBe(200);
    const readBody = ((await readRes.json()) as {
      data: { notification: NotificationDto; unreadCount: number };
    }).data;
    expect(readBody.notification.isUnread).toBe(false);
    expect(readBody.unreadCount).toBe(2);

    // 4. Filter unreadOnly=true returns remaining 2
    const unreadRes = await apiReq("/api/v1/notifications?unreadOnly=true", "GET", {
        cookie: alice.cookie,
      });
    expect(
      ((await unreadRes.json()) as { data: NotificationsPageDto }).data.items,
    ).toHaveLength(2);

    // 5. Mark all read (empty POST body)
    const readAllRes = await apiReq("/api/v1/notifications/read-all", "POST", {
        cookie: alice.cookie,
      });
    expect(readAllRes.status).toBe(200);
    const readAllBody = ((await readAllRes.json()) as {
      data: { markedCount: number; unreadCount: number };
    }).data;
    expect(readAllBody.markedCount).toBe(2);
    expect(readAllBody.unreadCount).toBe(0);
  });

  it("enforces reminder guards/rate limits and supports filtered & cursor-paginated group activity timeline", async () => {
    const owner = await registerAndSignInUser({
      name: "Priya",
      email: "priya.m7@example.com",
    });
    const bob = await registerAndSignInUser({
      name: "Bob",
      email: "bob.m7@example.com",
    });
    const outsider = await registerAndSignInUser({
      name: "Snooper",
      email: "snooper.m7@example.com",
    });

    const categories = ((
      await (
        await apiReq("/api/v1/categories", "GET", { cookie: owner.cookie })
      ).json()
    ) as { data: CategoryDto[] }).data;
    const foodCat = categories.find((c) => c.name === "Food & Dining")!;

    const detail = ((
      await (
        await apiReq("/api/v1/groups", "POST", {
            cookie: owner.cookie,
            body: {
              name: "Co-living",
              type: "home",
              placeholderMemberNames: ["Guest"],
            },
          })
      ).json()
    ) as { data: GroupDetailDto }).data;
    const groupId = detail.group.id;
    const ownerMemberId = detail.callerMember.id;
    const guestPlaceholderId = detail.members.find((m) => m.isPlaceholder)!.id;

    // 1. Non-member gets 404 on activity & reminders
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/activity`, "GET", {
            cookie: outsider.cookie,
          })
      ).status,
    ).toBe(404);
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/reminders`, "POST", {
            cookie: outsider.cookie,
            body: { debtorMemberId: ownerMemberId, amountPaise: 1000 },
          })
      ).status,
    ).toBe(404);

    // 2. Placeholder & self reminder rejected cleanly with 400
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/reminders`, "POST", {
            cookie: owner.cookie,
            body: { debtorMemberId: guestPlaceholderId, amountPaise: 1000 },
          })
      ).status,
    ).toBe(400);
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/reminders`, "POST", {
            cookie: owner.cookie,
            body: { debtorMemberId: ownerMemberId, amountPaise: 1000 },
          })
      ).status,
    ).toBe(400);

    // Join Bob + create expense + record settlement -> generate diverse activity entries
    const inv = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/invites`, "POST", {
            cookie: owner.cookie,
            body: { expiryDays: 7 },
          })
      ).json()
    ) as { data: CreatedInviteDto }).data;

    const bobJoin = ((
      await (
        await apiReq(`/api/v1/invites/${inv.rawToken}/accept`, "POST", {
            cookie: bob.cookie,
          })
      ).json()
    ) as { data: { memberId: string } }).data;
    const bobMemberId = bobJoin.memberId;

    // Rate limit test: 5 reminders succeed, 6th triggers 429 RATE_LIMITED
    for (let i = 0; i < 5; i++) {
      expect(
        (
          await apiReq(`/api/v1/groups/${groupId}/reminders`, "POST", {
              cookie: owner.cookie,
              body: { debtorMemberId: bobMemberId, amountPaise: 5000 },
            })
        ).status,
      ).toBe(201);
    }
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/reminders`, "POST", {
            cookie: owner.cookie,
            body: { debtorMemberId: bobMemberId, amountPaise: 5000 },
          })
      ).status,
    ).toBe(429);

    await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
        cookie: owner.cookie,
        headers: { "Idempotency-Key": "m7-act-exp" },
        body: {
          title: "WiFi Bill",
          totalPaise: 100000,
          splitType: "equal",
          categoryId: foodCat.id,
          expenseDate: "2026-12-10",
          payers: [{ memberId: ownerMemberId, paidPaise: 100000 }],
          splits: [{ memberId: ownerMemberId }, { memberId: bobMemberId }],
        },
      });
    await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
        cookie: bob.cookie,
        headers: { "Idempotency-Key": "m7-act-stl" },
        body: {
          fromMemberId: bobMemberId,
          toMemberId: ownerMemberId,
          amountPaise: 50000,
          settledOn: "2026-12-11",
        },
      });

    // 3. Group activity pagination (5 items: group_created, invite_created, member_joined, expense_added, settlement_requested)
    const act1Res = await apiReq(`/api/v1/groups/${groupId}/activity?limit=2`, "GET", {
        cookie: bob.cookie,
      });
    expect(act1Res.status).toBe(200);
    const act1 = (await act1Res.json()) as {
      data: GroupActivityPageDto;
      meta: { nextCursor: string | null };
    };
    expect(act1.data.items).toHaveLength(2);
    expect(act1.data.items[0]!.action).toBe("settlement_requested");
    expect(act1.meta.nextCursor).toBeTruthy();

    const act2Res = await apiReq(
        `/api/v1/groups/${groupId}/activity?limit=10&cursor=${act1.meta.nextCursor}`,
        "GET",
        { cookie: bob.cookie },);
    const act2 = (await act2Res.json()) as {
      data: GroupActivityPageDto;
      meta: { nextCursor: string | null };
    };
    expect(act2.data.items).toHaveLength(3);
    expect(act2.meta.nextCursor).toBeNull();

    // 4. Category filter
    const expOnly = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/activity?category=expense`, "GET", {
            cookie: owner.cookie,
          })
      ).json()
    ) as { data: GroupActivityPageDto }).data;
    expect(expOnly.items).toHaveLength(1);
    expect(expOnly.items[0]!.action).toBe("expense_added");
  });
});
