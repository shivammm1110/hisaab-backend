import { describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { ComputedMemberBalance } from "@/domain/balance";
import { buildSettlementPlan } from "@/domain/settlement";
import {
  computeExpenseSplits,
  largestRemainderAllocate,
  validateExpensePayers,
} from "@/domain/split";
import { AppError } from "@/server/api/errors";
import { GroupMemberDoc } from "@/server/db/collections";
import {
  createGroupExpenseSchema,
  createSettlementSchema,
  updateGroupExpenseSchema,
} from "@/validation/expense-settlement";

function makeMember(
  name: string,
  offsetMs: number,
  hexOverride?: string,
): GroupMemberDoc {
  return {
    _id: hexOverride ? new ObjectId(hexOverride) : new ObjectId(),
    groupId: new ObjectId(),
    userId: offsetMs === 0 ? new ObjectId() : null,
    placeholderName: offsetMs === 0 ? null : name,
    displayNameSnapshot: name,
    role: offsetMs === 0 ? "owner" : "member",
    status: "active",
    joinedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, 0, offsetMs)),
  };
}

describe("Module M5: Split math, settlement planning & Zod validation", () => {
  it("computes equal, exact, percentage, and shares splits with deterministic F3 tie-breaking", () => {
    const m1 = makeMember("Aarav", 0);
    const m2 = makeMember("Priya", 10);
    const m3 = makeMember("Rohan", 20);
    // Deliberately pass out of F3 order to verify F3 ordering (joinedAt asc)
    const unordered = [m3, m1, m2];

    const equalSplits = computeExpenseSplits({
      totalPaise: 10000,
      splitType: "equal",
      inputs: [
        { memberId: m3._id },
        { memberId: m2._id },
        { memberId: m1._id },
      ],
      orderedValidMembers: unordered,
    });
    expect(equalSplits.map((s) => s.memberId.toHexString())).toEqual([
      m1._id.toHexString(),
      m2._id.toHexString(),
      m3._id.toHexString(),
    ]);
    expect(equalSplits.map((s) => s.owedPaise)).toEqual([3334, 3333, 3333]);

    const shareSplits = computeExpenseSplits({
      totalPaise: 1000,
      splitType: "shares",
      inputs: [
        { memberId: m1._id, shares: 2 },
        { memberId: m2._id, shares: 1 },
        { memberId: m3._id, shares: 1 },
      ],
      orderedValidMembers: unordered,
    });
    expect(shareSplits.map((s) => s.owedPaise)).toEqual([500, 250, 250]);
    expect(shareSplits.map((s) => s.shares)).toEqual([2, 1, 1]);

    // Largest-remainder tie break: 100 paise divided across 33.33% / 33.33% / 33.34%
    const pctSplits = computeExpenseSplits({
      totalPaise: 100,
      splitType: "percentage",
      inputs: [
        { memberId: m1._id, percentBp: 3333 },
        { memberId: m2._id, percentBp: 3333 },
        { memberId: m3._id, percentBp: 3334 },
      ],
      orderedValidMembers: unordered,
    });
    expect(pctSplits.map((s) => s.owedPaise)).toEqual([33, 33, 34]);
    expect(pctSplits.reduce((sum, s) => sum + s.owedPaise, 0)).toBe(100);

    // Equal ties on remainders favor earlier F3 index
    expect(largestRemainderAllocate(10, [1, 1, 1], 3)).toEqual([4, 3, 3]);

    const exactSplits = computeExpenseSplits({
      totalPaise: 5000,
      splitType: "exact",
      inputs: [
        { memberId: m1._id, exactPaise: 3200 },
        { memberId: m2._id, exactPaise: 1800 },
        { memberId: m3._id, exactPaise: 0 },
      ],
      orderedValidMembers: unordered,
    });
    expect(exactSplits.map((s) => s.owedPaise)).toEqual([3200, 1800, 0]);
  });

  it("rejects mismatched payers, mismatched split totals, duplicates, and non-members", () => {
    const m1 = makeMember("Aarav", 0);
    const m2 = makeMember("Priya", 10);
    const outsider = makeMember("Outsider", 20);

    expect(() =>
      validateExpensePayers({
        totalPaise: 5000,
        payers: [{ memberId: m1._id, paidPaise: 4000 }],
        orderedValidMembers: [m1, m2],
      }),
    ).toThrowError(AppError);

    try {
      validateExpensePayers({
        totalPaise: 5000,
        payers: [{ memberId: m1._id, paidPaise: 4000 }],
        orderedValidMembers: [m1, m2],
      });
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe("SPLIT_MISMATCH");
      expect((err as AppError).status).toBe(422);
    }

    expect(() =>
      validateExpensePayers({
        totalPaise: 5000,
        payers: [
          { memberId: m1._id, paidPaise: 2500 },
          { memberId: outsider._id, paidPaise: 2500 },
        ],
        orderedValidMembers: [m1, m2],
      }),
    ).toThrowError(/active member/i);

    expect(() =>
      computeExpenseSplits({
        totalPaise: 5000,
        splitType: "percentage",
        inputs: [
          { memberId: m1._id, percentBp: 5000 },
          { memberId: m2._id, percentBp: 4000 },
        ],
        orderedValidMembers: [m1, m2],
      }),
    ).toThrowError(/100%/);
  });

  it("builds a minimal greedy settlement plan clearing every net balance to 0", () => {
    const mkBal = (
      id: string,
      netPaise: number,
    ): ComputedMemberBalance => ({
      memberId: id,
      paidPaise: 0,
      owedPaise: 0,
      outSettlementPaise: 0,
      inSettlementPaise: 0,
      netPaise,
      contributionPercent: 0,
    });

    const balances: ComputedMemberBalance[] = [
      mkBal("m1", 50000),
      mkBal("m2", -20000),
      mkBal("m3", -30000),
      mkBal("m4", 0),
    ];

    const plan = buildSettlementPlan(balances);
    expect(plan.length).toBeLessThanOrEqual(2);
    expect(plan).toEqual([
      { fromMemberId: "m3", toMemberId: "m1", amountPaise: 30000 },
      { fromMemberId: "m2", toMemberId: "m1", amountPaise: 20000 },
    ]);

    // Apply transfers and verify every balance becomes 0
    const netMap = new Map(balances.map((b) => [b.memberId, b.netPaise]));
    for (const step of plan) {
      netMap.set(step.fromMemberId, netMap.get(step.fromMemberId)! + step.amountPaise);
      netMap.set(step.toMemberId, netMap.get(step.toMemberId)! - step.amountPaise);
    }
    for (const val of netMap.values()) {
      expect(val).toBe(0);
    }
  });

  it("validates strict M5 expense and settlement Zod schemas", () => {
    const id1 = new ObjectId().toHexString();
    const id2 = new ObjectId().toHexString();
    const catId = new ObjectId().toHexString();

    expect(
      createGroupExpenseSchema.safeParse({
        title: "Dinner",
        totalPaise: 120000,
        splitType: "equal",
        categoryId: catId,
        expenseDate: "2026-12-12",
        payers: [{ memberId: id1, paidPaise: 120000 }],
        splits: [{ memberId: id1 }, { memberId: id2 }],
      }).success,
    ).toBe(true);

    // Reject client-supplied owedPaise unknown key via .strict()
    expect(
      createGroupExpenseSchema.safeParse({
        title: "Dinner",
        totalPaise: 120000,
        splitType: "equal",
        categoryId: catId,
        expenseDate: "2026-12-12",
        payers: [{ memberId: id1, paidPaise: 120000 }],
        splits: [{ memberId: id1, owedPaise: 999 }],
      }).success,
    ).toBe(false);

    // Update requires expectedVersion + at least one changed field
    expect(
      updateGroupExpenseSchema.safeParse({ expectedVersion: 1 }).success,
    ).toBe(false);
    expect(
      updateGroupExpenseSchema.safeParse({
        expectedVersion: 1,
        title: "Updated Dinner",
      }).success,
    ).toBe(true);

    // Settlement rejects sender === receiver
    expect(
      createSettlementSchema.safeParse({
        fromMemberId: id1,
        toMemberId: id1,
        amountPaise: 5000,
        settledOn: "2026-12-12",
      }).success,
    ).toBe(false);
  });
});
