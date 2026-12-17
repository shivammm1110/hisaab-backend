import { ClientSession, Filter, ObjectId } from "mongodb";
import { AppError, isMongoDuplicateKeyError } from "@/server/api/errors";
import {
  ExpenseDoc,
  ExpenseEditEntryDoc,
  getCollections,
  SplitType,
} from "@/server/db/collections";
import {
  buildDateCursorOrFilter,
  DateIdCursor,
  encodeDateIdCursor,
} from "@/server/db/date-cursor";

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface GroupExpenseFilterOptions {
  groupId: ObjectId;
  categoryId?: ObjectId;
  memberId?: ObjectId;
  splitType?: SplitType;
  startDate?: string;
  endDate?: string;
  searchText?: string;
  matchingCategoryIds?: ObjectId[];
}

function buildActiveExpenseFilter(
  filters: GroupExpenseFilterOptions,
): Filter<ExpenseDoc> {
  const andConditions: Filter<ExpenseDoc>[] = [
    { groupId: filters.groupId },
    { $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] },
  ];

  if (filters.categoryId) {
    andConditions.push({ categoryId: filters.categoryId });
  }
  if (filters.splitType) {
    andConditions.push({ splitType: filters.splitType });
  }
  if (filters.memberId) {
    andConditions.push({
      $or: [
        { "payers.memberId": filters.memberId },
        { "splits.memberId": filters.memberId },
      ],
    });
  }
  if (filters.startDate || filters.endDate) {
    const range: Record<string, string> = {};
    if (filters.startDate) range.$gte = filters.startDate;
    if (filters.endDate) range.$lte = filters.endDate;
    andConditions.push({ expenseDate: range });
  }
  if (filters.searchText) {
    const escaped = escapeRegex(filters.searchText);
    const orSearch: Filter<ExpenseDoc>[] = [
      { title: { $regex: escaped, $options: "i" } },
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

export const expenseRepository = {
  async listPaginated(
    options: GroupExpenseFilterOptions & {
      cursor?: DateIdCursor;
      limit: number;
    },
    session?: ClientSession,
  ): Promise<{ docs: ExpenseDoc[]; nextCursor: string | null }> {
    const { expenses } = await getCollections();
    const baseFilter = buildActiveExpenseFilter(options);

    const listFilter: Filter<ExpenseDoc> = options.cursor
      ? {
          $and: [
            baseFilter,
            buildDateCursorOrFilter("expenseDate", options.cursor),
          ],
        }
      : baseFilter;

    const rows = await expenses
      .find(listFilter, { session })
      .sort({ expenseDate: -1, _id: -1 })
      .limit(options.limit + 1)
      .toArray();

    const hasMore = rows.length > options.limit;
    const docs = hasMore ? rows.slice(0, options.limit) : rows;
    const last = docs[docs.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeDateIdCursor(last.expenseDate, last._id)
        : null;

    return { docs, nextCursor };
  },

  async aggregateSummary(
    options: GroupExpenseFilterOptions,
    session?: ClientSession,
  ): Promise<{ totalSpentPaise: number; count: number }> {
    const { expenses } = await getCollections();
    const baseFilter = buildActiveExpenseFilter(options);

    const rows = await expenses
      .aggregate<{ totalSpentPaise: number; count: number }>(
        [
          { $match: baseFilter },
          {
            $group: {
              _id: null,
              totalSpentPaise: { $sum: "$totalPaise" },
              count: { $sum: 1 },
            },
          },
        ],
        { session },
      )
      .toArray();

    return {
      totalSpentPaise: rows[0]?.totalSpentPaise ?? 0,
      count: rows[0]?.count ?? 0,
    };
  },

  async findById(
    groupId: ObjectId,
    expenseId: ObjectId,
    options: { includeDeleted?: boolean } = {},
    session?: ClientSession,
  ): Promise<ExpenseDoc | null> {
    const { expenses } = await getCollections();
    const filter: Filter<ExpenseDoc> = options.includeDeleted
      ? { _id: expenseId, groupId }
      : {
          _id: expenseId,
          groupId,
          $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
        };
    return expenses.findOne(filter, { session });
  },

  async create(
    data: Omit<ExpenseDoc, "_id">,
    session: ClientSession,
  ): Promise<ExpenseDoc> {
    const { expenses } = await getCollections();
    const doc: ExpenseDoc = {
      _id: new ObjectId(),
      ...data,
    };
    try {
      await expenses.insertOne(doc, { session });
    } catch (err) {
      if (isMongoDuplicateKeyError(err)) {
        throw AppError.badRequest(
          "An expense with this Idempotency-Key already exists in this group.",
          { header: "Idempotency-Key" },
        );
      }
      throw err;
    }
    return doc;
  },

  async updateWithVersionCheck(
    groupId: ObjectId,
    expenseId: ObjectId,
    expectedVersion: number,
    patch: Pick<
      ExpenseDoc,
      | "title"
      | "totalPaise"
      | "splitType"
      | "categoryId"
      | "expenseDate"
      | "note"
      | "updatedById"
      | "payers"
      | "splits"
      | "updatedAt"
    >,
    editEntry: ExpenseEditEntryDoc | null,
    session: ClientSession,
  ): Promise<ExpenseDoc | null> {
    const { expenses } = await getCollections();
    const updateDoc: {
      $set: Record<string, unknown>;
      $push?: { editHistory: ExpenseEditEntryDoc };
    } = {
      $set: {
        ...patch,
        version: expectedVersion + 1,
      },
    };
    if (editEntry) {
      updateDoc.$push = { editHistory: editEntry };
    }
    return expenses.findOneAndUpdate(
      {
        _id: expenseId,
        groupId,
        version: expectedVersion,
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      updateDoc,
      { returnDocument: "after", session },
    );
  },

  async listActivePaidByMemberIds(
    options: {
      memberIds: ObjectId[];
      startDate?: string;
      endDate?: string;
    },
    session?: ClientSession,
  ): Promise<ExpenseDoc[]> {
    if (options.memberIds.length === 0) return [];
    const { expenses } = await getCollections();
    const andConditions: Filter<ExpenseDoc>[] = [
      { "payers.memberId": { $in: options.memberIds } },
      { $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] },
    ];
    if (options.startDate || options.endDate) {
      const range: Record<string, string> = {};
      if (options.startDate) range.$gte = options.startDate;
      if (options.endDate) range.$lte = options.endDate;
      andConditions.push({ expenseDate: range });
    }
    return expenses
      .find({ $and: andConditions }, { session })
      .sort({ expenseDate: 1, _id: 1 })
      .toArray();
  },

  async softDelete(
    groupId: ObjectId,
    expenseId: ObjectId,
    actorMemberId: ObjectId,
    now: Date,
    session: ClientSession,
  ): Promise<ExpenseDoc | null> {
    const { expenses } = await getCollections();
    return expenses.findOneAndUpdate(
      {
        _id: expenseId,
        groupId,
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      {
        $set: {
          deletedAt: now,
          updatedAt: now,
          updatedById: actorMemberId,
        },
        $inc: { version: 1 },
      },
      { returnDocument: "after", session },
    );
  },

  async restore(
    groupId: ObjectId,
    expenseId: ObjectId,
    actorMemberId: ObjectId,
    now: Date,
    session: ClientSession,
  ): Promise<ExpenseDoc | null> {
    const { expenses } = await getCollections();
    return expenses.findOneAndUpdate(
      {
        _id: expenseId,
        groupId,
        deletedAt: { $ne: null },
      },
      {
        $set: {
          deletedAt: null,
          updatedAt: now,
          updatedById: actorMemberId,
        },
        $inc: { version: 1 },
      },
      { returnDocument: "after", session },
    );
  },
};
