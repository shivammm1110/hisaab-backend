import { formatDecimalInr } from "@/domain/money";
import {
  CategoryDoc,
  ExpenseDoc,
  GroupMemberDoc,
  PersonalTransactionDoc,
  SettlementDoc,
  SplitType,
} from "@/server/db/collections";

const FORMULA_PREFIX_REGEX = /^[=+\-@\t\r]/;

const SPLIT_TYPE_LABELS: Record<SplitType, string> = {
  equal: "Equal",
  exact: "Exact",
  percentage: "Percent",
  shares: "Shares",
};

/**
 * Escapes CSV cells per RFC 4180 and neutralizes spreadsheet formula injection
 * (cells starting with =, +, -, @, \t, or \r are prefixed with a single quote).
 */
export function escapeCsvCell(value: string): string {
  const safe = FORMULA_PREFIX_REGEX.test(value) ? `'${value}` : value;
  if (
    safe.includes(",") ||
    safe.includes('"') ||
    safe.includes("\n") ||
    safe.includes("\r")
  ) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export function sanitizeDownloadSlug(raw: string, fallback = "export"): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

export function buildPersonalCsv(params: {
  transactions: readonly PersonalTransactionDoc[];
  categoriesById: ReadonlyMap<string, CategoryDoc>;
}): string {
  const lines: string[] = [
    "Date,Kind,Category,Amount (INR),Amount (Paise),Note",
  ];

  for (const t of params.transactions) {
    const catName =
      params.categoriesById.get(t.categoryId.toHexString())?.name ?? "Other";
    const kindLabel = t.kind === "income" ? "Income" : "Expense";
    lines.push(
      [
        escapeCsvCell(t.txnDate),
        escapeCsvCell(kindLabel),
        escapeCsvCell(catName),
        formatDecimalInr(t.amountPaise),
        String(t.amountPaise),
        escapeCsvCell(t.note),
      ].join(","),
    );
  }

  return `${lines.join("\n")}\n`;
}

export function buildGroupCsv(params: {
  expenses: readonly ExpenseDoc[];
  settlements: readonly SettlementDoc[];
  membersById: ReadonlyMap<string, GroupMemberDoc>;
  categoriesById: ReadonlyMap<string, CategoryDoc>;
}): string {
  const lines: string[] = [
    "Record Type,Date,Title/Detail,Category,Split Type,Amount (INR),Paid By,Split Breakdown,Note",
  ];

  for (const e of params.expenses) {
    if (e.deletedAt) continue;
    const catName =
      params.categoriesById.get(e.categoryId.toHexString())?.name ?? "Other";
    const payersStr = e.payers
      .map((p) => {
        const name =
          params.membersById.get(p.memberId.toHexString())
            ?.displayNameSnapshot ?? "Member";
        return `${name}: ${formatDecimalInr(p.paidPaise)}`;
      })
      .join("; ");
    const splitsStr = e.splits
      .map((s) => {
        const name =
          params.membersById.get(s.memberId.toHexString())
            ?.displayNameSnapshot ?? "Member";
        return `${name}: ${formatDecimalInr(s.owedPaise)}`;
      })
      .join("; ");

    lines.push(
      [
        "Expense",
        escapeCsvCell(e.expenseDate),
        escapeCsvCell(e.title),
        escapeCsvCell(catName),
        escapeCsvCell(SPLIT_TYPE_LABELS[e.splitType]),
        formatDecimalInr(e.totalPaise),
        escapeCsvCell(payersStr),
        escapeCsvCell(splitsStr),
        escapeCsvCell(e.note),
      ].join(","),
    );
  }

  for (const s of params.settlements) {
    if (s.deletedAt) continue;
    const fromName =
      params.membersById.get(s.fromMemberId.toHexString())
        ?.displayNameSnapshot ?? "Member";
    const toName =
      params.membersById.get(s.toMemberId.toHexString())
        ?.displayNameSnapshot ?? "Member";

    lines.push(
      [
        "Settlement",
        escapeCsvCell(s.settledOn),
        escapeCsvCell(`${fromName} -> ${toName}`),
        "",
        "",
        formatDecimalInr(s.amountPaise),
        escapeCsvCell(fromName),
        escapeCsvCell(`Received by ${toName}`),
        escapeCsvCell(s.note),
      ].join(","),
    );
  }

  return `${lines.join("\n")}\n`;
}
