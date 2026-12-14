import { describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import {
  computeGroupBalances,
  getMemberNetPaise,
  isSettlementCompleted,
} from "@/domain/balance";
import {
  ExpenseDoc,
  GroupMemberDoc,
  SettlementDoc,
} from "@/server/db/collections";
import {
  changeMemberRoleSchema,
  createGroupSchema,
  updateGroupSchema,
} from "@/validation/group";

function makeMember(name: string, idx: number): GroupMemberDoc {
  return {
    _id: new ObjectId(),
    groupId: new ObjectId(),
    userId: idx === 0 ? new ObjectId() : null,
    placeholderName: idx === 0 ? null : name,
    displayNameSnapshot: name,
    role: idx === 0 ? "owner" : "member",
    status: "active",
    joinedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, idx)),
  };
}

describe("Module M3: Group balance calculation & Zod validation", () => {
  it("computes multi-payer expenses + settlements with exact zero-sum invariant", () => {
    const m1 = makeMember("Aarav", 0);
    const m2 = makeMember("Priya", 1);
    const m3 = makeMember("Rohan", 2);
    const groupId = m1.groupId;

    const expenses: ExpenseDoc[] = [
      {
        _id: new ObjectId(),
        groupId,
        title: "Hotel Villa",
        totalPaise: 550000,
        splitType: "equal",
        categoryId: new ObjectId(),
        expenseDate: "2026-12-10",
        note: "",
        createdById: new ObjectId(),
        version: 1,
        idempotencyKey: "k1",
        payers: [
          { memberId: m1._id, paidPaise: 300000 },
          { memberId: m2._id, paidPaise: 250000 },
        ],
        splits: [
          { memberId: m1._id, owedPaise: 183334 },
          { memberId: m2._id, owedPaise: 183333 },
          { memberId: m3._id, owedPaise: 183333 },
        ],
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      },
      // Soft-deleted expense must be excluded
      {
        _id: new ObjectId(),
        groupId,
        title: "Deleted item",
        totalPaise: 100000,
        splitType: "equal",
        categoryId: new ObjectId(),
        expenseDate: "2026-12-10",
        note: "",
        createdById: new ObjectId(),
        version: 1,
        idempotencyKey: "k2",
        payers: [{ memberId: m1._id, paidPaise: 100000 }],
        splits: [{ memberId: m2._id, owedPaise: 100000 }],
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: new Date(),
      },
    ];

    const settlements: SettlementDoc[] = [
      {
        _id: new ObjectId(),
        groupId,
        fromMemberId: m3._id,
        toMemberId: m1._id,
        amountPaise: 100000,
        note: "Partial UPI",
        settledOn: "2026-12-11",
        createdById: new ObjectId(),
        idempotencyKey: "s1",
        createdAt: new Date(),
        deletedAt: null,
      },
    ];

    const summary = computeGroupBalances({
      members: [m3, m1, m2],
      expenses,
      settlements,
    });

    expect(summary.groupTotalPaise).toBe(550000);
    // m1: paid 300000 - owed 183334 - inSettlement 100000 = +16666
    expect(getMemberNetPaise(summary, m1._id.toHexString())).toBe(16666);
    // m2: paid 250000 - owed 183333 = +66667
    expect(getMemberNetPaise(summary, m2._id.toHexString())).toBe(66667);
    // m3: paid 0 - owed 183333 + outSettlement 100000 = -83333
    expect(getMemberNetPaise(summary, m3._id.toHexString())).toBe(-83333);

    const sumNet = summary.members.reduce((acc, m) => acc + m.netPaise, 0);
    expect(sumNet).toBe(0);
    expect(summary.outstandingPaise).toBe(16666 + 66667);
  });

  it("enforces strict group creation/update schemas and rejects invalid dates or extra keys", () => {
    expect(
      createGroupSchema.safeParse({
        name: "Goa Trip 2026",
        type: "trip",
        startsOn: "2026-12-20",
        endsOn: "2026-12-25",
        placeholderMemberNames: ["Vikram", "Neha"],
      }).success,
    ).toBe(true);

    expect(
      createGroupSchema.safeParse({
        name: "Invalid Dates",
        type: "trip",
        startsOn: "2026-12-25",
        endsOn: "2026-12-20",
      }).success,
    ).toBe(false);

    expect(
      createGroupSchema.safeParse({
        name: "Extra Key",
        type: "friends",
        createdById: new ObjectId().toHexString(),
      }).success,
    ).toBe(false);

    expect(updateGroupSchema.safeParse({}).success).toBe(false);
    expect(changeMemberRoleSchema.safeParse({ role: "admin" }).success).toBe(true);
    expect(changeMemberRoleSchema.safeParse({ role: "superadmin" }).success).toBe(false);
  });

  it("ignores pending and rejected settlements in balance computation while preserving legacy completed records", () => {
    const groupId = new ObjectId();
    const payerA = makeMember("PersonA", 1);
    const receiverB = makeMember("PersonB", 0);
    payerA.groupId = groupId;
    receiverB.groupId = groupId;

    const expenses: ExpenseDoc[] = [
      {
        _id: new ObjectId(),
        groupId,
        title: "Shared Stay",
        totalPaise: 200000,
        splitType: "equal",
        categoryId: new ObjectId(),
        expenseDate: "2026-12-10",
        note: "",
        createdById: receiverB._id,
        version: 1,
        idempotencyKey: "bal-exp-1",
        payers: [{ memberId: receiverB._id, paidPaise: 200000 }],
        splits: [
          { memberId: receiverB._id, owedPaise: 100000 },
          { memberId: payerA._id, owedPaise: 100000 },
        ],
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      },
    ];

    const pendingStl: SettlementDoc = {
      _id: new ObjectId(),
      groupId,
      fromMemberId: payerA._id,
      toMemberId: receiverB._id,
      amountPaise: 100000,
      note: "pending req",
      settledOn: "2026-12-11",
      status: "pending",
      createdById: receiverB._id,
      idempotencyKey: "stl-pending",
      createdAt: new Date(),
      deletedAt: null,
    };
    const rejectedStl: SettlementDoc = {
      ...pendingStl,
      _id: new ObjectId(),
      status: "rejected",
      idempotencyKey: "stl-rejected",
    };

    expect(isSettlementCompleted(pendingStl)).toBe(false);
    expect(isSettlementCompleted(rejectedStl)).toBe(false);

    const beforeConfirm = computeGroupBalances({
      members: [receiverB, payerA],
      expenses,
      settlements: [pendingStl, rejectedStl],
    });
    expect(beforeConfirm.outstandingPaise).toBe(100000);
    expect(getMemberNetPaise(beforeConfirm, payerA._id.toHexString())).toBe(-100000);
    expect(getMemberNetPaise(beforeConfirm, receiverB._id.toHexString())).toBe(100000);

    const confirmedStl: SettlementDoc = {
      ...pendingStl,
      _id: new ObjectId(),
      status: "completed",
      idempotencyKey: "stl-completed",
    };
    expect(isSettlementCompleted(confirmedStl)).toBe(true);

    const afterConfirm = computeGroupBalances({
      members: [receiverB, payerA],
      expenses,
      settlements: [rejectedStl, confirmedStl],
    });
    expect(afterConfirm.outstandingPaise).toBe(0);
    expect(getMemberNetPaise(afterConfirm, payerA._id.toHexString())).toBe(0);
    expect(getMemberNetPaise(afterConfirm, receiverB._id.toHexString())).toBe(0);
  });
});
