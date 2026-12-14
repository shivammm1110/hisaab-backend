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

  it("enforces receiver-initiated settlement confirmation, rejection, duplicate guards, and accurate Home tab Income/Expense/Activity calculations", async () => {
    const personB = await registerAndSignInUser({
      name: "Person B Receiver",
      email: "personb.m9@example.com",
    });
    const personA = await registerAndSignInUser({
      name: "Person A Payer",
      email: "persona.m9@example.com",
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

    // Person B creates group and Person A joins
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
    const acceptData = ((
      await (
        await apiReq(`/api/v1/invites/${inv.rawToken}/accept`, "POST", {
          cookie: personA.cookie,
        })
      ).json()
    ) as { data: { memberId: string } }).data;
    const memberAId = acceptData.memberId;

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

    // Person B pays ₹2,000 shared group expense split equally -> Person A owes ₹1,000 to Person B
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

    // Scenario 1: Person B (receiver) requests ₹1,000 settlement from Person A
    const req1Res = await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
      cookie: personB.cookie,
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

    // Duplicate pending request is blocked (409)
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
          cookie: personB.cookie,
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

    // Person A receives confirmation notification with requester, payer, amount, group & related expense
    const notifPage = ((
      await (
        await apiReq("/api/v1/notifications", "GET", { cookie: personA.cookie })
      ).json()
    ) as { data: NotificationsPageDto }).data;
    const confirmNotif = notifPage.items.find(
      (n) => n.type === "settlement_request" && n.entityId === stlReq1.id,
    );
    expect(confirmNotif).toBeDefined();
    expect(confirmNotif!.body).toContain("Person B Receiver");
    expect(confirmNotif!.body).toContain("Person A Payer");
    expect(confirmNotif!.body).toContain("Goa Split");
    expect(confirmNotif!.body).toContain("Villa Booking");
    expect(confirmNotif!.metadata?.amountPaise).toBe(100000);
    expect(confirmNotif!.metadata?.status).toBe("pending");

    // Scenario 4: While pending, balances & Home totals are completely unaffected by the pending request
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
    expect(dashBPending.monthSummary.incomePaise).toBe(500000); // Only personal ₹5,000, NO pending ₹1,000
    expect(dashBPending.monthSummary.expensePaise).toBe(200000); // Actual ₹2,000 Villa paid once

    const dashAPending = ((
      await (
        await apiReq("/api/v1/reports/dashboard?month=2026-12", "GET", {
          cookie: personA.cookie,
        })
      ).json()
    ) as { data: DashboardReportDto }).data;
    expect(dashAPending.monthSummary.incomePaise).toBe(0);
    expect(dashAPending.monthSummary.expensePaise).toBe(50000); // Only personal ₹500

    // Authorization guard: Person B (requester/receiver) and outsider cannot confirm or reject
    expect(
      (
        await apiReq(
          `/api/v1/groups/${groupId}/settlements/${stlReq1.id}/confirm`,
          "POST",
          { cookie: personB.cookie },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiReq(
          `/api/v1/groups/${groupId}/settlements/${stlReq1.id}/reject`,
          "POST",
          { cookie: personB.cookie },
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

    // Scenario 3: Person A rejects the first request -> balance unchanged, income/expenses unchanged
    const rejRes = await apiReq(
      `/api/v1/groups/${groupId}/settlements/${stlReq1.id}/reject`,
      "POST",
      { cookie: personA.cookie, body: { note: "Will pay tomorrow" } },
    );
    expect(rejRes.status).toBe(200);
    expect(((await rejRes.json()) as { data: GroupSettlementDto }).data.status).toBe(
      "rejected",
    );

    const balAfterReject = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
          cookie: personB.cookie,
        })
      ).json()
    ) as { data: GroupBalancesWithPlanDto }).data;
    expect(balAfterReject.outstandingPaise).toBe(100000);

    // Person B can send a fresh settlement request after previous rejection
    const req2Res = await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
      cookie: personB.cookie,
      headers: { "Idempotency-Key": "m9-stl-2" },
      body: {
        fromMemberId: memberAId,
        toMemberId: memberBId,
        amountPaise: 100000,
        settledOn: "2026-12-12",
        note: "Confirmed UPI",
      },
    });
    expect(req2Res.status).toBe(201);
    const stlReq2 = ((await req2Res.json()) as { data: GroupSettlementDto }).data;

    // Scenario 2 & 5: Person A confirms settlement -> balances zero out, B income +₹1,000, A expense unchanged
    const confRes = await apiReq(
      `/api/v1/groups/${groupId}/settlements/${stlReq2.id}/confirm`,
      "POST",
      { cookie: personA.cookie },
    );
    expect(confRes.status).toBe(200);
    expect(((await confRes.json()) as { data: GroupSettlementDto }).data.status).toBe(
      "completed",
    );

    // Scenario 6: Re-confirming the same settlement fails with 409 and does NOT duplicate
    expect(
      (
        await apiReq(
          `/api/v1/groups/${groupId}/settlements/${stlReq2.id}/confirm`,
          "POST",
          { cookie: personA.cookie },
        )
      ).status,
    ).toBe(409);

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

    // Scenario 7: Verify Home tab totals match actual transaction records for both users
    const dashBAfter = ((
      await (
        await apiReq("/api/v1/reports/dashboard?month=2026-12", "GET", {
          cookie: personB.cookie,
        })
      ).json()
    ) as { data: DashboardReportDto }).data;
    // Person B income: ₹5,000 personal salary + ₹1,000 confirmed settlement received = ₹6,000
    expect(dashBAfter.monthSummary.incomePaise).toBe(600000);
    // Person B expense: ₹2,000 Villa paid once (NOT counted twice!)
    expect(dashBAfter.monthSummary.expensePaise).toBe(200000);
    expect(dashBAfter.monthSummary.netPaise).toBe(400000);
    expect(dashBAfter.youAreOwedGroupsPaise).toBe(0);
    expect(dashBAfter.youOweGroupsPaise).toBe(0);

    const dashAAfter = ((
      await (
        await apiReq("/api/v1/reports/dashboard?month=2026-12", "GET", {
          cookie: personA.cookie,
        })
      ).json()
    ) as { data: DashboardReportDto }).data;
    // Person A income stays ₹0; expense stays ₹500 personal (₹1,000 settlement NOT added to expenses!)
    expect(dashAAfter.monthSummary.incomePaise).toBe(0);
    expect(dashAAfter.monthSummary.expensePaise).toBe(50000);
    expect(dashAAfter.youAreOwedGroupsPaise).toBe(0);
    expect(dashAAfter.youOweGroupsPaise).toBe(0);

    // Group Activities on Home tab include expense + requested + rejected + confirmed with accurate status & amount
    const actActions = dashBAfter.recentGroupActivities.map((a) => a.action);
    expect(actActions).toContain("expense_added");
    expect(actActions).toContain("settlement_requested");
    expect(actActions).toContain("settlement_rejected");
    expect(actActions).toContain("settlement_confirmed");
    const confirmedAct = dashBAfter.recentGroupActivities.find(
      (a) => a.action === "settlement_confirmed",
    );
    expect(confirmedAct?.metadata?.amountPaise).toBe(100000);
    expect(confirmedAct?.metadata?.status).toBe("completed");
  });
});
