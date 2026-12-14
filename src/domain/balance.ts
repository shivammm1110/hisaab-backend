import {
  ExpenseDoc,
  GroupMemberDoc,
  SettlementDoc,
} from "@/server/db/collections";

export interface ComputedMemberBalance {
  memberId: string;
  paidPaise: number;
  owedPaise: number;
  outSettlementPaise: number;
  inSettlementPaise: number;
  netPaise: number;
  contributionPercent: number;
}

export interface ComputedGroupBalances {
  groupTotalPaise: number;
  outstandingPaise: number;
  members: ComputedMemberBalance[];
}

export function orderGroupMembersDeterministic(
  members: readonly GroupMemberDoc[],
): GroupMemberDoc[] {
  return [...members].sort((a, b) => {
    const joinedCmp = a.joinedAt.getTime() - b.joinedAt.getTime();
    if (joinedCmp !== 0) return joinedCmp;
    return a._id.toHexString().localeCompare(b._id.toHexString());
  });
}

/**
 * Derives per-member balances on read from live non-deleted expenses and settlements:
 * netPaise = paidPaise - owedPaise + outSettlementPaise - inSettlementPaise.
 * Guaranteed zero-sum across all group members when expenses/settlements balance.
 */
export function isSettlementCompleted(
  st: Pick<SettlementDoc, "status" | "deletedAt">,
): boolean {
  return !st.deletedAt && (st.status === undefined || st.status === "completed");
}

export function computeGroupBalances(params: {
  members: readonly GroupMemberDoc[];
  expenses: readonly ExpenseDoc[];
  settlements: readonly SettlementDoc[];
}): ComputedGroupBalances {
  const ordered = orderGroupMembersDeterministic(params.members);
  const paidBy = new Map<string, number>();
  const owedBy = new Map<string, number>();
  const outBy = new Map<string, number>();
  const inBy = new Map<string, number>();

  let groupTotalPaise = 0;

  for (const exp of params.expenses) {
    if (exp.deletedAt) continue;
    groupTotalPaise += exp.totalPaise;

    for (const payer of exp.payers) {
      const id = payer.memberId.toHexString();
      paidBy.set(id, (paidBy.get(id) ?? 0) + payer.paidPaise);
    }
    for (const split of exp.splits) {
      const id = split.memberId.toHexString();
      owedBy.set(id, (owedBy.get(id) ?? 0) + split.owedPaise);
    }
  }

  for (const st of params.settlements) {
    if (!isSettlementCompleted(st)) continue;
    const fromId = st.fromMemberId.toHexString();
    const toId = st.toMemberId.toHexString();
    outBy.set(fromId, (outBy.get(fromId) ?? 0) + st.amountPaise);
    inBy.set(toId, (inBy.get(toId) ?? 0) + st.amountPaise);
  }

  let outstandingPaise = 0;
  const members: ComputedMemberBalance[] = [];

  for (const m of ordered) {
    const id = m._id.toHexString();
    const paidPaise = paidBy.get(id) ?? 0;
    const owedPaise = owedBy.get(id) ?? 0;
    const outSettlementPaise = outBy.get(id) ?? 0;
    const inSettlementPaise = inBy.get(id) ?? 0;
    const netPaise =
      paidPaise - owedPaise + outSettlementPaise - inSettlementPaise;

    if (netPaise > 0) {
      outstandingPaise += netPaise;
    }

    const contributionPercent =
      groupTotalPaise === 0 ? 0 : (paidPaise * 100.0) / groupTotalPaise;

    members.push({
      memberId: id,
      paidPaise,
      owedPaise,
      outSettlementPaise,
      inSettlementPaise,
      netPaise,
      contributionPercent,
    });
  }

  return {
    groupTotalPaise,
    outstandingPaise,
    members,
  };
}

export function getMemberNetPaise(
  balances: ComputedGroupBalances,
  memberId: string,
): number {
  return (
    balances.members.find((m) => m.memberId === memberId)?.netPaise ?? 0
  );
}
