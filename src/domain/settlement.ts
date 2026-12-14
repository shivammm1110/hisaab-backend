import { ComputedMemberBalance } from "@/domain/balance";

export interface SettlementPlanStep {
  fromMemberId: string;
  toMemberId: string;
  amountPaise: number;
}

interface PartyBalance {
  memberId: string;
  f3Index: number;
  amountPaise: number;
}

function compareParties(a: PartyBalance, b: PartyBalance): number {
  const amtCmp = b.amountPaise - a.amountPaise;
  if (amtCmp !== 0) return amtCmp;
  return a.f3Index - b.f3Index;
}

/**
 * Computes the minimal greedy "who pays whom" settlement plan from ordered
 * member balances (F3 order). Guarantees at most (nonZeroMembers - 1) transfers
 * and clears every non-zero balance to 0.
 */
export function buildSettlementPlan(
  orderedBalances: readonly ComputedMemberBalance[],
): SettlementPlanStep[] {
  const creditors: PartyBalance[] = [];
  const debtors: PartyBalance[] = [];

  orderedBalances.forEach((b, i) => {
    if (b.netPaise > 0) {
      creditors.push({
        memberId: b.memberId,
        f3Index: i,
        amountPaise: b.netPaise,
      });
    } else if (b.netPaise < 0) {
      debtors.push({
        memberId: b.memberId,
        f3Index: i,
        amountPaise: -b.netPaise,
      });
    }
  });

  creditors.sort(compareParties);
  debtors.sort(compareParties);

  const plan: SettlementPlanStep[] = [];
  while (creditors.length > 0 && debtors.length > 0) {
    const debtor = debtors[0]!;
    const creditor = creditors[0]!;
    const transfer = Math.min(debtor.amountPaise, creditor.amountPaise);

    plan.push({
      fromMemberId: debtor.memberId,
      toMemberId: creditor.memberId,
      amountPaise: transfer,
    });

    debtor.amountPaise -= transfer;
    creditor.amountPaise -= transfer;

    if (debtor.amountPaise === 0) {
      debtors.shift();
    }
    if (creditor.amountPaise === 0) {
      creditors.shift();
    }

    if (debtors.length > 0) debtors.sort(compareParties);
    if (creditors.length > 0) creditors.sort(compareParties);
  }

  return plan;
}
