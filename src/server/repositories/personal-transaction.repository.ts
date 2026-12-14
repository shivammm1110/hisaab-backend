import { ClientSession, Filter, ObjectId } from "mongodb";
import { isValidCalendarDate } from "@/lib/dates";
import { AppError } from "@/server/api/errors";
import {
  getCollections,
  PersonalTransactionDoc,
  TransactionKind,
} from "@/server/db/collections";

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface PersonalTxCursor {
  txnDate: string;
  id: ObjectId;
}

export function encodePersonalTxCursor(txnDate: string, id: ObjectId): string {
  return Buffer.from(
    JSON.stringify({ d: txnDate, id: id.toHexString() }),
    "utf8",
  ).toString("base64url");
}

export function decodePersonalTxCursor(cursor: string): PersonalTxCursor {
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(json) as { d?: unknown; id?: unknown };
    if (
      typeof parsed?.d !== "string" ||
      !isValidCalendarDate(parsed.d) ||
      typeof parsed?.id !== "string" ||
      !/^[0-9a-fA-F]{24}$/.test(parsed.id)
    ) {
      throw new Error("Invalid cursor payload");
    }
    return {
      txnDate: parsed.d,
      id: new ObjectId(parsed.id),
    };
  } catch {
    throw AppError.badRequest("Invalid pagination cursor.", { param: "cursor" });
  }
}

export interface PersonalTxFilterOptions {
  userId: ObjectId;
  kind?: TransactionKind;
  categoryId?: ObjectId;
  startDate?: string;
  endDate?: string;
  searchText?: string;
  matchingCategoryIds?: ObjectId[];
}

function buildBaseFilter(
  filters: PersonalTxFilterOptions,
): Filter<PersonalTransactionDoc> {
  const andConditions: Filter<PersonalTransactionDoc>[] = [
    { userId: filters.userId },
    { $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] },
  ];

  if (filters.kind) {
    andConditions.push({ kind: filters.kind });
  }
  if (filters.categoryId) {
    andConditions.push({ categoryId: filters.categoryId });
  }
  if (filters.startDate || filters.endDate) {
    const range: Record<string, string> = {};
    if (filters.startDate) range.$gte = filters.startDate;
    if (filters.endDate) range.$lte = filters.endDate;
    andConditions.push({ txnDate: range });
  }
  if (filters.searchText) {
    const escaped = escapeRegex(filters.searchText);
    const orSearch: Filter<PersonalTransactionDoc>[] = [
      { note: { $regex: escaped, $options: "i" } },
    ];
    if (
      filters.matchingCategoryIds &&
      filters.matchingCategoryIds.length > 0
    ) {
      orSearch.push({ categoryId: { $in: filters.matchingCategoryIds } });
    }
    andConditions.push({ $or: orSearch });
  }

  return { $and: andConditions };
}

export const personalTransactionRepository = {
  async listPaginated(
    options: PersonalTxFilterOptions & {
      cursor?: PersonalTxCursor;
      limit: number;
    },
  ): Promise<{ docs: PersonalTransactionDoc[]; nextCursor: string | null }> {
    const { personalTransactions } = await getCollections();
    const baseFilter = buildBaseFilter(options);

    const listFilter: Filter<PersonalTransactionDoc> = options.cursor
      ? {
          $and: [
            baseFilter,
            {
              $or: [
                { txnDate: { $lt: options.cursor.txnDate } },
                {
                  txnDate: options.cursor.txnDate,
                  _id: { $lt: options.cursor.id },
                },
              ],
            },
          ],
        }
      : baseFilter;

    const rows = await personalTransactions
      .find(listFilter)
      .sort({ txnDate: -1, _id: -1 })
      .limit(options.limit + 1)
      .toArray();

    const hasMore = rows.length > options.limit;
    const docs = hasMore ? rows.slice(0, options.limit) : rows;
    const last = docs[docs.length - 1];
    const nextCursor =
      hasMore && last
        ? encodePersonalTxCursor(last.txnDate, last._id)
        : null;

    return { docs, nextCursor };
  },

  async aggregateSummary(options: PersonalTxFilterOptions): Promise<{
    count: number;
    incomePaise: number;
    expensePaise: number;
    netPaise: number;
  }> {
    const { personalTransactions } = await getCollections();
    const baseFilter = buildBaseFilter(options);

    const rows = await personalTransactions
      .aggregate<{
        _id: TransactionKind;
        totalPaise: number;
        count: number;
      }>([
        { $match: baseFilter },
        {
          $group: {
            _id: "$kind",
            totalPaise: { $sum: "$amountPaise" },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray();

    let incomePaise = 0;
    let expensePaise = 0;
    let count = 0;

    for (const row of rows) {
      count += row.count;
      if (row._id === "income") {
        incomePaise = row.totalPaise;
      } else if (row._id === "expense") {
        expensePaise = row.totalPaise;
      }
    }

    return {
      count,
      incomePaise,
      expensePaise,
      netPaise: incomePaise - expensePaise,
    };
  },

  async aggregateBreakdownByCategory(options: PersonalTxFilterOptions): Promise<{
    count: number;
    incomePaise: number;
    expensePaise: number;
    netPaise: number;
    rows: Array<{
      categoryId: ObjectId;
      kind: TransactionKind;
      totalPaise: number;
      count: number;
    }>;
  }> {
    const { personalTransactions } = await getCollections();
    const baseFilter = buildBaseFilter(options);

    const grouped = await personalTransactions
      .aggregate<{
        _id: { categoryId: ObjectId; kind: TransactionKind };
        totalPaise: number;
        count: number;
      }>([
        { $match: baseFilter },
        {
          $group: {
            _id: { categoryId: "$categoryId", kind: "$kind" },
            totalPaise: { $sum: "$amountPaise" },
            count: { $sum: 1 },
          },
        },
        { $sort: { totalPaise: -1 } },
      ])
      .toArray();

    let incomePaise = 0;
    let expensePaise = 0;
    let count = 0;
    const rows: Array<{
      categoryId: ObjectId;
      kind: TransactionKind;
      totalPaise: number;
      count: number;
    }> = [];

    for (const item of grouped) {
      count += item.count;
      if (item._id.kind === "income") {
        incomePaise += item.totalPaise;
      } else if (item._id.kind === "expense") {
        expensePaise += item.totalPaise;
      }
      rows.push({
        categoryId: item._id.categoryId,
        kind: item._id.kind,
        totalPaise: item.totalPaise,
        count: item.count,
      });
    }

    return {
      count,
      incomePaise,
      expensePaise,
      netPaise: incomePaise - expensePaise,
      rows,
    };
  },

  async listAllActive(options: {
    userId: ObjectId;
    startDate?: string;
    endDate?: string;
    limit?: number;
  }): Promise<PersonalTransactionDoc[]> {
    const { personalTransactions } = await getCollections();
    const filter = buildBaseFilter({
      userId: options.userId,
      startDate: options.startDate,
      endDate: options.endDate,
    });
    const cursor = personalTransactions
      .find(filter)
      .sort({ txnDate: -1, _id: -1 });
    if (options.limit !== undefined) {
      cursor.limit(options.limit);
    }
    return cursor.toArray();
  },

  async countActiveForUser(userId: ObjectId): Promise<number> {
    const { personalTransactions } = await getCollections();
    return personalTransactions.countDocuments(
      buildBaseFilter({ userId }),
    );
  },

  async aggregateMonthlyTotals(options: {
    userId: ObjectId;
    startDate: string;
    endDate: string;
  }): Promise<Map<string, { incomePaise: number; expensePaise: number }>> {
    const { personalTransactions } = await getCollections();
    const filter = buildBaseFilter(options);

    const rows = await personalTransactions
      .aggregate<{
        _id: { month: string; kind: TransactionKind };
        totalPaise: number;
      }>([
        { $match: filter },
        {
          $group: {
            _id: {
              month: { $substrCP: ["$txnDate", 0, 7] },
              kind: "$kind",
            },
            totalPaise: { $sum: "$amountPaise" },
          },
        },
      ])
      .toArray();

    const map = new Map<string, { incomePaise: number; expensePaise: number }>();
    for (const row of rows) {
      const current = map.get(row._id.month) ?? {
        incomePaise: 0,
        expensePaise: 0,
      };
      if (row._id.kind === "income") {
        current.incomePaise += row.totalPaise;
      } else {
        current.expensePaise += row.totalPaise;
      }
      map.set(row._id.month, current);
    }
    return map;
  },

  async create(
    data: Omit<PersonalTransactionDoc, "_id">,
    session: ClientSession,
  ): Promise<PersonalTransactionDoc> {
    const { personalTransactions } = await getCollections();
    const doc: PersonalTransactionDoc = {
      _id: new ObjectId(),
      ...data,
    };
    await personalTransactions.insertOne(doc, { session });
    return doc;
  },

  async findActiveById(
    txId: ObjectId,
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<PersonalTransactionDoc | null> {
    const { personalTransactions } = await getCollections();
    return personalTransactions.findOne(
      {
        _id: txId,
        userId,
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      { session },
    );
  },

  async findByIdAnyState(
    txId: ObjectId,
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<PersonalTransactionDoc | null> {
    const { personalTransactions } = await getCollections();
    return personalTransactions.findOne({ _id: txId, userId }, { session });
  },

  async updateActive(
    txId: ObjectId,
    userId: ObjectId,
    patch: Partial<
      Pick<
        PersonalTransactionDoc,
        "kind" | "amountPaise" | "categoryId" | "txnDate" | "note"
      >
    >,
    session?: ClientSession,
  ): Promise<PersonalTransactionDoc | null> {
    const { personalTransactions } = await getCollections();
    return personalTransactions.findOneAndUpdate(
      {
        _id: txId,
        userId,
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      {
        $set: {
          ...patch,
          updatedAt: new Date(),
        },
      },
      { returnDocument: "after", session },
    );
  },

  async softDelete(
    txId: ObjectId,
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<PersonalTransactionDoc | null> {
    const { personalTransactions } = await getCollections();
    const now = new Date();
    return personalTransactions.findOneAndUpdate(
      {
        _id: txId,
        userId,
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      {
        $set: {
          deletedAt: now,
          updatedAt: now,
        },
      },
      { returnDocument: "after", session },
    );
  },

  async restore(
    txId: ObjectId,
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<PersonalTransactionDoc | null> {
    const { personalTransactions } = await getCollections();
    return personalTransactions.findOneAndUpdate(
      {
        _id: txId,
        userId,
      },
      {
        $set: {
          deletedAt: null,
          updatedAt: new Date(),
        },
      },
      { returnDocument: "after", session },
    );
  },
};
