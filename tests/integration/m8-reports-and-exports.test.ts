import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type {
  GroupExpenseDto,
  GroupSettlementDto,
} from "@/validation/expense-settlement";
import type { GroupDetailDto } from "@/validation/group";
import type { CreatedInviteDto } from "@/validation/invite";
import type { CategoryDto, PersonalTransactionDto } from "@/validation/personal";
import type {
  DashboardReportDto,
  GroupReportDto,
  PersonalReportDto,
} from "@/validation/report";
import { apiReq, registerAndSignInUser } from "../helpers/auth-test-helper";
import {
  startTestMongoHarness,
  TestMongoHarness,
} from "../helpers/mongo-test-env";

describe("Module M8: Reports & Exports", () => {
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

  it("serves dashboard & personal reports, multi-month trends, safe personal CSV download & account JSON export", async () => {
    const userA = await registerAndSignInUser({
      name: "Aarav",
      email: "aarav.m8@example.com",
    });
    const userB = await registerAndSignInUser({
      name: "OtherUser",
      email: "other.m8@example.com",
    });

    // Empty dashboard state check
    const emptyDashRes = await apiReq("/api/v1/reports/dashboard?month=2026-12", "GET", {
        cookie: userA.cookie,
      });
    expect(emptyDashRes.status).toBe(200);
    const emptyDash = ((await emptyDashRes.json()) as {
      data: DashboardReportDto;
    }).data;
    expect(emptyDash.isCompletelyEmpty).toBe(true);
    expect(emptyDash.sixMonthTrend).toHaveLength(6);

    const categories = ((
      await (
        await apiReq("/api/v1/categories", "GET", { cookie: userA.cookie })
      ).json()
    ) as { data: CategoryDto[] }).data;
    const foodCat = categories.find((c) => c.name === "Food & Dining")!;
    const travelCat = categories.find((c) => c.name === "Travel & Stay")!;
    const salaryCat = categories.find((c) => c.name === "Salary")!;

    // Create custom category for User A
    const customCatRes = await apiReq("/api/v1/categories", "POST", {
        cookie: userA.cookie,
        body: { kind: "expense", name: "Books", icon: "book", color: "#6741C8" },
      });
    expect(customCatRes.status).toBe(201);

    // Populate User A transactions across Nov & Dec 2026 + 1 deleted + 1 formula-injection note
    await apiReq("/api/v1/personal/transactions", "POST", {
        cookie: userA.cookie,
        headers: { "Idempotency-Key": "m8-inc-dec" },
        body: {
          kind: "income",
          amountPaise: 1000000,
          categoryId: salaryCat.id,
          txnDate: "2026-12-01",
          note: "Salary",
        },
      });
    await apiReq("/api/v1/personal/transactions", "POST", {
        cookie: userA.cookie,
        headers: { "Idempotency-Key": "m8-exp-nov" },
        body: {
          kind: "expense",
          amountPaise: 50000,
          categoryId: travelCat.id,
          txnDate: "2026-11-15",
          note: "Metro Pass",
        },
      });
    await apiReq("/api/v1/personal/transactions", "POST", {
        cookie: userA.cookie,
        headers: { "Idempotency-Key": "m8-exp-dec-1" },
        body: {
          kind: "expense",
          amountPaise: 80000,
          categoryId: foodCat.id,
          txnDate: "2026-12-04",
          note: "=SUM(A1:A5)",
        },
      });
    await apiReq("/api/v1/personal/transactions", "POST", {
        cookie: userA.cookie,
        headers: { "Idempotency-Key": "m8-exp-dec-2" },
        body: {
          kind: "expense",
          amountPaise: 20000,
          categoryId: travelCat.id,
          txnDate: "2026-12-08",
          note: "Auto, evening",
        },
      });
    const delTx = ((
      await (
        await apiReq("/api/v1/personal/transactions", "POST", {
            cookie: userA.cookie,
            headers: { "Idempotency-Key": "m8-exp-del" },
            body: {
              kind: "expense",
              amountPaise: 999999,
              categoryId: foodCat.id,
              txnDate: "2026-12-09",
              note: "ShouldBeDeleted",
            },
          })
      ).json()
    ) as { data: PersonalTransactionDto }).data;

    await apiReq(`/api/v1/personal/transactions/${delTx.id}`, "DELETE", {
        cookie: userA.cookie,
      });

    // User B private transaction must never appear in User A's report/export
    await apiReq("/api/v1/personal/transactions", "POST", {
        cookie: userB.cookie,
        headers: { "Idempotency-Key": "m8-userb" },
        body: {
          kind: "expense",
          amountPaise: 77700,
          categoryId: foodCat.id,
          txnDate: "2026-12-10",
          note: "SECRET_USER_B_NOTE",
        },
      });

    // Create a group for User A with ₹500 owed to User A
    const grpDetail = ((
      await (
        await apiReq("/api/v1/groups", "POST", {
            cookie: userA.cookie,
            body: {
              name: "Dinner Club",
              type: "friends",
              placeholderMemberNames: ["Vikram"],
            },
          })
      ).json()
    ) as { data: GroupDetailDto }).data;
    const ownerMemberId = grpDetail.members[0]!.id;
    const vikramId = grpDetail.members[1]!.id;

    await apiReq(`/api/v1/groups/${grpDetail.group.id}/expenses`, "POST", {
        cookie: userA.cookie,
        headers: { "Idempotency-Key": "m8-grp-1" },
        body: {
          title: "Pizza",
          totalPaise: 100000,
          splitType: "equal",
          categoryId: foodCat.id,
          expenseDate: "2026-12-10",
          payers: [{ memberId: ownerMemberId, paidPaise: 100000 }],
          splits: [{ memberId: ownerMemberId }, { memberId: vikramId }],
        },
      });

    // 1. Dashboard check
    const dashRes = await apiReq("/api/v1/reports/dashboard?month=2026-12", "GET", {
        cookie: userA.cookie,
      });
    expect(dashRes.status).toBe(200);
    const dash = ((await dashRes.json()) as { data: DashboardReportDto }).data;
    expect(dash.isCompletelyEmpty).toBe(false);
    expect(dash.monthSummary).toEqual({
      month: "2026-12",
      incomePaise: 1000000,
      expensePaise: 200000,
      netPaise: 800000,
    });
    expect(dash.recentGroupActivities.length).toBeGreaterThanOrEqual(1);
    expect(dash.youAreOwedGroupsPaise).toBe(50000);
    expect(dash.youOweGroupsPaise).toBe(0);
    expect(dash.categorySlices.map((c) => c.name)).toEqual([
      "Food & Dining",
      "Travel & Stay",
    ]);
    expect(dash.sixMonthTrend).toHaveLength(6);
    expect(dash.sixMonthTrend[4]).toEqual({
      month: "2026-11",
      incomePaise: 0,
      expensePaise: 50000,
      netPaise: -50000,
    });
    expect(dash.recentTransactions.length).toBeGreaterThanOrEqual(4);
    expect(dash.topGroups).toHaveLength(1);

    // 2. Personal report across 2026-11-01..2026-12-31
    const persReportRes = await apiReq(
        "/api/v1/reports/personal?startDate=2026-11-01&endDate=2026-12-31",
        "GET",
        { cookie: userA.cookie },);
    expect(persReportRes.status).toBe(200);
    const persReport = ((await persReportRes.json()) as {
      data: PersonalReportDto;
    }).data;
    expect(persReport.count).toBe(4);
    expect(persReport.totalIncomePaise).toBe(1000000);
    expect(persReport.totalExpensePaise).toBe(150000);
    expect(persReport.dailySeries.map((d) => d.dateYmd)).toEqual([
      "2026-11-15",
      "2026-12-01",
      "2026-12-04",
      "2026-12-08",
    ]);

    // 3. Personal CSV export (formula defense + isolation + headers)
    const csvRes = await apiReq("/api/v1/exports/personal.csv", "GET", { cookie: userA.cookie });
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-type")).toContain("text/csv");
    expect(csvRes.headers.get("content-disposition")).toContain(
      "hisaab-personal-export.csv",
    );
    expect(csvRes.headers.get("cache-control")).toBe("no-store");
    const csvBody = await csvRes.text();
    expect(csvBody).toContain("'=SUM(A1:A5)");
    expect(csvBody).toContain('"Auto, evening"');
    expect(csvBody).not.toContain("ShouldBeDeleted");
    expect(csvBody).not.toContain("SECRET_USER_B_NOTE");

    // 4. Account JSON export
    const jsonExpRes = await apiReq("/api/v1/exports/account.json", "GET", { cookie: userA.cookie });
    expect(jsonExpRes.status).toBe(200);
    expect(jsonExpRes.headers.get("content-type")).toContain("application/json");
    const jsonExport = (await jsonExpRes.json()) as {
      user: { email: string };
      customCategories: CategoryDto[];
      personalTransactions: PersonalTransactionDto[];
      groups: unknown[];
    };
    expect(jsonExport.user.email).toBe("aarav.m8@example.com");
    expect(jsonExport.customCategories.map((c) => c.name)).toEqual(["Books"]);
    expect(jsonExport.personalTransactions).toHaveLength(4);
    expect(jsonExport.groups).toHaveLength(1);
  });

  it("serves filtered group reports, enforces non-member 404 privacy & generates group CSV exports", async () => {
    const owner = await registerAndSignInUser({
      name: "Priya",
      email: "priya.m8@example.com",
    });
    const karan = await registerAndSignInUser({
      name: "Karan",
      email: "karan.m8@example.com",
    });
    const outsider = await registerAndSignInUser({
      name: "Outsider",
      email: "outsider.m8@example.com",
    });

    const categories = ((
      await (
        await apiReq("/api/v1/categories", "GET", { cookie: owner.cookie })
      ).json()
    ) as { data: CategoryDto[] }).data;
    const foodCat = categories.find((c) => c.name === "Food & Dining")!;
    const travelCat = categories.find((c) => c.name === "Travel & Stay")!;

    const detail = ((
      await (
        await apiReq("/api/v1/groups", "POST", {
            cookie: owner.cookie,
            body: {
              name: "Leh Bike Trip!",
              type: "trip",
              placeholderMemberNames: ["Karan"],
            },
          })
      ).json()
    ) as { data: GroupDetailDto }).data;
    const groupId = detail.group.id;
    const ownerId = detail.members[0]!.id;
    const karanId = detail.members[1]!.id;

    // Bind Karan's registered user account so Karan can confirm settlement requests
    const inv = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/invites`, "POST", {
          cookie: owner.cookie,
          body: { claimMemberId: karanId },
        })
      ).json()
    ) as { data: CreatedInviteDto }).data;
    await apiReq(`/api/v1/invites/${inv.rawToken}/accept`, "POST", {
      cookie: karan.cookie,
    });

    // 1. Non-member receives 404 on group report & export
    expect(
      (
        await apiReq(`/api/v1/reports/groups/${groupId}`, "GET", {
            cookie: outsider.cookie,
          })
      ).status,
    ).toBe(404);
    expect(
      (
        await apiReq(`/api/v1/exports/groups/${groupId}/csv`, "GET", {
            cookie: outsider.cookie,
          })
      ).status,
    ).toBe(404);

    // Create two active expenses on distinct dates + 1 deleted + 1 settlement
    await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
        cookie: owner.cookie,
        headers: { "Idempotency-Key": "m8-g-1" },
        body: {
          title: "Fuel",
          totalPaise: 60000,
          splitType: "equal",
          categoryId: travelCat.id,
          expenseDate: "2026-12-01",
          payers: [{ memberId: ownerId, paidPaise: 60000 }],
          splits: [{ memberId: ownerId }, { memberId: karanId }],
        },
      });
    await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
        cookie: owner.cookie,
        headers: { "Idempotency-Key": "m8-g-2" },
        body: {
          title: "=FormulaTitle",
          totalPaise: 40000,
          splitType: "equal",
          categoryId: foodCat.id,
          expenseDate: "2026-12-10",
          payers: [{ memberId: ownerId, paidPaise: 40000 }],
          splits: [{ memberId: ownerId }, { memberId: karanId }],
        },
      });
    const delExp = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
            cookie: owner.cookie,
            headers: { "Idempotency-Key": "m8-g-del" },
            body: {
              title: "DeletedExpense",
              totalPaise: 88000,
              splitType: "equal",
              categoryId: foodCat.id,
              expenseDate: "2026-12-10",
              payers: [{ memberId: ownerId, paidPaise: 88000 }],
              splits: [{ memberId: ownerId }, { memberId: karanId }],
            },
          })
      ).json()
    ) as { data: GroupExpenseDto }).data;

    await apiReq(`/api/v1/groups/${groupId}/expenses/${delExp.id}`, "DELETE", {
        cookie: owner.cookie,
      });

    const stl = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
            cookie: karan.cookie,
            headers: { "Idempotency-Key": "m8-g-stl" },
            body: {
              fromMemberId: karanId,
              toMemberId: ownerId,
              amountPaise: 30000,
              settledOn: "2026-12-11",
              note: "UPI partial",
            },
          })
      ).json()
    ) as { data: GroupSettlementDto }).data;

    await apiReq(
      `/api/v1/groups/${groupId}/settlements/${stl.id}/confirm`,
      "POST",
      { cookie: owner.cookie },
    );

    // 2. Date-filtered group report (only Dec 5..31 expense while balances stay full-group)
    const filteredReportRes = await apiReq(
        `/api/v1/reports/groups/${groupId}?startDate=2026-12-05&endDate=2026-12-31`,
        "GET",
        { cookie: owner.cookie },);
    expect(filteredReportRes.status).toBe(200);
    const grpReport = ((await filteredReportRes.json()) as {
      data: GroupReportDto;
    }).data;
    expect(grpReport.expenseCount).toBe(1);
    expect(grpReport.totalSpentPaise).toBe(40000);
    expect(grpReport.categorySlices[0]!.name).toBe("Food & Dining");
    expect(grpReport.balances.groupTotalPaise).toBe(100000);
    expect(grpReport.balances.outstandingPaise).toBe(20000);

    // 3. Group CSV export
    const csvRes = await apiReq(`/api/v1/exports/groups/${groupId}/csv`, "GET", {
        cookie: owner.cookie,
      });
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-disposition")).toContain(
      "hisaab-leh-bike-trip-export.csv",
    );
    const csv = await csvRes.text();
    expect(csv).toContain("Expense,2026-12-10,'=FormulaTitle,Food & Dining,Equal,400.00");
    expect(csv).toContain("Settlement,2026-12-11,Karan -> Priya,,,300.00,Karan,Received by Priya,UPI partial");
    expect(csv).not.toContain("DeletedExpense");
  });
});
