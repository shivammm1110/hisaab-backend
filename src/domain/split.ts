import { ObjectId } from "mongodb";
import { orderGroupMembersDeterministic } from "@/domain/balance";
import { assertValidPaise, formatInr, MAX_PAISE } from "@/domain/money";
import { AppError } from "@/server/api/errors";
import {
  ExpensePayerEmbedded,
  ExpenseSplitEmbedded,
  GroupMemberDoc,
  SplitType,
} from "@/server/db/collections";

export interface ExpensePayerInput {
  memberId: ObjectId;
  paidPaise: number;
}

export interface SplitParticipantInput {
  memberId: ObjectId;
  exactPaise?: number;
  percentBp?: number;
  shares?: number;
}

/**
 * Largest-remainder integer allocation. Guarantees sum(allocated) === totalPaise
 * with tie-breaking in deterministic F3 member order (earlier participant first).
 */
export function largestRemainderAllocate(
  totalPaise: number,
  weights: readonly number[],
  divisor: number,
): number[] {
  const n = weights.length;
  const floors = new Array<number>(n).fill(0);
  const remainders = new Array<number>(n).fill(0);
  let sumFloors = 0;

  for (let i = 0; i < n; i++) {
    const numerator = totalPaise * weights[i]!;
    const floorVal = Math.floor(numerator / divisor);
    floors[i] = floorVal;
    remainders[i] = numerator % divisor;
    sumFloors += floorVal;
  }

  const shortfall = totalPaise - sumFloors;
  if (shortfall > 0) {
    const indices = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
      const remCmp = remainders[b]! - remainders[a]!;
      if (remCmp !== 0) return remCmp;
      return a - b;
    });
    for (let k = 0; k < shortfall; k++) {
      floors[indices[k]!] = floors[indices[k]!]! + 1;
    }
  }

  return floors;
}

/**
 * Validates that payers are non-empty, unique valid members, strictly positive,
 * and sum exactly to totalPaise. Ordered deterministically by F3 member order.
 */
export function validateExpensePayers(params: {
  totalPaise: number;
  payers: readonly ExpensePayerInput[];
  orderedValidMembers: readonly GroupMemberDoc[];
}): ExpensePayerEmbedded[] {
  assertValidPaise(params.totalPaise, "totalPaise");

  if (params.payers.length === 0) {
    throw AppError.validation("Select at least one payer.", { field: "payers" });
  }

  const orderedMembers = orderGroupMembersDeterministic(
    params.orderedValidMembers,
  );
  const rankById = new Map<string, number>();
  orderedMembers.forEach((m, idx) => rankById.set(m._id.toHexString(), idx));

  const seen = new Set<string>();
  const normalized: ExpensePayerEmbedded[] = [];
  let sum = 0;

  for (const payer of params.payers) {
    const hex = payer.memberId.toHexString();
    if (!rankById.has(hex)) {
      throw AppError.validation(
        "Payer must be an active member of this group.",
        { field: "payers" },
      );
    }
    if (seen.has(hex)) {
      throw AppError.validation("Duplicate payer selected.", {
        field: "payers",
      });
    }
    seen.add(hex);

    assertValidPaise(payer.paidPaise, "payers");
    sum += payer.paidPaise;
    normalized.push({
      memberId: payer.memberId,
      paidPaise: payer.paidPaise,
    });
  }

  if (sum !== params.totalPaise) {
    throw AppError.splitMismatch(
      `Payer amounts (${formatInr(sum)}) must equal total (${formatInr(params.totalPaise)}).`,
    );
  }

  normalized.sort(
    (a, b) =>
      rankById.get(a.memberId.toHexString())! -
      rankById.get(b.memberId.toHexString())!,
  );

  return normalized;
}

/**
 * Computes normalized splits in deterministic F3 order on the server,
 * ignoring any client-supplied owedPaise totals.
 */
export function computeExpenseSplits(params: {
  totalPaise: number;
  splitType: SplitType;
  inputs: readonly SplitParticipantInput[];
  orderedValidMembers: readonly GroupMemberDoc[];
}): ExpenseSplitEmbedded[] {
  assertValidPaise(params.totalPaise, "totalPaise");

  if (params.inputs.length === 0) {
    throw AppError.validation("Select at least one participant.", {
      field: "splits",
    });
  }

  const inputById = new Map<string, SplitParticipantInput>();
  for (const input of params.inputs) {
    const hex = input.memberId.toHexString();
    if (inputById.has(hex)) {
      throw AppError.validation("Duplicate participant in split.", {
        field: "splits",
      });
    }
    inputById.set(hex, input);
  }

  const orderedParticipants: SplitParticipantInput[] = [];
  for (const member of orderGroupMembersDeterministic(
    params.orderedValidMembers,
  )) {
    const hex = member._id.toHexString();
    const match = inputById.get(hex);
    if (match) {
      orderedParticipants.push(match);
      inputById.delete(hex);
    }
  }

  if (inputById.size > 0) {
    throw AppError.validation(
      "All split participants must be active members of this group.",
      { field: "splits" },
    );
  }

  const n = orderedParticipants.length;

  switch (params.splitType) {
    case "equal": {
      const base = Math.floor(params.totalPaise / n);
      const remainder = params.totalPaise - base * n;
      return orderedParticipants.map((p, i) => ({
        memberId: p.memberId,
        owedPaise: base + (i < remainder ? 1 : 0),
      }));
    }

    case "exact": {
      let sum = 0;
      let hasPositive = false;
      const result: ExpenseSplitEmbedded[] = [];

      for (const p of orderedParticipants) {
        const exact = p.exactPaise ?? 0;
        if (!Number.isInteger(exact) || exact < 0 || exact > MAX_PAISE) {
          throw AppError.validation(
            `Exact split amount must be an integer between 0 and ${MAX_PAISE} paise.`,
            { field: "splits" },
          );
        }
        if (exact > 0) hasPositive = true;
        sum += exact;
        result.push({
          memberId: p.memberId,
          owedPaise: exact,
        });
      }

      if (!hasPositive || sum !== params.totalPaise) {
        throw AppError.splitMismatch(
          `Exact split amounts (${formatInr(sum)}) must add up to ${formatInr(params.totalPaise)}.`,
        );
      }

      return result;
    }

    case "percentage": {
      let totalBp = 0;
      const bpList: number[] = [];

      for (const p of orderedParticipants) {
        const bp = p.percentBp ?? 0;
        if (!Number.isInteger(bp) || bp < 0 || bp > 10_000) {
          throw AppError.validation(
            "Percentage basis points must be an integer between 0 and 10000.",
            { field: "splits" },
          );
        }
        totalBp += bp;
        bpList.push(bp);
      }

      if (totalBp !== 10_000) {
        throw AppError.splitMismatch(
          `Percentages (${(totalBp / 100).toFixed(2)}%) must add up to 100%.`,
        );
      }

      const allocated = largestRemainderAllocate(
        params.totalPaise,
        bpList,
        10_000,
      );
      return orderedParticipants.map((p, i) => ({
        memberId: p.memberId,
        owedPaise: allocated[i]!,
        percentBp: bpList[i]!,
      }));
    }

    case "shares": {
      let totalShares = 0;
      const sharesList: number[] = [];

      for (const p of orderedParticipants) {
        const s = p.shares ?? 0;
        if (!Number.isInteger(s) || s < 1 || s > 100) {
          throw AppError.validation(
            "Shares must be a whole number between 1 and 100.",
            { field: "splits" },
          );
        }
        totalShares += s;
        sharesList.push(s);
      }

      if (totalShares <= 0) {
        throw AppError.splitMismatch("Total shares must be positive.");
      }

      const allocated = largestRemainderAllocate(
        params.totalPaise,
        sharesList,
        totalShares,
      );
      return orderedParticipants.map((p, i) => ({
        memberId: p.memberId,
        owedPaise: allocated[i]!,
        shares: sharesList[i]!,
      }));
    }
  }
}
