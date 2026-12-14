import { ClientSession, Filter, ObjectId } from "mongodb";
import { AppError, isMongoDuplicateKeyError } from "@/server/api/errors";
import { getCollections, SettlementDoc } from "@/server/db/collections";
import {
  buildDateCursorOrFilter,
  DateIdCursor,
  encodeDateIdCursor,
} from "@/server/db/date-cursor";

export interface GroupSettlementFilterOptions {
  groupId: ObjectId;
  memberId?: ObjectId;
  startDate?: string;
  endDate?: string;
}

function buildActiveSettlementFilter(
  filters: GroupSettlementFilterOptions,
): Filter<SettlementDoc> {
  const andConditions: Filter<SettlementDoc>[] = [
    { groupId: filters.groupId },
    { $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] },
  ];

  if (filters.memberId) {
    andConditions.push({
      $or: [
        { fromMemberId: filters.memberId },
        { toMemberId: filters.memberId },
      ],
    });
  }
  if (filters.startDate || filters.endDate) {
    const range: Record<string, string> = {};
    if (filters.startDate) range.$gte = filters.startDate;
    if (filters.endDate) range.$lte = filters.endDate;
    andConditions.push({ settledOn: range });
  }

  return { $and: andConditions };
}

export const settlementRepository = {
  async listPaginated(
    options: GroupSettlementFilterOptions & {
      cursor?: DateIdCursor;
      limit: number;
    },
    session?: ClientSession,
  ): Promise<{ docs: SettlementDoc[]; nextCursor: string | null }> {
    const { settlements } = await getCollections();
    const baseFilter = buildActiveSettlementFilter(options);

    const listFilter: Filter<SettlementDoc> = options.cursor
      ? {
          $and: [
            baseFilter,
            buildDateCursorOrFilter("settledOn", options.cursor),
          ],
        }
      : baseFilter;

    const rows = await settlements
      .find(listFilter, { session })
      .sort({ settledOn: -1, _id: -1 })
      .limit(options.limit + 1)
      .toArray();

    const hasMore = rows.length > options.limit;
    const docs = hasMore ? rows.slice(0, options.limit) : rows;
    const last = docs[docs.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeDateIdCursor(last.settledOn, last._id)
        : null;

    return { docs, nextCursor };
  },

  async aggregateSummary(
    options: GroupSettlementFilterOptions,
    session?: ClientSession,
  ): Promise<{ totalSettledPaise: number; count: number }> {
    const { settlements } = await getCollections();
    const baseFilter = buildActiveSettlementFilter(options);

    const rows = await settlements
      .aggregate<{ totalSettledPaise: number; count: number }>(
        [
          { $match: baseFilter },
          {
            $group: {
              _id: null,
              totalSettledPaise: { $sum: "$amountPaise" },
              count: { $sum: 1 },
            },
          },
        ],
        { session },
      )
      .toArray();

    return {
      totalSettledPaise: rows[0]?.totalSettledPaise ?? 0,
      count: rows[0]?.count ?? 0,
    };
  },

  async findActiveById(
    groupId: ObjectId,
    settlementId: ObjectId,
    session?: ClientSession,
  ): Promise<SettlementDoc | null> {
    const { settlements } = await getCollections();
    return settlements.findOne(
      {
        _id: settlementId,
        groupId,
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      { session },
    );
  },

  async create(
    data: Omit<SettlementDoc, "_id">,
    session: ClientSession,
  ): Promise<SettlementDoc> {
    const { settlements } = await getCollections();
    const doc: SettlementDoc = {
      _id: new ObjectId(),
      ...data,
    };
    try {
      await settlements.insertOne(doc, { session });
    } catch (err) {
      if (isMongoDuplicateKeyError(err)) {
        throw AppError.badRequest(
          "A settlement with this Idempotency-Key already exists in this group.",
          { header: "Idempotency-Key" },
        );
      }
      throw err;
    }
    return doc;
  },

  async softDelete(
    groupId: ObjectId,
    settlementId: ObjectId,
    now: Date,
    session: ClientSession,
  ): Promise<SettlementDoc | null> {
    const { settlements } = await getCollections();
    return settlements.findOneAndUpdate(
      {
        _id: settlementId,
        groupId,
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      {
        $set: { deletedAt: now },
      },
      { returnDocument: "after", session },
    );
  },
};
