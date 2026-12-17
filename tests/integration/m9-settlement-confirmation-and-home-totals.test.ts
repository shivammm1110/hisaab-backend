import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type {
  GroupBalancesWithPlanDto,
  GroupSettlementDto,
} from "@/validation/expense-settlement";
import type { GroupDetailDto } from "@/validation/group";
import type { CreatedInviteDto } from "@/validation/invite";
import type { NotificationsPageDto } from "@/validation/notification";
import type { CategoryDto } from "@/validation/personal";
import type { DashboardReportDto } from "@/validation/report";
import { apiReq, registerAndSignInUser } from "../helpers/auth-test-helper";
import {
  startTestMongoHarness,
  TestMongoHarness,
} from "../helpers/mongo-test-env";

describe("Module M9: Settlement Confirmation & Home Tab Totals", () => {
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

  it("enforces sender-initiated settlement requests, recipient-only confirmation/rejection, partial/over-limit checks, and accurate Home tab calculations", async () => {
    const personB = await registerAndSignInUser({
      name: "Person B Receiver",
      email: "personb.m9@example.com",
    });
    const personA = await registerAndSignInUser({
      name: "Person A Sender",
      email: "persona.m9@example.com",
    });
    const memberC = await registerAndSignInUser({
      name: "Member C Third",
      email: "memberc.m9@example.com",
    });
    const outsider = await registerAndSignInUser({
      name: "Outsider",
      email: "outsider.m9@example.com",
    });

    const categories = ((
      await (
        await apiReq("/api/v1/categories", "GET", { cookie: personB.cookie })
      ).json()
    ) as { data: CategoryDto[] }).data;
    const foodCat = categories.find((c) => c.name === "Food & Dining")!;

    // Person B creates group and invites Person A and Member C
    const grpDetail = ((
      await (
        await apiReq("/api/v1/groups", "POST", {
          cookie: personB.cookie,
          body: { name: "Goa Split", type: "trip" },
        })
      ).json()
    ) as { data: GroupDetailDto }).data;
    const groupId = grpDetail.group.id;
    const memberBId = grpDetail.callerMember.id;

    const inv = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/invites`, "POST", {
          cookie: personB.cookie,
          body: {},
        })
      ).json()
    ) as { data: CreatedInviteDto }).data;
    const memberAId = ((
      await (
        await apiReq(`/api/v1/invites/${inv.rawToken}/accept`, "POST", {
          cookie: personA.cookie,
        })
      ).json()
    ) as { data: { memberId: string } }).data.memberId;
    const memberCId = ((
      await (
        await apiReq(`/api/v1/invites/${inv.rawToken}/accept`, "POST", {
          cookie: memberC.cookie,
        })
      ).json()
    ) as { data: { memberId: string } }).data.memberId;

    // Personal baseline for Person A and Person B in 2026-12:
    // Person B adds ₹5,000 personal salary income; Person A adds ₹500 personal lunch expense.
    await apiReq("/api/v1/personal/transactions", "POST", {
      cookie: personB.cookie,
      headers: { "Idempotency-Key": "m9-b-inc" },
      body: {
        kind: "income",
        amountPaise: 500000,
        categoryId: categories.find((c) => c.kind === "income")!.id,
        txnDate: "2026-12-01",
        note: "Salary",
      },
    });
    await apiReq("/api/v1/personal/transactions", "POST", {
      cookie: personA.cookie,
      headers: { "Idempotency-Key": "m9-a-exp" },
      body: {
        kind: "expense",
        amountPaise: 50000,
        categoryId: foodCat.id,
        txnDate: "2026-12-02",
        note: "Personal lunch",
      },
    });

    // Person B pays ₹2,000 shared equally between Person A and Person B -> Person A owes ₹1,000 to Person B
    await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
      cookie: personB.cookie,
      headers: { "Idempotency-Key": "m9-grp-exp" },
      body: {
        title: "Villa Booking",
        totalPaise: 200000,
        splitType: "equal",
        categoryId: foodCat.id,
        expenseDate: "2026-12-10",
        payers: [{ memberId: memberBId, paidPaise: 200000 }],
        splits: [{ memberId: memberBId }, { memberId: memberAId }],
      },
    });

    // Validation guard: Over-settlement (> ₹1,000 outstanding) is rejected (422)
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
          cookie: personA.cookie,
          headers: { "Idempotency-Key": "m9-over-1" },
          body: {
            fromMemberId: memberAId,
            toMemberId: memberBId,
            amountPaise: 150000,
            settledOn: "2026-12-11",
          },
        })
      ).status,
    ).toBe(422);

    // Person B (receiver) or Member C cannot send a settlement request on Person A's behalf (403)
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
          cookie: personB.cookie,
          headers: { "Idempotency-Key": "m9-spoof-b" },
          body: {
            fromMemberId: memberAId,
            toMemberId: memberBId,
            amountPaise: 100000,
            settledOn: "2026-12-11",
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
          cookie: memberC.cookie,
          headers: { "Idempotency-Key": "m9-spoof-c" },
          body: {
            fromMemberId: memberAId,
            toMemberId: memberBId,
            amountPaise: 100000,
            settledOn: "2026-12-11",
          },
        })
      ).status,
    ).toBe(403);

    // Scenario 1: Person A (sender) sends a ₹1,000 settlement request to Person B (recipient)
    const req1Res = await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
      cookie: personA.cookie,
      headers: { "Idempotency-Key": "m9-stl-1" },
      body: {
        fromMemberId: memberAId,
        toMemberId: memberBId,
        amountPaise: 100000,
        settledOn: "2026-12-11",
        note: "Villa share",
      },
    });
    expect(req1Res.status).toBe(201);
    const stlReq1 = ((await req1Res.json()) as { data: GroupSettlementDto }).data;
    expect(stlReq1.status).toBe("pending");
    expect(stlReq1.fromUserId).toBe(personA.userId);
    expect(stlReq1.toUserId).toBe(personB.userId);
    expect(stlReq1.updatedAt).toBeTruthy();

    // Duplicate pending request is blocked (409)
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
          cookie: personA.cookie,
          headers: { "Idempotency-Key": "m9-stl-dup" },
          body: {
            fromMemberId: memberAId,
            toMemberId: memberBId,
            amountPaise: 100000,
            settledOn: "2026-12-11",
          },
        })
      ).status,
    ).toBe(409);

    // Scenario 1 & 9: ONLY Person B receives the settlement_request notification (NOT Person A or Member C)
    const bNotifPage = ((
      await (
        await apiReq("/api/v1/notifications", "GET", { cookie: personB.cookie })
      ).json()
    ) as { data: NotificationsPageDto }).data;
    const confirmNotif = bNotifPage.items.find(
      (n) => n.type === "settlement_request" && n.entityId === stlReq1.id,
    );
    expect(confirmNotif).toBeDefined();
    expect(confirmNotif!.body).toContain("Person A Sender");
    expect(confirmNotif!.body).toContain("₹1,000.00");
    expect(confirmNotif!.body).toContain("Goa Split");
    expect(confirmNotif!.metadata?.fromUserId).toBe(personA.userId);
    expect(confirmNotif!.metadata?.toUserId).toBe(personB.userId);
    expect(confirmNotif!.metadata?.status).toBe("pending");

    const aNotifDuringPending = ((
      await (
        await apiReq("/api/v1/notifications", "GET", { cookie: personA.cookie })
      ).json()
    ) as { data: NotificationsPageDto }).data;
    expect(
      aNotifDuringPending.items.some(
        (n) => n.type === "settlement_request" && n.entityId === stlReq1.id,
      ),
    ).toBe(false);

    // Pending balances & Home totals are completely unaffected
    const balPending = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
          cookie: personB.cookie,
        })
      ).json()
    ) as { data: GroupBalancesWithPlanDto }).data;
    expect(balPending.outstandingPaise).toBe(100000);

    const dashBPending = ((
      await (
        await apiReq("/api/v1/reports/dashboard?month=2026-12", "GET", {
          cookie: personB.cookie,
        })
      ).json()
    ) as { data: DashboardReportDto }).data;
    expect(dashBPending.monthSummary.incomePaise).toBe(500000);
    expect(dashBPending.monthSummary.expensePaise).toBe(200000);

    // Scenario 5 & 6: Sender (Person A), 3rd member (Member C), and outsider cannot confirm or reject
    expect(
      (
        await apiReq(
          `/api/v1/groups/${groupId}/settlements/${stlReq1.id}/confirm`,
          "POST",
          { cookie: personA.cookie },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiReq(
          `/api/v1/groups/${groupId}/settlements/${stlReq1.id}/reject`,
          "POST",
          { cookie: personA.cookie },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiReq(
          `/api/v1/groups/${groupId}/settlements/${stlReq1.id}/confirm`,
          "POST",
          { cookie: memberC.cookie },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiReq(
          `/api/v1/groups/${groupId}/settlements/${stlReq1.id}/confirm`,
          "POST",
          { cookie: outsider.cookie },
        )
      ).status,
    ).toBe(404);

    // Scenario 3: Person B (recipient) rejects request with a reason -> balances stay ₹1,000, Person A receives rejection notification with reason
    const rejRes = await apiReq(
      `/api/v1/groups/${groupId}/settlements/${stlReq1.id}/reject`,
      "POST",
      {
        cookie: personB.cookie,
        body: { reason: "Payment not received yet" },
      },
    );
    expect(rejRes.status).toBe(200);
    const rejData = ((await rejRes.json()) as { data: GroupSettlementDto }).data;
    expect(rejData.status).toBe("rejected");
    expect(rejData.rejectionReason).toBe("Payment not received yet");

    // Scenario 8: Approving a rejected request is blocked (422)
    expect(
      (
        await apiReq(
          `/api/v1/groups/${groupId}/settlements/${stlReq1.id}/confirm`,
          "POST",
          { cookie: personB.cookie },
        )
      ).status,
    ).toBe(422);

    const balAfterReject = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
          cookie: personB.cookie,
        })
      ).json()
    ) as { data: GroupBalancesWithPlanDto }).data;
    expect(balAfterReject.outstandingPaise).toBe(100000);

    const aNotifsAfterReject = ((
      await (
        await apiReq("/api/v1/notifications", "GET", { cookie: personA.cookie })
      ).json()
    ) as { data: NotificationsPageDto }).data;
    const rejectNotif = aNotifsAfterReject.items.find(
      (n) => n.type === "settlement_rejected" && n.entityId === stlReq1.id,
    );
    expect(rejectNotif).toBeDefined();
    expect(rejectNotif!.body).toContain("Reason: Payment not received yet");
    expect(rejectNotif!.metadata?.rejectionReason).toBe(
      "Payment not received yet",
    );

    // Scenario 10: Partial settlement (₹400 -> confirm -> remaining ₹600 -> over-limit rejected -> remaining ₹600 confirmed)
    const partial1Res = await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
      cookie: personA.cookie,
      headers: { "Idempotency-Key": "m9-stl-partial-1" },
      body: {
        fromMemberId: memberAId,
        toMemberId: memberBId,
        amountPaise: 40000,
        settledOn: "2026-12-12",
        note: "Part 1",
      },
    });
    expect(partial1Res.status).toBe(201);
    const partial1 = ((await partial1Res.json()) as { data: GroupSettlementDto }).data;

    expect(
      (
        await apiReq(
          `/api/v1/groups/${groupId}/settlements/${partial1.id}/confirm`,
          "POST",
          { cookie: personB.cookie },
        )
      ).status,
    ).toBe(200);

    const balAfterPartial = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
          cookie: personB.cookie,
        })
      ).json()
    ) as { data: GroupBalancesWithPlanDto }).data;
    expect(balAfterPartial.outstandingPaise).toBe(60000);

    // Trying to send ₹700 when only ₹600 remains fails with 422
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
          cookie: personA.cookie,
          headers: { "Idempotency-Key": "m9-over-2" },
          body: {
            fromMemberId: memberAId,
            toMemberId: memberBId,
            amountPaise: 70000,
            settledOn: "2026-12-12",
          },
        })
      ).status,
    ).toBe(422);

    // Person A sends remaining ₹600 -> Person B confirms -> zeroed out!
    const req2Res = await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
      cookie: personA.cookie,
      headers: { "Idempotency-Key": "m9-stl-2" },
      body: {
        fromMemberId: memberAId,
        toMemberId: memberBId,
        amountPaise: 60000,
        settledOn: "2026-12-12",
        note: "Final UPI",
      },
    });
    expect(req2Res.status).toBe(201);
    const stlReq2 = ((await req2Res.json()) as { data: GroupSettlementDto }).data;

    const confRes = await apiReq(
      `/api/v1/groups/${groupId}/settlements/${stlReq2.id}/confirm`,
      "POST",
      { cookie: personB.cookie },
    );
    expect(confRes.status).toBe(200);
    expect(((await confRes.json()) as { data: GroupSettlementDto }).data.status).toBe(
      "completed",
    );

    // Scenario 7: Re-confirming or rejecting an already confirmed request fails with 409
    expect(
      (
        await apiReq(
          `/api/v1/groups/${groupId}/settlements/${stlReq2.id}/confirm`,
          "POST",
          { cookie: personB.cookie },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await apiReq(
          `/api/v1/groups/${groupId}/settlements/${stlReq2.id}/reject`,
          "POST",
          { cookie: personB.cookie },
        )
      ).status,
    ).toBe(409);

    const aNotifsAfterConfirm = ((
      await (
        await apiReq("/api/v1/notifications", "GET", { cookie: personA.cookie })
      ).json()
    ) as { data: NotificationsPageDto }).data;
    expect(
      aNotifsAfterConfirm.items.some(
        (n) => n.type === "settlement_confirmed" && n.entityId === stlReq2.id,
      ),
    ).toBe(true);

    const balConfirmed = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
          cookie: personB.cookie,
        })
      ).json()
    ) as { data: GroupBalancesWithPlanDto }).data;
    expect(balConfirmed.outstandingPaise).toBe(0);
    for (const m of balConfirmed.members) {
      expect(m.netPaise).toBe(0);
    }

    // Multiple simultaneous pending requests across different creditors (C adds ₹1,000 split A & C -> A owes C ₹500)
    await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
      cookie: memberC.cookie,
      headers: { "Idempotency-Key": "m9-c-exp" },
      body: {
        title: "Boat Ride",
        totalPaise: 100000,
        splitType: "equal",
        categoryId: foodCat.id,
        expenseDate: "2026-12-13",
        payers: [{ memberId: memberCId, paidPaise: 100000 }],
        splits: [{ memberId: memberCId }, { memberId: memberAId }],
      },
    });
    // Person B adds ₹800 split A & B -> A also owes B ₹400 (A total debt = ₹900: ₹500 C, ₹400 B)
    await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
      cookie: personB.cookie,
      headers: { "Idempotency-Key": "m9-b-exp-2" },
      body: {
        title: "Scooters",
        totalPaise: 80000,
        splitType: "equal",
        categoryId: foodCat.id,
        expenseDate: "2026-12-13",
        payers: [{ memberId: memberBId, paidPaise: 80000 }],
        splits: [{ memberId: memberBId }, { memberId: memberAId }],
      },
    });
    const pendingToB = await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
      cookie: personA.cookie,
      headers: { "Idempotency-Key": "m9-multi-b" },
      body: {
        fromMemberId: memberAId,
        toMemberId: memberBId,
        amountPaise: 40000,
        settledOn: "2026-12-13",
      },
    });
    expect(pendingToB.status).toBe(201);
    const pendingToC = await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
      cookie: personA.cookie,
      headers: { "Idempotency-Key": "m9-multi-c" },
      body: {
        fromMemberId: memberAId,
        toMemberId: memberCId,
        amountPaise: 50000,
        settledOn: "2026-12-13",
      },
    });
    expect(pendingToC.status).toBe(201);

    // Both pending -> balances STILL show full ₹900 outstanding; Home totals reflect ONLY confirmed ₹1,000 + ₹2,800 group expenses
    const dashBAfter = ((
      await (
        await apiReq("/api/v1/reports/dashboard?month=2026-12", "GET", {
          cookie: personB.cookie,
        })
      ).json()
    ) as { data: DashboardReportDto }).data;
    // Person B income: ₹5,000 personal salary + ₹400 + ₹600 confirmed settlements = ₹6,000 (₹400 pending NOT included!)
    expect(dashBAfter.monthSummary.incomePaise).toBe(600000);
    // Person B expense: ₹2,000 Villa + ₹800 Scooters = ₹2,800
    expect(dashBAfter.monthSummary.expensePaise).toBe(280000);

    const dashAAfter = ((
      await (
        await apiReq("/api/v1/reports/dashboard?month=2026-12", "GET", {
          cookie: personA.cookie,
        })
      ).json()
    ) as { data: DashboardReportDto }).data;
    // Person A income stays ₹0; expense stays ₹500 personal (settlements NOT added to expenses!)
    expect(dashAAfter.monthSummary.incomePaise).toBe(0);
    expect(dashAAfter.monthSummary.expensePaise).toBe(50000);
    expect(dashAAfter.youOweGroupsPaise).toBe(90000);

    // Group Activities include confirmed & rejected settlement actions
    const actActions = dashBAfter.recentGroupActivities.map((a) => a.action);
    expect(actActions).toContain("expense_added");
    expect(actActions).toContain("settlement_requested");
    expect(actActions).toContain("settlement_rejected");
    expect(actActions).toContain("settlement_confirmed");
  });
});
