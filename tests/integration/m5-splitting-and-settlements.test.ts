import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import type {
  GroupBalancesWithPlanDto,
  GroupExpenseDto,
  GroupExpensesPageDto,
  GroupSettlementDto,
  GroupSettlementsPageDto,
} from "@/validation/expense-settlement";
import type { GroupDetailDto } from "@/validation/group";
import type { CategoryDto } from "@/validation/personal";
import { apiReq, registerAndSignInUser } from "../helpers/auth-test-helper";
import {
  startTestMongoHarness,
  TestMongoHarness,
} from "../helpers/mongo-test-env";

describe("Module M5: Splitting & Settlements", () => {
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

  it("manages group expenses across split modes, idempotency, version conflicts, pagination, restore & archived blocks", async () => {
    const owner = await registerAndSignInUser({
      name: "Aarav",
      email: "aarav.m5@example.com",
    });
    const outsider = await registerAndSignInUser({
      name: "Outsider",
      email: "outsider.m5@example.com",
    });

    const catRes = await apiReq("/api/v1/categories", "GET", { cookie: owner.cookie });
    const categories = ((await catRes.json()) as { data: CategoryDto[] }).data;
    const foodCat = categories.find((c) => c.name === "Food & Dining")!;
    const travelCat = categories.find((c) => c.name === "Travel & Stay")!;
    const incomeCat = categories.find((c) => c.kind === "income")!;

    const groupRes = await apiReq("/api/v1/groups", "POST", {
        cookie: owner.cookie,
        body: {
          name: "Manali Roadtrip",
          type: "trip",
          placeholderMemberNames: ["Priya", "Rohan"],
        },
      });
    expect(groupRes.status).toBe(201);
    const detail = ((await groupRes.json()) as { data: GroupDetailDto }).data;
    const groupId = detail.group.id;
    const ownerMemberId = detail.members[0]!.id;
    const priyaId = detail.members[1]!.id;
    const rohanId = detail.members[2]!.id;

    // 1. Outsider gets 404 on M5 routes
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/expenses`, "GET", {
            cookie: outsider.cookie,
          })
      ).status,
    ).toBe(404);
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
            cookie: outsider.cookie,
          })
      ).status,
    ).toBe(404);
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/settlements`, "GET", {
            cookie: outsider.cookie,
          })
      ).status,
    ).toBe(404);

    // 2. Reject missing Idempotency-Key and income category
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
            cookie: owner.cookie,
            body: {
              title: "No key",
              totalPaise: 3000,
              splitType: "equal",
              categoryId: foodCat.id,
              expenseDate: "2026-12-10",
              payers: [{ memberId: ownerMemberId, paidPaise: 3000 }],
              splits: [{ memberId: ownerMemberId }, { memberId: priyaId }],
            },
          })
      ).status,
    ).toBe(400);

    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
            cookie: owner.cookie,
            headers: { "Idempotency-Key": "exp-income-cat" },
            body: {
              title: "Wrong category",
              totalPaise: 3000,
              splitType: "equal",
              categoryId: incomeCat.id,
              expenseDate: "2026-12-10",
              payers: [{ memberId: ownerMemberId, paidPaise: 3000 }],
              splits: [{ memberId: ownerMemberId }, { memberId: priyaId }],
            },
          })
      ).status,
    ).toBe(422);

    // 3. Create multi-payer equal expense with odd paise + verify idempotency replay vs mismatch
    const exp1Body = {
      title: "Dhaba Lunch",
      totalPaise: 10000,
      splitType: "equal",
      categoryId: foodCat.id,
      expenseDate: "2026-12-10",
      note: "Highway stop",
      payers: [
        { memberId: ownerMemberId, paidPaise: 6000 },
        { memberId: priyaId, paidPaise: 4000 },
      ],
      splits: [
        { memberId: rohanId },
        { memberId: ownerMemberId },
        { memberId: priyaId },
      ],
    };

    const create1Res = await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
        cookie: owner.cookie,
        headers: { "Idempotency-Key": "exp-key-1" },
        body: exp1Body,
      });
    expect(create1Res.status).toBe(201);
    const exp1 = ((await create1Res.json()) as { data: GroupExpenseDto }).data;
    expect(exp1.version).toBe(1);
    expect(exp1.category?.name).toBe("Food & Dining");
    // Splits ordered deterministically in F3 order (owner, priya, rohan) -> 3334, 3333, 3333
    expect(exp1.splits).toEqual([
      { memberId: ownerMemberId, owedPaise: 3334 },
      { memberId: priyaId, owedPaise: 3333 },
      { memberId: rohanId, owedPaise: 3333 },
    ]);

    // Replay with identical payload -> 200 OK & same id
    const replayRes = await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
        cookie: owner.cookie,
        headers: { "Idempotency-Key": "exp-key-1" },
        body: exp1Body,
      });
    expect(replayRes.status).toBe(200);
    expect(((await replayRes.json()) as { data: GroupExpenseDto }).data.id).toBe(
      exp1.id,
    );

    // Reuse same key with different payload -> 400
    const mismatchKeyRes = await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
        cookie: owner.cookie,
        headers: { "Idempotency-Key": "exp-key-1" },
        body: { ...exp1Body, totalPaise: 20000 },
      });
    expect(mismatchKeyRes.status).toBe(400);

    // 4. Create shares & percentage expenses
    const create2Res = await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
        cookie: owner.cookie,
        headers: { "Idempotency-Key": "exp-key-2" },
        body: {
          title: "Mountain Cab",
          totalPaise: 120000,
          splitType: "shares",
          categoryId: travelCat.id,
          expenseDate: "2026-12-11",
          payers: [{ memberId: priyaId, paidPaise: 120000 }],
          splits: [
            { memberId: ownerMemberId, shares: 2 },
            { memberId: priyaId, shares: 1 },
            { memberId: rohanId, shares: 1 },
          ],
        },
      });
    expect(create2Res.status).toBe(201);
    const exp2 = ((await create2Res.json()) as { data: GroupExpenseDto }).data;
    expect(exp2.splits.map((s) => s.owedPaise)).toEqual([60000, 30000, 30000]);

    const create3Res = await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
        cookie: owner.cookie,
        headers: { "Idempotency-Key": "exp-key-3" },
        body: {
          title: "Cottage Bonfire",
          totalPaise: 50000,
          splitType: "percentage",
          categoryId: foodCat.id,
          expenseDate: "2026-12-12",
          payers: [{ memberId: rohanId, paidPaise: 50000 }],
          splits: [
            { memberId: ownerMemberId, percentBp: 5000 },
            { memberId: rohanId, percentBp: 5000 },
          ],
        },
      });
    expect(create3Res.status).toBe(201);

    // 5. Cursor pagination (limit=2) & search
    const page1Res = await apiReq(`/api/v1/groups/${groupId}/expenses?limit=2`, "GET", {
        cookie: owner.cookie,
      });
    expect(page1Res.status).toBe(200);
    const page1Body = (await page1Res.json()) as {
      data: GroupExpensesPageDto;
      meta: { nextCursor: string | null };
    };
    expect(page1Body.data.count).toBe(3);
    expect(page1Body.data.totalSpentPaise).toBe(180000);
    expect(page1Body.data.items).toHaveLength(2);
    expect(page1Body.meta.nextCursor).toBeTruthy();

    const page2Res = await apiReq(
        `/api/v1/groups/${groupId}/expenses?limit=2&cursor=${page1Body.meta.nextCursor}`,
        "GET",
        { cookie: owner.cookie },);
    const page2Body = (await page2Res.json()) as {
      data: GroupExpensesPageDto;
      meta: { nextCursor: string | null };
    };
    expect(page2Body.data.items).toHaveLength(1);
    expect(page2Body.meta.nextCursor).toBeNull();

    const searchRes = await apiReq(`/api/v1/groups/${groupId}/expenses?q=Cab`, "GET", {
        cookie: owner.cookie,
      });
    const searchData = ((await searchRes.json()) as {
      data: GroupExpensesPageDto;
    }).data;
    expect(searchData.count).toBe(1);
    expect(searchData.items[0]!.title).toBe("Mountain Cab");

    // 6. Optimistic concurrency on PATCH (version check)
    const goodPatch = await apiReq(`/api/v1/groups/${groupId}/expenses/${exp1.id}`, "PATCH", {
        cookie: owner.cookie,
        body: {
          expectedVersion: 1,
          title: "Highway Dhaba Feast",
          totalPaise: 15000,
          payers: [{ memberId: ownerMemberId, paidPaise: 15000 }],
        },
      });
    expect(goodPatch.status).toBe(200);
    const patchedExp1 = ((await goodPatch.json()) as { data: GroupExpenseDto })
      .data;
    expect(patchedExp1.version).toBe(2);
    expect(patchedExp1.splits.map((s) => s.owedPaise)).toEqual([5000, 5000, 5000]);

    // Stale expectedVersion=1 -> 409 VERSION_CONFLICT
    const stalePatch = await apiReq(`/api/v1/groups/${groupId}/expenses/${exp1.id}`, "PATCH", {
        cookie: owner.cookie,
        body: { expectedVersion: 1, title: "Stale Overwrite" },
      });
    expect(stalePatch.status).toBe(409);

    // 7. Soft delete -> excluded from GET detail & balances; Restore -> included again
    const delRes = await apiReq(`/api/v1/groups/${groupId}/expenses/${exp2.id}`, "DELETE", {
        cookie: owner.cookie,
      });
    expect(delRes.status).toBe(200);

    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/expenses/${exp2.id}`, "GET", {
            cookie: owner.cookie,
          })
      ).status,
    ).toBe(404);

    const balAfterDelete = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
            cookie: owner.cookie,
          })
      ).json()
    ) as { data: GroupBalancesWithPlanDto }).data;
    expect(balAfterDelete.groupTotalPaise).toBe(65000); // 15000 + 50000

    const restoreRes = await apiReq(
        `/api/v1/groups/${groupId}/expenses/${exp2.id}/restore`,
        "POST",
        { cookie: owner.cookie },);
    expect(restoreRes.status).toBe(200);
    const restoredExp2 = ((await restoreRes.json()) as { data: GroupExpenseDto })
      .data;
    expect(restoredExp2.deletedAt).toBeNull();
    expect(restoredExp2.version).toBeGreaterThanOrEqual(2);

    // 8. Archived group blocks expense writes (409 GROUP_ARCHIVED) while GET works
    await apiReq(`/api/v1/groups/${groupId}/archive`, "POST", {
        cookie: owner.cookie,
        body: { archived: true },
      });
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
            cookie: owner.cookie,
            headers: { "Idempotency-Key": "exp-archived" },
            body: exp1Body,
          })
      ).status,
    ).toBe(409);
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
            cookie: owner.cookie,
          })
      ).status,
    ).toBe(200);
  });

  it("enforces member permissions, builds simplified settlement plans, settles balances to zero & writes activities/notifications", async () => {
    const owner = await registerAndSignInUser({
      name: "Priya",
      email: "priya.m5@example.com",
    });
    const alice = await registerAndSignInUser({
      name: "Alice",
      email: "alice.m5@example.com",
    });
    const bob = await registerAndSignInUser({
      name: "Bob",
      email: "bob.m5@example.com",
    });

    const catRes = await apiReq("/api/v1/categories", "GET", { cookie: owner.cookie });
    const foodCat = ((await catRes.json()) as { data: CategoryDto[] }).data.find(
      (c) => c.name === "Food & Dining",
    )!;

    const groupRes = await apiReq("/api/v1/groups", "POST", {
        cookie: owner.cookie,
        body: { name: "Flat 501", type: "home" },
      });
    const detail = ((await groupRes.json()) as { data: GroupDetailDto }).data;
    const groupId = detail.group.id;
    const groupObjId = new ObjectId(groupId);
    const ownerMemberId = detail.callerMember.id;

    // Attach Alice & Bob as active members (pre-M6)
    const aliceMemberId = new ObjectId();
    const bobMemberId = new ObjectId();
    await harness.db.collection("groupMembers").insertMany([
      {
        _id: aliceMemberId,
        groupId: groupObjId,
        userId: new ObjectId(alice.userId),
        placeholderName: null,
        displayNameSnapshot: "Alice",
        role: "member",
        status: "active",
        joinedAt: new Date(Date.now() + 10),
        leftAt: null,
      },
      {
        _id: bobMemberId,
        groupId: groupObjId,
        userId: new ObjectId(bob.userId),
        placeholderName: null,
        displayNameSnapshot: "Bob",
        role: "member",
        status: "active",
        joinedAt: new Date(Date.now() + 20),
        leftAt: null,
      },
    ]);
    const aliceIdHex = aliceMemberId.toHexString();
    const bobIdHex = bobMemberId.toHexString();

    // 1. Owner adds expense ₹900 paid by Owner split equally (300 each) -> Alice & Bob owe ₹300 each
    const ownerExpRes = await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
        cookie: owner.cookie,
        headers: { "Idempotency-Key": "p-exp-1" },
        body: {
          title: "Groceries",
          totalPaise: 90000,
          splitType: "equal",
          categoryId: foodCat.id,
          expenseDate: "2026-12-10",
          payers: [{ memberId: ownerMemberId, paidPaise: 90000 }],
          splits: [
            { memberId: ownerMemberId },
            { memberId: aliceIdHex },
            { memberId: bobIdHex },
          ],
        },
      });
    expect(ownerExpRes.status).toBe(201);
    const ownerExp = ((await ownerExpRes.json()) as { data: GroupExpenseDto })
      .data;

    // Notifications created for Alice & Bob (not Owner)
    const aliceNotifs = await harness.db
      .collection("notifications")
      .find({ userId: new ObjectId(alice.userId), groupId: groupObjId })
      .toArray();
    expect(aliceNotifs.length).toBeGreaterThanOrEqual(1);
    expect(aliceNotifs[0]!.type).toBe("expense_added");

    // 2. Alice (role=member) creates her own ₹600 exact expense (paid by Alice; Owner owes 200, Bob owes 400)
    const aliceExpRes = await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
        cookie: alice.cookie,
        headers: { "Idempotency-Key": "a-exp-1" },
        body: {
          title: "Electricity",
          totalPaise: 60000,
          splitType: "exact",
          categoryId: foodCat.id,
          expenseDate: "2026-12-11",
          payers: [{ memberId: aliceIdHex, paidPaise: 60000 }],
          splits: [
            { memberId: ownerMemberId, exactPaise: 20000 },
            { memberId: bobIdHex, exactPaise: 40000 },
          ],
        },
      });
    expect(aliceExpRes.status).toBe(201);
    const aliceExp = ((await aliceExpRes.json()) as { data: GroupExpenseDto })
      .data;

    // Role check: Alice (member) CANNOT edit or delete Owner's expense, but CAN edit her own
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/expenses/${ownerExp.id}`, "PATCH", {
            cookie: alice.cookie,
            body: { expectedVersion: 1, title: "Tampered" },
          })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/expenses/${ownerExp.id}`, "DELETE", {
            cookie: alice.cookie,
          })
      ).status,
    ).toBe(403);

    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/expenses/${aliceExp.id}`, "PATCH", {
            cookie: alice.cookie,
            body: { expectedVersion: 1, note: "Paid online" },
          })
      ).status,
    ).toBe(200);
    // Strict creator-only edit rule: even Owner cannot edit Alice's expense (403)
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/expenses/${aliceExp.id}`, "PATCH", {
            cookie: owner.cookie,
            body: { expectedVersion: 2, note: "Owner overwrite" },
          })
      ).status,
    ).toBe(403);

    // 3. Check live balances & settlement plan
    // Owner: paid 90000 - owed (30000 + 20000) = +40000
    // Alice: paid 60000 - owed 30000 = +30000
    // Bob: paid 0 - owed (30000 + 40000) = -70000
    const bal1 = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
            cookie: bob.cookie,
          })
      ).json()
    ) as { data: GroupBalancesWithPlanDto }).data;
    expect(bal1.groupTotalPaise).toBe(150000);
    expect(bal1.outstandingPaise).toBe(70000);
    expect(bal1.settlementPlan).toEqual([
      { fromMemberId: bobIdHex, toMemberId: ownerMemberId, amountPaise: 40000 },
      { fromMemberId: bobIdHex, toMemberId: aliceIdHex, amountPaise: 30000 },
    ]);

    // 4. Member permission on settlement: Bob CANNOT record a settlement from Alice to Owner (403)
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
            cookie: bob.cookie,
            headers: { "Idempotency-Key": "stl-forbidden" },
            body: {
              fromMemberId: aliceIdHex,
              toMemberId: ownerMemberId,
              amountPaise: 10000,
              settledOn: "2026-12-12",
            },
          })
      ).status,
    ).toBe(403);

    // 5. Bob (payer) initiates settlement 1 (Bob -> Owner ₹400) + verify idempotent replay + starts pending
    const stl1Body = {
      fromMemberId: bobIdHex,
      toMemberId: ownerMemberId,
      amountPaise: 40000,
      settledOn: "2026-12-12",
      note: "UPI ref 101",
    };
    const stl1Res = await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
        cookie: bob.cookie,
        headers: { "Idempotency-Key": "stl-key-1" },
        body: stl1Body,
      });
    expect(stl1Res.status).toBe(201);
    const stl1 = ((await stl1Res.json()) as { data: GroupSettlementDto }).data;
    expect(stl1.status).toBe("pending");

    const stl1Replay = await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
        cookie: bob.cookie,
        headers: { "Idempotency-Key": "stl-key-1" },
        body: stl1Body,
      });
    expect(stl1Replay.status).toBe(200);
    expect(((await stl1Replay.json()) as { data: GroupSettlementDto }).data.id).toBe(
      stl1.id,
    );

    // Duplicate pending settlement request for same (Bob -> Owner) is blocked (409)
    const dupPendingRes = await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
      cookie: bob.cookie,
      headers: { "Idempotency-Key": "stl-dup-pending" },
      body: stl1Body,
    });
    expect(dupPendingRes.status).toBe(409);

    // Bob (payer) initiates settlement 2 (Bob -> Alice ₹300)
    const stl2Res = await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
        cookie: bob.cookie,
        headers: { "Idempotency-Key": "stl-key-2" },
        body: {
          fromMemberId: bobIdHex,
          toMemberId: aliceIdHex,
          amountPaise: 30000,
          settledOn: "2026-12-12",
          note: "Cash",
        },
      });
    expect(stl2Res.status).toBe(201);
    const stl2 = ((await stl2Res.json()) as { data: GroupSettlementDto }).data;
    expect(stl2.status).toBe("pending");

    // Pending settlements MUST NOT update balances until confirmed by designated recipient
    const balStillPending = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
            cookie: owner.cookie,
          })
      ).json()
    ) as { data: GroupBalancesWithPlanDto }).data;
    expect(balStillPending.outstandingPaise).toBe(70000);

    // Sender (Bob) CANNOT confirm his own settlement request, and Alice cannot confirm Owner's request (403)
    expect(
      (
        await apiReq(
          `/api/v1/groups/${groupId}/settlements/${stl1.id}/confirm`,
          "POST",
          { cookie: bob.cookie },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiReq(
          `/api/v1/groups/${groupId}/settlements/${stl1.id}/confirm`,
          "POST",
          { cookie: alice.cookie },
        )
      ).status,
    ).toBe(403);

    // Owner (recipient of stl1) confirms stl1 -> completed! Re-confirming returns 409!
    const confirm1 = await apiReq(
      `/api/v1/groups/${groupId}/settlements/${stl1.id}/confirm`,
      "POST",
      { cookie: owner.cookie },
    );
    expect(confirm1.status).toBe(200);
    expect(((await confirm1.json()) as { data: GroupSettlementDto }).data.status).toBe(
      "completed",
    );
    expect(
      (
        await apiReq(
          `/api/v1/groups/${groupId}/settlements/${stl1.id}/confirm`,
          "POST",
          { cookie: owner.cookie },
        )
      ).status,
    ).toBe(409);

    // Alice (recipient of stl2) confirms stl2 -> group is now 100% settled!
    const confirm2 = await apiReq(
      `/api/v1/groups/${groupId}/settlements/${stl2.id}/confirm`,
      "POST",
      { cookie: alice.cookie },
    );
    expect(confirm2.status).toBe(200);

    // Now group is 100% settled!
    const balZero = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
            cookie: owner.cookie,
          })
      ).json()
    ) as { data: GroupBalancesWithPlanDto }).data;
    expect(balZero.outstandingPaise).toBe(0);
    expect(balZero.settlementPlan).toEqual([]);
    for (const mb of balZero.members) {
      expect(mb.netPaise).toBe(0);
    }

    // List settlements pagination & total
    const stlListRes = await apiReq(`/api/v1/groups/${groupId}/settlements?memberId=${bobIdHex}`, "GET", {
        cookie: owner.cookie,
      });
    expect(stlListRes.status).toBe(200);
    const stlPage = ((await stlListRes.json()) as {
      data: GroupSettlementsPageDto;
    }).data;
    expect(stlPage.count).toBe(2);
    expect(stlPage.totalSettledPaise).toBe(70000);

    // Alice (regular member) cannot delete Bob's settlement (403); Owner (group owner) can delete stl2
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/settlements/${stl1.id}`, "DELETE", {
            cookie: alice.cookie,
          })
      ).status,
    ).toBe(403);

    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/settlements/${stl2.id}`, "DELETE", {
            cookie: owner.cookie,
          })
      ).status,
    ).toBe(200);

    const balAfterStlDel = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
            cookie: owner.cookie,
          })
      ).json()
    ) as { data: GroupBalancesWithPlanDto }).data;
    expect(balAfterStlDel.outstandingPaise).toBe(30000);
    expect(balAfterStlDel.settlementPlan).toEqual([
      { fromMemberId: bobIdHex, toMemberId: aliceIdHex, amountPaise: 30000 },
    ]);

    // Bob requests ₹300 again; Alice (recipient) rejects -> balance stays ₹300
    const stl3Res = await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
      cookie: bob.cookie,
      headers: { "Idempotency-Key": "stl-key-3" },
      body: {
        fromMemberId: bobIdHex,
        toMemberId: aliceIdHex,
        amountPaise: 30000,
        settledOn: "2026-12-13",
      },
    });
    expect(stl3Res.status).toBe(201);
    const stl3 = ((await stl3Res.json()) as { data: GroupSettlementDto }).data;
    const reject3 = await apiReq(
      `/api/v1/groups/${groupId}/settlements/${stl3.id}/reject`,
      "POST",
      { cookie: alice.cookie, body: { note: "Payment not received" } },
    );
    expect(reject3.status).toBe(200);
    expect(((await reject3.json()) as { data: GroupSettlementDto }).data.status).toBe(
      "rejected",
    );

    const balAfterReject = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/balances`, "GET", {
          cookie: owner.cookie,
        })
      ).json()
    ) as { data: GroupBalancesWithPlanDto }).data;
    expect(balAfterReject.outstandingPaise).toBe(30000);

    // Check activities recorded
    const activities = await harness.db
      .collection("groupActivities")
      .find({ groupId: groupObjId })
      .toArray();
    const actions = new Set(activities.map((a) => a.action));
    expect(actions.has("expense_added")).toBe(true);
    expect(actions.has("expense_updated")).toBe(true);
    expect(actions.has("settlement_requested")).toBe(true);
    expect(actions.has("settlement_confirmed")).toBe(true);
    expect(actions.has("settlement_rejected")).toBe(true);
    expect(actions.has("settlement_deleted")).toBe(true);
  });
});
