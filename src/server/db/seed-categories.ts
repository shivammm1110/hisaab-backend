import { Db } from "mongodb";
import { TransactionKind } from "./collections";

export interface SystemCategorySeed {
  kind: TransactionKind;
  name: string;
  icon: string;
  color: string;
  sortOrder: number;
}

export const DEFAULT_SYSTEM_CATEGORIES: readonly SystemCategorySeed[] = [
  // Expense categories
  { kind: "expense", name: "Food & Dining", icon: "utensils", color: "#6741C8", sortOrder: 10 },
  { kind: "expense", name: "Groceries", icon: "shopping-basket", color: "#16A34A", sortOrder: 20 },
  { kind: "expense", name: "Transport", icon: "car", color: "#2563EB", sortOrder: 30 },
  { kind: "expense", name: "Rent & Bills", icon: "home", color: "#D97706", sortOrder: 40 },
  { kind: "expense", name: "Shopping", icon: "shopping-bag", color: "#DB2777", sortOrder: 50 },
  { kind: "expense", name: "Travel & Stay", icon: "plane", color: "#0891B2", sortOrder: 60 },
  { kind: "expense", name: "Entertainment", icon: "film", color: "#9333EA", sortOrder: 70 },
  { kind: "expense", name: "Health", icon: "heart-pulse", color: "#DC2626", sortOrder: 80 },
  { kind: "expense", name: "Utilities", icon: "zap", color: "#EA580C", sortOrder: 90 },
  { kind: "expense", name: "Other", icon: "circle-dot", color: "#64748B", sortOrder: 100 },

  // Income categories
  { kind: "income", name: "Salary", icon: "wallet", color: "#15803D", sortOrder: 10 },
  { kind: "income", name: "Freelance", icon: "briefcase", color: "#0D9488", sortOrder: 20 },
  { kind: "income", name: "Investments", icon: "trending-up", color: "#4F46E5", sortOrder: 30 },
  { kind: "income", name: "Gifts & Cashback", icon: "gift", color: "#C026D3", sortOrder: 40 },
  { kind: "income", name: "Other Income", icon: "plus-circle", color: "#64748B", sortOrder: 50 },
] as const;

/**
 * Idempotently seeds default system categories (userId: null).
 * Safe to invoke multiple times across migrations and test resets.
 */
export async function ensureSystemCategories(
  db: Db,
): Promise<{ insertedCount: number; matchedCount: number }> {
  const now = new Date();
  const operations = DEFAULT_SYSTEM_CATEGORIES.map((cat) => ({
    updateOne: {
      filter: {
        userId: null,
        kind: cat.kind,
        name: cat.name,
      },
      update: {
        $setOnInsert: {
          userId: null,
          kind: cat.kind,
          name: cat.name,
          icon: cat.icon,
          color: cat.color,
          sortOrder: cat.sortOrder,
          archivedAt: null,
          createdAt: now,
        },
      },
      upsert: true,
    },
  }));

  const result = await db.collection("categories").bulkWrite(operations, {
    ordered: true,
  });

  return {
    insertedCount: result.upsertedCount,
    matchedCount: result.matchedCount,
  };
}
