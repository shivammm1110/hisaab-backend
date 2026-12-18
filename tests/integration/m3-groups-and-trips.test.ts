import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import type { GroupExpenseDto } from "@/validation/expense-settlement";
import type {
  GroupDetailDto,
  GroupDto,
  GroupListItemDto,
  GroupMemberDto,
} from "@/validation/group";
import { apiReq, registerAndSignInUser } from "../helpers/auth-test-helper";
import {
  startTestMongoHarness,
  TestMongoHarness,
} from "../helpers/mongo-test-env";

describe("Module M3: Groups & Trips", () => {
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

  it("creates groups with placeholder members, lists/updates/archives, and returns 404 to non-members on all endpoints", async () => {
    const owner = await registerAndSignInUser({
      name: "Aarav Mehta",
      email: "aarav.m3@example.com",
    });
    const outsider = await registerAndSignInUser({
      name: "Sneha Rao",
      email: "sneha.m3@example.com",
    });

    // 1. Create group with initial placeholders
    const createRes = await apiReq("/api/v1/groups", "POST", {
        cookie: owner.cookie,
        body: {
          name: "Goa Beach Trip",
          type: "trip",
          description: "Year-end beach villa",
          startsOn: "2026-12-20",
          endsOn: "2026-12-25",
          placeholderMemberNames: ["Vikram", "Ananya"],
        },
      });
    expect(createRes.status).toBe(201);
    const created = ((await createRes.json()) as { data: GroupDetailDto }).data;
    expect(created.group.name).toBe("Goa Beach Trip");
    expect(created.group.emoji).toBe("✈️");
    expect(created.group.status).toBe("active");
    expect(created.callerMember.role).toBe("owner");
    expect(created.members).toHaveLength(3);
    expect(created.members.filter((m) => m.isPlaceholder)).toHaveLength(2);
    expect(created.recentActivities[0]?.action).toBe("group_created");

    const groupId = created.group.id;
    const placeholderId = created.members.find((m) => m.isPlaceholder)!.id;

    // 2. Outsider receives 404 NOT_FOUND on EVERY group route (never leaks existence)
    const outDetail = await apiReq(`/api/v1/groups/${groupId}`, "GET", { cookie: outsider.cookie });
    expect(outDetail.status).toBe(404);

    const outPatch = await apiReq(`/api/v1/groups/${groupId}`, "PATCH", {
        cookie: outsider.cookie,
        body: { name: "Hacked" },
      });
    expect(outPatch.status).toBe(404);

    const outArchive = await apiReq(`/api/v1/groups/${groupId}/archive`, "POST", {
        cookie: outsider.cookie,
        body: { archived: true },
      });
    expect(outArchive.status).toBe(404);

    const outMembers = await apiReq(`/api/v1/groups/${groupId}/members`, "GET", {
        cookie: outsider.cookie,
      });
    expect(outMembers.status).toBe(404);

    const outAddMember = await apiReq(`/api/v1/groups/${groupId}/members`, "POST", {
        cookie: outsider.cookie,
        body: { name: "Intruder" },
      });
    expect(outAddMember.status).toBe(404);

    const outLeave = await apiReq(`/api/v1/groups/${groupId}/leave`, "POST", {
        cookie: outsider.cookie,
      });
    expect(outLeave.status).toBe(404);

    const outDelete = await apiReq(`/api/v1/groups/${groupId}`, "DELETE", {
        cookie: outsider.cookie,
      });
    expect(outDelete.status).toBe(404);

    // 3. Outsider list is empty; owner list has 1 item
    const outListRes = await apiReq("/api/v1/groups", "GET", { cookie: outsider.cookie });
    expect(((await outListRes.json()) as { data: GroupListItemDto[] }).data).toHaveLength(0);

    const ownerListRes = await apiReq("/api/v1/groups?status=active&q=Goa", "GET", {
        cookie: owner.cookie,
      });
    const ownerList = ((await ownerListRes.json()) as { data: GroupListItemDto[] }).data;
    expect(ownerList).toHaveLength(1);
    expect(ownerList[0]!.members).toHaveLength(3);

    // 4. Placeholder cannot be promoted to admin
    const promotePlaceholderRes = await apiReq(`/api/v1/groups/${groupId}/members/${placeholderId}`, "PATCH", {
        cookie: owner.cookie,
        body: { role: "admin" },
      });
    expect(promotePlaceholderRes.status).toBe(400);

    // 5. Update group metadata + validate merged date bounds
    const badDateUpdate = await apiReq(`/api/v1/groups/${groupId}`, "PATCH", {
        cookie: owner.cookie,
        body: { endsOn: "2026-12-10" },
      });
    expect(badDateUpdate.status).toBe(422);

    const goodUpdate = await apiReq(`/api/v1/groups/${groupId}`, "PATCH", {
        cookie: owner.cookie,
        body: { name: "Goa Villa Squad", emoji: "🏝️" },
      });
    expect(goodUpdate.status).toBe(200);
    expect(((await goodUpdate.json()) as { data: GroupDto }).data.name).toBe(
      "Goa Villa Squad",
    );

    // 6. Archive blocks adding placeholder members (409 GROUP_ARCHIVED); unarchive restores
    const archiveRes = await apiReq(`/api/v1/groups/${groupId}/archive`, "POST", {
        cookie: owner.cookie,
        body: { archived: true },
      });
    expect(archiveRes.status).toBe(200);
    expect(((await archiveRes.json()) as { data: GroupDto }).data.status).toBe(
      "archived",
    );

    const addWhenArchived = await apiReq(`/api/v1/groups/${groupId}/members`, "POST", {
        cookie: owner.cookie,
        body: { name: "Latecomer" },
      });
    expect(addWhenArchived.status).toBe(409);

    const unarchiveRes = await apiReq(`/api/v1/groups/${groupId}/archive`, "POST", {
        cookie: owner.cookie,
        body: { archived: false },
      });
    expect(unarchiveRes.status).toBe(200);

    const addWhenActive = await apiReq(`/api/v1/groups/${groupId}/members`, "POST", {
        cookie: owner.cookie,
        body: { name: "Karan" },
      });
    expect(addWhenActive.status).toBe(201);
    const addedKaran = ((await addWhenActive.json()) as { data: GroupMemberDto }).data;
    expect(addedKaran.isPlaceholder).toBe(true);
    expect(addedKaran.displayName).toBe("Karan");

    // 7. Batched group sync endpoints return full snapshots & respect non-member 404 privacy
    const allSyncRes = await apiReq("/api/v1/groups/sync", "GET", {
      cookie: owner.cookie,
    });
    expect(allSyncRes.status).toBe(200);
    const allSyncData = ((await allSyncRes.json()) as {
      data: Array<{
        group: GroupDto;
        members: GroupMemberDto[];
        balances: { groupTotalPaise: number; settlementPlan: unknown[] };
        expenses: unknown[];
        settlements: unknown[];
        invites: unknown[];
        activities: unknown[];
      }>;
    }).data;
    expect(allSyncData).toHaveLength(1);
    expect(allSyncData[0]!.group.id).toBe(groupId);
    expect(allSyncData[0]!.members).toHaveLength(4);
    expect(allSyncData[0]!.activities.length).toBeGreaterThan(0);

    const singleSyncRes = await apiReq(`/api/v1/groups/${groupId}/sync`, "GET", {
      cookie: owner.cookie,
    });
    expect(singleSyncRes.status).toBe(200);

    const outSync = await apiReq(`/api/v1/groups/${groupId}/sync`, "GET", {
      cookie: outsider.cookie,
    });
    expect(outSync.status).toBe(404);
  });

  it("enforces role hierarchy, MEMBER_HAS_BALANCE protection, atomic ownership transfer, leave, and soft delete", async () => {
    const owner = await registerAndSignInUser({
      name: "Priya",
      email: "priya.m3@example.com",
    });
    const alice = await registerAndSignInUser({
      name: "Alice",
      email: "alice.m3@example.com",
    });
    const bob = await registerAndSignInUser({
      name: "Bob",
      email: "bob.m3@example.com",
    });

    const createRes = await apiReq("/api/v1/groups", "POST", {
        cookie: owner.cookie,
        body: {
          name: "Flat 402 Expenses",
          type: "home",
          placeholderMemberNames: ["Guest"],
        },
      });
    const detail = ((await createRes.json()) as { data: GroupDetailDto }).data;
    const groupId = detail.group.id;
    const groupObjId = new ObjectId(groupId);
    const ownerMemberId = detail.callerMember.id;
    const guestId = detail.members.find((m) => m.isPlaceholder)!.id;

    // Attach Alice & Bob as registered active members (pre-M6 invite setup)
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

    // 1. Regular member cannot update group, archive, delete, add member, or change role
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}`, "PATCH", {
            cookie: alice.cookie,
            body: { name: "No Permission" },
          })
      ).status,
    ).toBe(403);

    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/members`, "POST", {
            cookie: alice.cookie,
            body: { name: "Unauthorized" },
          })
      ).status,
    ).toBe(403);

    // 2. Owner promotes Alice -> admin (and notification queued for Alice, not owner)
    const promoteAlice = await apiReq(
        `/api/v1/groups/${groupId}/members/${aliceMemberId.toHexString()}`,
        "PATCH",
        {
          cookie: owner.cookie,
          body: { role: "admin" },
        },);
    expect(promoteAlice.status).toBe(200);
    expect(((await promoteAlice.json()) as { data: GroupMemberDto }).data.role).toBe(
      "admin",
    );

    const aliceNotifs = await harness.db
      .collection("notifications")
      .find({ userId: new ObjectId(alice.userId) })
      .toArray();
    expect(aliceNotifs.some((n) => n.type === "member_role_changed")).toBe(true);

    // Role cannot be changed directly to "owner" via PATCH
    const badRoleOwner = await apiReq(
        `/api/v1/groups/${groupId}/members/${bobMemberId.toHexString()}`,
        "PATCH",
        {
          cookie: owner.cookie,
          body: { role: "owner" },
        },);
    expect(badRoleOwner.status).toBe(400);

    // 3. Admin (Alice) cannot delete group or transfer ownership or remove owner (403)
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}`, "DELETE", {
            cookie: alice.cookie,
          })
      ).status,
    ).toBe(403);

    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/members/${ownerMemberId}`, "DELETE", {
            cookie: alice.cookie,
          })
      ).status,
    ).toBe(403);

    // 4. Insert live expense creating non-zero net balance (+50000 for owner, -50000 for Bob)
    await harness.db.collection("expenses").insertOne({
      _id: new ObjectId(),
      groupId: groupObjId,
      title: "Internet bill",
      totalPaise: 50000,
      splitType: "exact",
      categoryId: new ObjectId(),
      expenseDate: "2026-12-11",
      note: "",
      createdById: new ObjectId(owner.userId),
      version: 1,
      idempotencyKey: "exp-m3-test-1",
      payers: [{ memberId: new ObjectId(ownerMemberId), paidPaise: 50000 }],
      splits: [{ memberId: bobMemberId, owedPaise: 50000 }],
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    });

    // Bob cannot be removed OR leave while net balance is -50000 (409 MEMBER_HAS_BALANCE)
    const removeBobBlocked = await apiReq(
        `/api/v1/groups/${groupId}/members/${bobMemberId.toHexString()}`,
        "DELETE",
        { cookie: alice.cookie },);
    expect(removeBobBlocked.status).toBe(409);
    const blockedBody = (await removeBobBlocked.json()) as {
      error: { code: string };
    };
    expect(blockedBody.error.code).toBe("MEMBER_HAS_BALANCE");

    const leaveBobBlocked = await apiReq(`/api/v1/groups/${groupId}/leave`, "POST", {
        cookie: bob.cookie,
      });
    expect(leaveBobBlocked.status).toBe(409);

    // Add offsetting settlement -> Bob's balance returns to 0 -> Bob can leave cleanly!
    await harness.db.collection("settlements").insertOne({
      _id: new ObjectId(),
      groupId: groupObjId,
      fromMemberId: bobMemberId,
      toMemberId: new ObjectId(ownerMemberId),
      amountPaise: 50000,
      note: "Cleared",
      settledOn: "2026-12-11",
      createdById: new ObjectId(bob.userId),
      idempotencyKey: "stl-m3-test-1",
      createdAt: new Date(),
      deletedAt: null,
    });

    const leaveBobOk = await apiReq(`/api/v1/groups/${groupId}/leave`, "POST", {
        cookie: bob.cookie,
      });
    expect(leaveBobOk.status).toBe(200);

    // Bob is now non-member -> gets 404 on group detail
    const bobAfterLeave = await apiReq(`/api/v1/groups/${groupId}`, "GET", { cookie: bob.cookie });
    expect(bobAfterLeave.status).toBe(404);

    // 5. Owner cannot leave directly (403); cannot transfer ownership to placeholder (400)
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/leave`, "POST", {
            cookie: owner.cookie,
          })
      ).status,
    ).toBe(403);

    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/transfer-ownership`, "POST", {
            cookie: owner.cookie,
            body: { toMemberId: guestId },
          })
      ).status,
    ).toBe(400);

    // 6. Transfer ownership to Alice atomically (maintains gm_single_active_owner)
    const transferRes = await apiReq(`/api/v1/groups/${groupId}/transfer-ownership`, "POST", {
        cookie: owner.cookie,
        body: { toMemberId: aliceMemberId.toHexString() },
      });
    expect(transferRes.status).toBe(200);
    const transferData = (await transferRes.json()) as {
      data: { ownerMember: GroupMemberDto };
    };
    expect(transferData.data.ownerMember.id).toBe(aliceMemberId.toHexString());
    expect(transferData.data.ownerMember.role).toBe("owner");

    // Previous owner (now admin) can leave cleanly since net balance is 0
    const prevOwnerLeave = await apiReq(`/api/v1/groups/${groupId}/leave`, "POST", {
        cookie: owner.cookie,
      });
    expect(prevOwnerLeave.status).toBe(200);

    // 7. New owner (Alice) removes zero-balance Guest placeholder, then deletes group
    const removeGuest = await apiReq(`/api/v1/groups/${groupId}/members/${guestId}`, "DELETE", {
        cookie: alice.cookie,
      });
    expect(removeGuest.status).toBe(200);

    const delRes = await apiReq(`/api/v1/groups/${groupId}`, "DELETE", {
        cookie: alice.cookie,
      });
    expect(delRes.status).toBe(200);

    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}`, "GET", { cookie: alice.cookie })
      ).status,
    ).toBe(404);
  });

  it("allows owner to remove any member (even admins or unsettled balances), cancels pending settlements, and deletes group with unsettled ledger", async () => {
    const owner = await registerAndSignInUser({
      name: "Owner User",
      email: "owner.remove.m3@example.com",
    });
    const admin = await registerAndSignInUser({
      name: "Admin User",
      email: "admin.remove.m3@example.com",
    });
    const debtor = await registerAndSignInUser({
      name: "Debtor User",
      email: "debtor.remove.m3@example.com",
    });

    const createRes = await apiReq("/api/v1/groups", "POST", {
      cookie: owner.cookie,
      body: {
        name: "Owner Authority Group",
        type: "trip",
        memberUserIds: [admin.userId, debtor.userId],
      },
    });
    expect(createRes.status).toBe(201);
    const detail = ((await createRes.json()) as { data: GroupDetailDto }).data;
    const groupId = detail.group.id;
    const ownerMember = detail.members.find((m) => m.userId === owner.userId)!;
    const adminMember = detail.members.find((m) => m.userId === admin.userId)!;
    const debtorMember = detail.members.find((m) => m.userId === debtor.userId)!;

    // Promote admin user to admin
    const promoRes = await apiReq(
      `/api/v1/groups/${groupId}/members/${adminMember.id}`,
      "PATCH",
      { cookie: owner.cookie, body: { role: "admin" } },
    );
    expect(promoRes.status).toBe(200);

    const catRes = await apiReq("/api/v1/categories", "GET", {
      cookie: owner.cookie,
    });
    expect(catRes.status).toBe(200);
    const categories = (
      (await catRes.json()) as { data: Array<{ id: string; kind: string }> }
    ).data;
    const expenseCatId = categories.find((c) => c.kind === "expense")!.id;

    // Owner pays ₹1,000 split equally between Owner & Debtor -> Debtor owes ₹500 (50000 paise)
    const expRes = await apiReq(`/api/v1/groups/${groupId}/expenses`, "POST", {
      cookie: owner.cookie,
      headers: { "Idempotency-Key": "owner-auth-exp-1" },
      body: {
        title: "Hotel Room",
        totalPaise: 100000,
        splitType: "equal",
        categoryId: expenseCatId,
        expenseDate: "2026-12-14",
        payers: [{ memberId: ownerMember.id, paidPaise: 100000 }],
        splits: [
          { memberId: ownerMember.id },
          { memberId: debtorMember.id },
        ],
      },
    });
    expect(expRes.status).toBe(201);

    // Debtor submits a pending settlement request to Owner
    const stlRes = await apiReq(`/api/v1/groups/${groupId}/settlements`, "POST", {
      cookie: debtor.cookie,
      headers: { "Idempotency-Key": "owner-auth-stl-1" },
      body: {
        fromMemberId: debtorMember.id,
        toMemberId: ownerMember.id,
        amountPaise: 50000,
        settledOn: "2026-12-14",
      },
    });
    expect(stlRes.status).toBe(201);
    const pendingSettlement = ((await stlRes.json()) as { data: { id: string } }).data;

    // Admin is STILL blocked from removing Debtor while Debtor has an unsettled balance (409)
    const adminRemoveBlocked = await apiReq(
      `/api/v1/groups/${groupId}/members/${debtorMember.id}`,
      "DELETE",
      { cookie: admin.cookie },
    );
    expect(adminRemoveBlocked.status).toBe(409);

    // Owner CAN remove Debtor directly despite -₹500 unsettled balance and pending settlement
    const ownerRemoveDebtor = await apiReq(
      `/api/v1/groups/${groupId}/members/${debtorMember.id}`,
      "DELETE",
      { cookie: owner.cookie },
    );
    expect(ownerRemoveDebtor.status).toBe(200);

    // Debtor loses access (404) & received member_removed notification
    expect(
      (await apiReq(`/api/v1/groups/${groupId}`, "GET", { cookie: debtor.cookie }))
        .status,
    ).toBe(404);
    const debtorNotifDoc = await harness.db
      .collection("notifications")
      .findOne({ userId: new ObjectId(debtor.userId), type: "member_removed" });
    expect(debtorNotifDoc).not.toBeNull();

    // Pending settlement involving removed Debtor was cancelled/rejected & notification marked responded
    const cancelledStlDoc = await harness.db
      .collection("settlements")
      .findOne({ _id: new ObjectId(pendingSettlement.id) });
    expect(cancelledStlDoc?.status).toBe("rejected");
    const reqNotifDoc = await harness.db
      .collection("notifications")
      .findOne({
        entityId: new ObjectId(pendingSettlement.id),
        type: "settlement_request",
      });
    expect(reqNotifDoc?.metadata?.status).toBe("rejected");

    // Owner CAN also remove an Admin directly
    const ownerRemoveAdmin = await apiReq(
      `/api/v1/groups/${groupId}/members/${adminMember.id}`,
      "DELETE",
      { cookie: owner.cookie },
    );
    expect(ownerRemoveAdmin.status).toBe(200);
    expect(
      (await apiReq(`/api/v1/groups/${groupId}`, "GET", { cookie: admin.cookie }))
        .status,
    ).toBe(404);

    // Create a second group with unsettled balance & pending settlement -> Owner deletes group directly
    const g2Res = await apiReq("/api/v1/groups", "POST", {
      cookie: owner.cookie,
      body: {
        name: "Temp Dinner Group",
        type: "event",
        memberUserIds: [admin.userId],
      },
    });
    const g2 = ((await g2Res.json()) as { data: GroupDetailDto }).data;
    const g2Owner = g2.members.find((m) => m.userId === owner.userId)!;
    const g2Admin = g2.members.find((m) => m.userId === admin.userId)!;

    const g2ExpRes = await apiReq(`/api/v1/groups/${g2.group.id}/expenses`, "POST", {
      cookie: owner.cookie,
      headers: { "Idempotency-Key": "g2-exp-1" },
      body: {
        title: "Pizza",
        totalPaise: 60000,
        splitType: "equal",
        categoryId: expenseCatId,
        expenseDate: "2026-12-14",
        payers: [{ memberId: g2Owner.id, paidPaise: 60000 }],
        splits: [{ memberId: g2Owner.id }, { memberId: g2Admin.id }],
      },
    });
    expect(g2ExpRes.status).toBe(201);
    const g2StlRes = await apiReq(`/api/v1/groups/${g2.group.id}/settlements`, "POST", {
      cookie: admin.cookie,
      headers: { "Idempotency-Key": "g2-stl-1" },
      body: {
        fromMemberId: g2Admin.id,
        toMemberId: g2Owner.id,
        amountPaise: 30000,
        settledOn: "2026-12-14",
      },
    });
    expect(g2StlRes.status).toBe(201);
    const g2Stl = ((await g2StlRes.json()) as { data: { id: string } }).data;

    // Non-owner cannot delete the group
    expect(
      (await apiReq(`/api/v1/groups/${g2.group.id}`, "DELETE", { cookie: admin.cookie }))
        .status,
    ).toBe(403);

    // Owner deletes the group even with unsettled balance & pending settlement
    const delG2 = await apiReq(`/api/v1/groups/${g2.group.id}`, "DELETE", {
      cookie: owner.cookie,
    });
    expect(delG2.status).toBe(200);
    expect(
      (await apiReq(`/api/v1/groups/${g2.group.id}`, "GET", { cookie: owner.cookie }))
        .status,
    ).toBe(404);
    const adminDeletedViewRes = await apiReq(
      `/api/v1/groups/${g2.group.id}`,
      "GET",
      { cookie: admin.cookie },
    );
    expect(adminDeletedViewRes.status).toBe(200);
    const adminDeletedView = (
      (await adminDeletedViewRes.json()) as { data: GroupDetailDto }
    ).data;
    expect(adminDeletedView.group.status).toBe("deleted");
    expect(adminDeletedView.group.deletedByName).toBe("Owner User");
    expect(
      (
        await apiReq(`/api/v1/groups/${g2.group.id}/expenses`, "POST", {
          cookie: admin.cookie,
          headers: { "Idempotency-Key": "g2-post-del-exp" },
          body: {
            title: "Blocked after delete",
            totalPaise: 10000,
            splitType: "equal",
            categoryId: expenseCatId,
            expenseDate: "2026-12-14",
            payers: [{ memberId: g2Admin.id, paidPaise: 10000 }],
            splits: [{ memberId: g2Owner.id }, { memberId: g2Admin.id }],
          },
        })
      ).status,
    ).toBe(410);
    expect(
      (
        await apiReq(`/api/v1/groups/${g2.group.id}/leave`, "POST", {
          cookie: admin.cookie,
        })
      ).status,
    ).toBe(200);
    expect(
      (await apiReq(`/api/v1/groups/${g2.group.id}`, "GET", { cookie: admin.cookie }))
        .status,
    ).toBe(404);

    // All notifications belonging to the deleted group (expenses, settlements, reminders) are deleted too
    const g2NotifCount = await harness.db.collection("notifications").countDocuments({
      $or: [
        { groupId: new ObjectId(g2.group.id) },
        { "metadata.groupId": g2.group.id },
        { "metadata.removedFromGroupId": g2.group.id },
      ],
    });
    expect(g2NotifCount).toBe(0);

    // Owner's pending settlement notification for g2 is no longer listed via API either
    const ownerNotifsRes = await apiReq("/api/v1/notifications", "GET", {
      cookie: owner.cookie,
    });
    const ownerNotifs = (
      (await ownerNotifsRes.json()) as {
        data: { items: Array<{ entityId: string | null; groupId: string | null }> };
      }
    ).data.items;
    expect(
      ownerNotifs.some(
        (n) => n.groupId === g2.group.id || n.entityId === g2Stl.id,
      ),
    ).toBe(false);
  });

  it("supports 1-to-1 direct splits with thread reuse, phone lookup, expense & settlement flow, and multi-member guards", async () => {
    const alice = await registerAndSignInUser({
      name: "Alice Verma",
      email: "alice.direct@example.com",
      phone: "9898980001",
    });
    const bob = await registerAndSignInUser({
      name: "Bob Singh",
      email: "bob.direct@example.com",
      phone: "9898980002",
    });
    const charlie = await registerAndSignInUser({
      name: "Charlie Roy",
      email: "charlie.direct@example.com",
      phone: "9898980003",
    });

    // 1. Alice searches Bob by phone number and creates a 1-to-1 direct split
    const searchRes = await apiReq(
      "/api/v1/users/search?phone=9898980002",
      "GET",
      { cookie: alice.cookie },
    );
    expect(searchRes.status).toBe(200);
    const searchData = (
      (await searchRes.json()) as { data: { found: boolean; user: { id: string } } }
    ).data;
    expect(searchData.found).toBe(true);
    expect(searchData.user.id).toBe(bob.userId);

    const directRes = await apiReq("/api/v1/groups", "POST", {
      cookie: alice.cookie,
      body: {
        kind: "direct",
        memberUserIds: [bob.userId],
      },
    });
    expect(directRes.status).toBe(201);
    const directDetail = ((await directRes.json()) as { data: GroupDetailDto }).data;
    expect(directDetail.group.kind).toBe("direct");
    expect(directDetail.members).toHaveLength(2);

    const directId = directDetail.group.id;

    // 2. Starting another direct split between the same pair (from Bob's side) reuses the exact same thread
    const reuseRes = await apiReq("/api/v1/groups", "POST", {
      cookie: bob.cookie,
      body: {
        kind: "direct",
        memberUserIds: [alice.userId],
      },
    });
    expect(reuseRes.status).toBe(201);
    const reused = ((await reuseRes.json()) as { data: GroupDetailDto }).data;
    expect(reused.group.id).toBe(directId);

    // 3. Multi-person actions are blocked on direct splits
    expect(
      (
        await apiReq(`/api/v1/groups/${directId}/members`, "POST", {
          cookie: alice.cookie,
          body: { userId: charlie.userId },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await apiReq(`/api/v1/groups/${directId}/invites`, "POST", {
          cookie: alice.cookie,
          body: { expiryDays: 7 },
        })
      ).status,
    ).toBe(400);

    // 4. Create a normal multi-person group as well so filtering by kind & q works
    const multiGroupRes = await apiReq("/api/v1/groups", "POST", {
      cookie: alice.cookie,
      body: {
        name: "Flatmates 402",
        type: "home",
        memberUserIds: [bob.userId, charlie.userId],
      },
    });
    expect(multiGroupRes.status).toBe(201);

    // 5. Bob adds an expense in the 1-to-1 split -> listGroups reflects latestExpenseTitle & balance
    const catsRes = await apiReq("/api/v1/categories", "GET", {
      cookie: alice.cookie,
    });
    const catsData = (await catsRes.json()) as {
      data: Array<{ id: string; kind: string }>;
    };
    const expenseCatId = catsData.data.find((c) => c.kind === "expense")!.id;

    const aliceMember = directDetail.members.find((m) => m.userId === alice.userId)!;
    const bobMember = directDetail.members.find((m) => m.userId === bob.userId)!;

    const expRes = await apiReq(`/api/v1/groups/${directId}/expenses`, "POST", {
      cookie: bob.cookie,
      headers: { "Idempotency-Key": "direct-exp-1" },
      body: {
        title: "Dinner at Spice Route",
        totalPaise: 120000,
        splitType: "equal",
        categoryId: expenseCatId,
        expenseDate: "2026-12-17",
        payers: [{ memberId: bobMember.id, paidPaise: 120000 }],
        splits: [{ memberId: bobMember.id }, { memberId: aliceMember.id }],
      },
    });
    expect(expRes.status).toBe(201);
    const createdExpId = (
      (await expRes.json()) as { data: GroupExpenseDto }
    ).data.id;

    const directOnlyListRes = await apiReq("/api/v1/groups?kind=direct", "GET", {
      cookie: alice.cookie,
    });
    expect(directOnlyListRes.status).toBe(200);
    const directOnly = (
      (await directOnlyListRes.json()) as { data: GroupListItemDto[] }
    ).data;
    expect(directOnly).toHaveLength(1);
    expect(directOnly[0]?.latestExpenseTitle).toBe("Dinner at Spice Route");
    expect(directOnly[0]?.totalSpentPaise).toBe(120000);
    expect(directOnly[0]?.callerNetPaise).toBe(-60000);
    expect(directOnly[0]?.latestActivityAt).toBeTruthy();

    const searchByExpenseRes = await apiReq(
      "/api/v1/groups?q=Spice%20Route",
      "GET",
      { cookie: alice.cookie },
    );
    const byExpense = (
      (await searchByExpenseRes.json()) as { data: GroupListItemDto[] }
    ).data;
    expect(byExpense.map((g) => g.group.id)).toEqual([directId]);

    const groupsOnlyRes = await apiReq("/api/v1/groups?kind=group", "GET", {
      cookie: alice.cookie,
    });
    const groupsOnly = (
      (await groupsOnlyRes.json()) as { data: GroupListItemDto[] }
    ).data;
    expect(groupsOnly).toHaveLength(1);
    expect(groupsOnly[0]?.group.name).toBe("Flatmates 402");

    // 6. Alice sends settlement request and Bob confirms -> balances settle to 0
    const stlRes = await apiReq(`/api/v1/groups/${directId}/settlements`, "POST", {
      cookie: alice.cookie,
      headers: { "Idempotency-Key": "direct-stl-1" },
      body: {
        fromMemberId: aliceMember.id,
        toMemberId: bobMember.id,
        amountPaise: 60000,
        settledOn: "2026-12-17",
      },
    });
    expect(stlRes.status).toBe(201);
    const stlId = ((await stlRes.json()) as { data: { id: string } }).data.id;

    const confirmRes = await apiReq(
      `/api/v1/groups/${directId}/settlements/${stlId}/confirm`,
      "POST",
      { cookie: bob.cookie },
    );
    expect(confirmRes.status).toBe(200);

    const settledListRes = await apiReq("/api/v1/groups?kind=direct", "GET", {
      cookie: alice.cookie,
    });
    const settledList = (
      (await settledListRes.json()) as { data: GroupListItemDto[] }
    ).data;
    expect(settledList[0]?.callerNetPaise).toBe(0);

    // 7. Any 2-user named group is classified as One-to-One (?kind=direct)
    const twoUserGroupRes = await apiReq("/api/v1/groups", "POST", {
      cookie: alice.cookie,
      body: {
        name: "Weekend Duo",
        type: "trip",
        memberUserIds: [bob.userId],
      },
    });
    expect(twoUserGroupRes.status).toBe(201);

    const directAfterTwoUserRes = await apiReq(
      "/api/v1/groups?kind=direct",
      "GET",
      { cookie: alice.cookie },
    );
    const directAfterTwoUser = (
      (await directAfterTwoUserRes.json()) as { data: GroupListItemDto[] }
    ).data;
    expect(directAfterTwoUser.map((g) => g.group.name)).toContain("Weekend Duo");
    expect(directAfterTwoUser).toHaveLength(2);

    const groupsAfterTwoUserRes = await apiReq(
      "/api/v1/groups?kind=group",
      "GET",
      { cookie: alice.cookie },
    );
    const groupsAfterTwoUser = (
      (await groupsAfterTwoUserRes.json()) as { data: GroupListItemDto[] }
    ).data;
    expect(groupsAfterTwoUser.map((g) => g.group.name)).toEqual(["Flatmates 402"]);

    // 8. Only the creator who added an expense can edit it in a 1-to-1 split too, and full edit history is tracked
    expect(
      (
        await apiReq(
          `/api/v1/groups/${directId}/expenses/${createdExpId}`,
          "PATCH",
          {
            cookie: alice.cookie,
            body: {
              expectedVersion: 1,
              title: "Unauthorized peer edit",
            },
          },
        )
      ).status,
    ).toBe(403);

    const edit1Res = await apiReq(
      `/api/v1/groups/${directId}/expenses/${createdExpId}`,
      "PATCH",
      {
        cookie: bob.cookie,
        body: {
          expectedVersion: 1,
          title: "Dinner + Coffee",
          totalPaise: 140000,
          payers: [{ memberId: bobMember.id, paidPaise: 140000 }],
          splits: [{ memberId: bobMember.id }, { memberId: aliceMember.id }],
        },
      },
    );
    expect(edit1Res.status).toBe(200);
    const edited1 = ((await edit1Res.json()) as { data: GroupExpenseDto }).data;
    expect(edited1.version).toBe(2);
    expect(edited1.editCount).toBe(1);
    expect(edited1.editHistory).toHaveLength(1);
    expect(edited1.editHistory[0]?.editedByName).toBe("Bob Singh");
    expect(edited1.editHistory[0]?.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: "title",
          label: "Title",
          fromValue: "Dinner at Spice Route",
          toValue: "Dinner + Coffee",
        }),
        expect.objectContaining({
          field: "totalPaise",
          label: "Amount",
          fromValue: "₹1,200.00",
          toValue: "₹1,400.00",
        }),
      ]),
    );

    const edit2Res = await apiReq(
      `/api/v1/groups/${directId}/expenses/${createdExpId}`,
      "PATCH",
      {
        cookie: bob.cookie,
        body: {
          expectedVersion: 2,
          note: "Split adjusted after coffee",
        },
      },
    );
    expect(edit2Res.status).toBe(200);
    const edited2 = ((await edit2Res.json()) as { data: GroupExpenseDto }).data;
    expect(edited2.editCount).toBe(2);
    expect(edited2.editHistory).toHaveLength(2);
  });
});
