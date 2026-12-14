import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import type {
  CategoryDto,
  PersonalTransactionDto,
  PersonalTransactionsPageDto,
  PersonalTransactionsSummaryReportDto,
} from "@/validation/personal";
import { apiReq, registerAndSignInUser } from "../helpers/auth-test-helper";
import { startTestMongoHarness, TestMongoHarness } from "../helpers/mongo-test-env";

describe("Module M2: Personal Expenses & Categories", () => {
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

  it("seeds system categories, manages custom category lifecycle, and blocks unauthorized/system edits", async () => {
    const userA = await registerAndSignInUser({
      name: "Aarav",
      email: "aarav.m2@example.com",
    });
    const userB = await registerAndSignInUser({
      name: "Meera",
      email: "meera.m2@example.com",
    });

    // 1. Default system categories returned
    const sysRes = await apiReq("/api/v1/categories", "GET", { cookie: userA.cookie });
    expect(sysRes.status).toBe(200);
    const sysBody = (await sysRes.json()) as { data: CategoryDto[] };
    expect(sysBody.data.length).toBeGreaterThanOrEqual(15);

    const food = sysBody.data.find((c) => c.name === "Food & Dining");
    const salary = sysBody.data.find((c) => c.name === "Salary");
    expect(food?.isSystem).toBe(true);
    expect(salary?.kind).toBe("income");

    // 2. Trying to edit or archive a system category returns 403 FORBIDDEN
    const patchSysRes = await apiReq(`/api/v1/categories/${food!.id}`, "PATCH", {
        cookie: userA.cookie,
        body: { name: "Hacked Food" },
      });
    expect(patchSysRes.status).toBe(403);

    const archiveSysRes = await apiReq(`/api/v1/categories/${food!.id}/archive`, "POST", {
        cookie: userA.cookie,
        body: { archived: true },
      });
    expect(archiveSysRes.status).toBe(403);

    // 3. Create custom category (duplicate name vs system rejected 409)
    const dupSysRes = await apiReq("/api/v1/categories", "POST", {
        cookie: userA.cookie,
        body: { kind: "expense", name: "food & dining" },
      });
    expect(dupSysRes.status).toBe(409);

    const customRes = await apiReq("/api/v1/categories", "POST", {
        cookie: userA.cookie,
        body: {
          kind: "expense",
          name: "Coffee & Chai",
          icon: "coffee",
          color: "#6741C8",
        },
      });
    expect(customRes.status).toBe(201);
    const customCat = ((await customRes.json()) as { data: CategoryDto }).data;
    expect(customCat.isSystem).toBe(false);
    expect(customCat.name).toBe("Coffee & Chai");

    // 4. User B cannot see or mutate User A's custom category
    const userBListRes = await apiReq("/api/v1/categories", "GET", { cookie: userB.cookie });
    const userBCats = ((await userBListRes.json()) as { data: CategoryDto[] }).data;
    expect(userBCats.some((c) => c.id === customCat.id)).toBe(false);

    const userBPatchRes = await apiReq(`/api/v1/categories/${customCat.id}`, "PATCH", {
        cookie: userB.cookie,
        body: { name: "Stolen" },
      });
    expect(userBPatchRes.status).toBe(404);

    // 5. Update custom category
    const renameRes = await apiReq(`/api/v1/categories/${customCat.id}`, "PATCH", {
        cookie: userA.cookie,
        body: { name: "Specialty Coffee", color: "#5232A8" },
      });
    expect(renameRes.status).toBe(200);
    expect(((await renameRes.json()) as { data: CategoryDto }).data.name).toBe(
      "Specialty Coffee",
    );

    // 6. Archive hides by default, reveals with includeArchived=true, and blocks new transactions
    const archiveRes = await apiReq(`/api/v1/categories/${customCat.id}/archive`, "POST", {
        cookie: userA.cookie,
        body: { archived: true },
      });
    expect(archiveRes.status).toBe(200);
    expect(((await archiveRes.json()) as { data: CategoryDto }).data.archivedAt).not.toBeNull();

    const activeListRes = await apiReq("/api/v1/categories?kind=expense", "GET", { cookie: userA.cookie });
    const activeCats = ((await activeListRes.json()) as { data: CategoryDto[] }).data;
    expect(activeCats.some((c) => c.id === customCat.id)).toBe(false);

    const withArchRes = await apiReq("/api/v1/categories?kind=expense&includeArchived=true", "GET", {
        cookie: userA.cookie,
      });
    const allCats = ((await withArchRes.json()) as { data: CategoryDto[] }).data;
    expect(allCats.some((c) => c.id === customCat.id)).toBe(true);

    const archivedTxRes = await apiReq("/api/v1/personal/transactions", "POST", {
        cookie: userA.cookie,
        headers: { "Idempotency-Key": "archived-cat-attempt" },
        body: {
          kind: "expense",
          amountPaise: 12000,
          categoryId: customCat.id,
          txnDate: "2026-12-10",
          note: "Filter coffee",
        },
      });
    expect(archivedTxRes.status).toBe(422);

    // 7. Unarchive restores usability
    const unarchiveRes = await apiReq(`/api/v1/categories/${customCat.id}/archive`, "POST", {
        cookie: userA.cookie,
        body: { archived: false },
      });
    expect(unarchiveRes.status).toBe(200);
    expect(((await unarchiveRes.json()) as { data: CategoryDto }).data.archivedAt).toBeNull();
  });

  it("enforces transactional idempotency, category kind checks, MongoDB validator, soft-delete + restore, and user isolation", async () => {
    const userA = await registerAndSignInUser({
      name: "Diya",
      email: "diya.m2@example.com",
    });
    const userB = await registerAndSignInUser({
      name: "Kabir",
      email: "kabir.m2@example.com",
    });

    const catRes = await apiReq("/api/v1/categories", "GET", { cookie: userA.cookie });
    const cats = ((await catRes.json()) as { data: CategoryDto[] }).data;
    const foodCat = cats.find((c) => c.name === "Food & Dining")!;
    const transportCat = cats.find((c) => c.name === "Transport")!;
    const salaryCat = cats.find((c) => c.name === "Salary")!;

    // 1. Missing Idempotency-Key header rejected 400
    const missingKeyRes = await apiReq("/api/v1/personal/transactions", "POST", {
        cookie: userA.cookie,
        body: {
          kind: "expense",
          amountPaise: 45000,
          categoryId: foodCat.id,
          txnDate: "2026-12-11",
          note: "Dinner",
        },
      });
    expect(missingKeyRes.status).toBe(400);

    // 2. Category kind mismatch rejected 422
    const kindMismatchRes = await apiReq("/api/v1/personal/transactions", "POST", {
        cookie: userA.cookie,
        headers: { "Idempotency-Key": "kind-mismatch-1" },
        body: {
          kind: "income",
          amountPaise: 45000,
          categoryId: foodCat.id,
          txnDate: "2026-12-11",
        },
      });
    expect(kindMismatchRes.status).toBe(422);

    // 3. Create expense + replay identical key & payload
    const txPayload = {
      kind: "expense",
      amountPaise: 45000,
      categoryId: foodCat.id,
      txnDate: "2026-12-11",
      note: "Dinner at Bikaner",
    };

    const createRes1 = await apiReq("/api/v1/personal/transactions", "POST", {
        cookie: userA.cookie,
        headers: { "Idempotency-Key": "tx-create-001" },
        body: txPayload,
      });
    expect(createRes1.status).toBe(201);
    const createdTx = ((await createRes1.json()) as { data: PersonalTransactionDto }).data;
    expect(createdTx.amountPaise).toBe(45000);
    expect(createdTx.category?.name).toBe("Food & Dining");

    const createRes2 = await apiReq("/api/v1/personal/transactions", "POST", {
        cookie: userA.cookie,
        headers: { "Idempotency-Key": "tx-create-001" },
        body: txPayload,
      });
    expect(createRes2.status).toBe(200);
    const replayedTx = ((await createRes2.json()) as { data: PersonalTransactionDto }).data;
    expect(replayedTx.id).toBe(createdTx.id);

    const dbCountA = await harness.db
      .collection("personalTransactions")
      .countDocuments({ userId: new ObjectId(userA.userId) });
    expect(dbCountA).toBe(1);

    // 4. Reusing same key with different payload fails 400
    const mismatchRes = await apiReq("/api/v1/personal/transactions", "POST", {
        cookie: userA.cookie,
        headers: { "Idempotency-Key": "tx-create-001" },
        body: { ...txPayload, amountPaise: 45100 },
      });
    expect(mismatchRes.status).toBe(400);

    // 5. Same Idempotency-Key string for User B is isolated and creates User B's own record
    const userBCreateRes = await apiReq("/api/v1/personal/transactions", "POST", {
        cookie: userB.cookie,
        headers: { "Idempotency-Key": "tx-create-001" },
        body: {
          kind: "income",
          amountPaise: 500000,
          categoryId: salaryCat.id,
          txnDate: "2026-12-01",
          note: "Bonus",
        },
      });
    expect(userBCreateRes.status).toBe(201);
    const userBTx = ((await userBCreateRes.json()) as { data: PersonalTransactionDto }).data;
    expect(userBTx.id).not.toBe(createdTx.id);

    // 6. Privacy isolation: User B cannot read, edit, delete, or restore User A's transaction
    const bGetA = await apiReq(`/api/v1/personal/transactions/${createdTx.id}`, "GET", {
        cookie: userB.cookie,
      });
    expect(bGetA.status).toBe(404);

    const bPatchA = await apiReq(`/api/v1/personal/transactions/${createdTx.id}`, "PATCH", {
        cookie: userB.cookie,
        body: { amountPaise: 999 },
      });
    expect(bPatchA.status).toBe(404);

    const bDelA = await apiReq(`/api/v1/personal/transactions/${createdTx.id}`, "DELETE", {
        cookie: userB.cookie,
      });
    expect(bDelA.status).toBe(404);

    // 7. User A updates, soft-deletes, and restores transaction
    const patchRes = await apiReq(`/api/v1/personal/transactions/${createdTx.id}`, "PATCH", {
        cookie: userA.cookie,
        body: {
          amountPaise: 32000,
          categoryId: transportCat.id,
          note: "Cab fare",
        },
      });
    expect(patchRes.status).toBe(200);
    const updatedTx = ((await patchRes.json()) as { data: PersonalTransactionDto }).data;
    expect(updatedTx.amountPaise).toBe(32000);
    expect(updatedTx.category?.name).toBe("Transport");

    const delRes = await apiReq(`/api/v1/personal/transactions/${createdTx.id}`, "DELETE", {
        cookie: userA.cookie,
      });
    expect(delRes.status).toBe(200);

    const afterDelGet = await apiReq(`/api/v1/personal/transactions/${createdTx.id}`, "GET", {
        cookie: userA.cookie,
      });
    expect(afterDelGet.status).toBe(404);

    const listAfterDel = await apiReq("/api/v1/personal/transactions", "GET", { cookie: userA.cookie });
    const afterDelPage = ((await listAfterDel.json()) as { data: PersonalTransactionsPageDto })
      .data;
    expect(afterDelPage.items).toHaveLength(0);
    expect(afterDelPage.summary.expensePaise).toBe(0);

    const restoreRes = await apiReq(`/api/v1/personal/transactions/${createdTx.id}/restore`, "POST", {
        cookie: userA.cookie,
      });
    expect(restoreRes.status).toBe(200);
    const restoredTx = ((await restoreRes.json()) as { data: PersonalTransactionDto }).data;
    expect(restoredTx.deletedAt).toBeNull();

    const listAfterRestore = await apiReq("/api/v1/personal/transactions", "GET", { cookie: userA.cookie });
    const restoredPage = ((await listAfterRestore.json()) as { data: PersonalTransactionsPageDto })
      .data;
    expect(restoredPage.items).toHaveLength(1);
    expect(restoredPage.summary.expensePaise).toBe(32000);

    // 8. Verify MongoDB $jsonSchema rejects invalid negative paise directly at DB level
    await expect(
      harness.db.collection("personalTransactions").insertOne({
        userId: new ObjectId(userA.userId),
        kind: "expense",
        amountPaise: -500,
        categoryId: new ObjectId(foodCat.id),
        txnDate: "2026-12-11",
        note: "Invalid",
        idempotencyKey: "db-schema-check",
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      }),
    ).rejects.toThrow();
  });

  it("supports stable cursor pagination (>30 items), search/filter queries, and monthly category breakdown summaries", async () => {
    const user = await registerAndSignInUser({
      name: "Rohan",
      email: "rohan.m2@example.com",
    });

    const catRes = await apiReq("/api/v1/categories", "GET", { cookie: user.cookie });
    const cats = ((await catRes.json()) as { data: CategoryDto[] }).data;
    const foodCat = cats.find((c) => c.name === "Food & Dining")!;
    const shoppingCat = cats.find((c) => c.name === "Shopping")!;
    const salaryCat = cats.find((c) => c.name === "Salary")!;

    // Create 35 transactions in Dec 2026 (including same-day items) + 1 income + 1 in Nov 2026
    for (let i = 1; i <= 35; i++) {
      const day = String(((i - 1) % 10) + 1).padStart(2, "0");
      const cat = i % 2 === 0 ? shoppingCat : foodCat;
      const res = await apiReq("/api/v1/personal/transactions", "POST", {
          cookie: user.cookie,
          headers: { "Idempotency-Key": `bulk-dec-${i}` },
          body: {
            kind: "expense",
            amountPaise: i * 1000,
            categoryId: cat.id,
            txnDate: `2026-12-${day}`,
            note: i === 12 ? "Special Masala Chai" : `Expense #${i}`,
          },
        });
      expect(res.status).toBe(201);
    }

    const salaryRes = await apiReq("/api/v1/personal/transactions", "POST", {
        cookie: user.cookie,
        headers: { "Idempotency-Key": "bulk-dec-salary" },
        body: {
          kind: "income",
          amountPaise: 9000000,
          categoryId: salaryCat.id,
          txnDate: "2026-12-01",
          note: "December Payroll",
        },
      });
    expect(salaryRes.status).toBe(201);

    const novRes = await apiReq("/api/v1/personal/transactions", "POST", {
        cookie: user.cookie,
        headers: { "Idempotency-Key": "bulk-nov-1" },
        body: {
          kind: "expense",
          amountPaise: 50000,
          categoryId: foodCat.id,
          txnDate: "2026-11-18",
          note: "November Dinner",
        },
      });
    expect(novRes.status).toBe(201);

    // 1. Cursor pagination through Dec 2026 (36 rows: 35 expenses + 1 salary) with limit=15
    const seenIds = new Set<string>();
    const allDates: string[] = [];
    let cursor: string | null = null;
    let pages = 0;

    do {
      const qs = cursor
        ? `?month=2026-12&limit=15&cursor=${encodeURIComponent(cursor)}`
        : "?month=2026-12&limit=15";
      const pageRes = await apiReq(`/api/v1/personal/transactions${qs}`, "GET", {
          cookie: user.cookie,
        });
      expect(pageRes.status).toBe(200);
      const body = (await pageRes.json()) as {
        data: PersonalTransactionsPageDto;
        meta: { nextCursor: string | null };
      };
      pages++;
      for (const item of body.data.items) {
        expect(seenIds.has(item.id)).toBe(false);
        seenIds.add(item.id);
        allDates.push(item.txnDate);
      }
      // Summary reflects all 36 matching transactions across pages: sum(1..35)*1000 = 630,000 paise
      expect(body.data.summary.count).toBe(36);
      expect(body.data.summary.expensePaise).toBe(630000);
      expect(body.data.summary.incomePaise).toBe(9000000);
      expect(body.data.summary.netPaise).toBe(9000000 - 630000);

      cursor = body.meta.nextCursor;
    } while (cursor);

    expect(pages).toBe(3); // 15 + 15 + 6
    expect(seenIds.size).toBe(36);
    for (let i = 1; i < allDates.length; i++) {
      expect(allDates[i]! <= allDates[i - 1]!).toBe(true);
    }

    // 2. Bad cursor rejected 400
    const badCursorRes = await apiReq("/api/v1/personal/transactions?cursor=tampered", "GET", {
        cookie: user.cookie,
      });
    expect(badCursorRes.status).toBe(400);

    // 3. Search by note text AND by category name
    const noteSearchRes = await apiReq("/api/v1/personal/transactions?q=Masala", "GET", {
        cookie: user.cookie,
      });
    const noteSearch = ((await noteSearchRes.json()) as { data: PersonalTransactionsPageDto })
      .data;
    expect(noteSearch.items).toHaveLength(1);
    expect(noteSearch.items[0]!.amountPaise).toBe(12000);

    const catSearchRes = await apiReq("/api/v1/personal/transactions?month=2026-12&q=Shopping&limit=100", "GET", {
        cookie: user.cookie,
      });
    const catSearch = ((await catSearchRes.json()) as { data: PersonalTransactionsPageDto })
      .data;
    expect(catSearch.items).toHaveLength(17); // even indices 2..34

    // 4. Summary report endpoint by month + category breakdown
    const reportRes = await apiReq("/api/v1/personal/transactions/summary?month=2026-12", "GET", {
        cookie: user.cookie,
      });
    expect(reportRes.status).toBe(200);
    const report = ((await reportRes.json()) as { data: PersonalTransactionsSummaryReportDto })
      .data;
    expect(report.period).toEqual({
      month: "2026-12",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
    });
    expect(report.incomePaise).toBe(9000000);
    expect(report.expensePaise).toBe(630000);
    expect(report.netPaise).toBe(8370000);
    expect(report.byCategory).toHaveLength(3);
    expect(report.byCategory[0]!.name).toBe("Salary");
  });
});
