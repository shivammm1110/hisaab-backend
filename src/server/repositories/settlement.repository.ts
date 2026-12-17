import { ClientSession, Filter, ObjectId } from "mongodb";
import { AppError, isMongoDuplicateKeyError } from "@/server/api/errors";
import {
  getCollections,
  SettlementDoc,
  SettlementStatus,
} from "@/server/db/collections";
import {
  buildDateCursorOrFilter,
  DateIdCursor,
  encodeDateIdCursor,
} from "@/server/db/date-cursor";

export interface GroupSettlementFilterOptions {
  groupId: ObjectId;
  memberId?: ObjectId;
  status?: SettlementStatus;
  startDate?: string;
  endDate?: string;
}

function completedStatusFilter(): Filter<SettlementDoc> {
  return { $or: [{ status: "completed" }, { status: { $exists: false } }] };
}

function buildActiveSettlementFilter(
  filters: GroupSettlementFilterOptions,
): Filter<SettlementDoc> {
  const andConditions: Filter<SettlementDoc>[] = [
    { groupId: filters.groupId },
    { $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] },
  ];

  if (filters.status) {
    if (filters.status === "completed") {
      andConditions.push(completedStatusFilter());
    } else {
      andConditions.push({ status: filters.status });
    }
  }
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
    const baseFilter = buildActiveSettlementFilter({
      ...options,
      status: options.status ?? "completed",
    });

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

  async findPendingBetweenMembers(
    groupId: ObjectId,
    fromMemberId: ObjectId,
    toMemberId: ObjectId,
    session?: ClientSession,
  ): Promise<SettlementDoc | null> {
    const { settlements } = await getCollections();
    return settlements.findOne(
      {
        groupId,
        fromMemberId,
        toMemberId,
        status: "pending",
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      { session },
    );
  },

  async listCompletedIncomingForMemberIds(
    options: {
      memberIds: ObjectId[];
      startDate?: string;
      endDate?: string;
    },
    session?: ClientSession,
  ): Promise<SettlementDoc[]> {
    if (options.memberIds.length === 0) return [];
    const { settlements } = await getCollections();
    const andConditions: Filter<SettlementDoc>[] = [
      { toMemberId: { $in: options.memberIds } },
      { $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] },
      completedStatusFilter(),
    ];
    if (options.startDate || options.endDate) {
      const range: Record<string, string> = {};
      if (options.startDate) range.$gte = options.startDate;
      if (options.endDate) range.$lte = options.endDate;
      andConditions.push({ settledOn: range });
    }
    return settlements
      .find({ $and: andConditions }, { session })
      .sort({ settledOn: 1, _id: 1 })
      .toArray();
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
        const message = err instanceof Error ? err.message : "";
        if (
          message.includes("settlements_unique_active_pending") ||
          message.includes("fromMemberId")
        ) {
          throw AppError.conflict(
            "A pending settlement request already exists between these members.",
          );
        }
        throw AppError.badRequest(
          "A settlement with this Idempotency-Key already exists in this group.",
          { header: "Idempotency-Key" },
        );
      }
      throw err;
    }
    return doc;
  },

  async transitionPendingStatus(
    options: {
      groupId: ObjectId;
      settlementId: ObjectId;
      nextStatus: "completed" | "rejected";
      respondedByMemberId: ObjectId;
      rejectionReason?: string | null;
      now: Date;
    },
    session: ClientSession,
  ): Promise<SettlementDoc | null> {
    const { settlements } = await getCollections();
    const setFields: Record<string, unknown> = {
      status: options.nextStatus,
      respondedByMemberId: options.respondedByMemberId,
      respondedAt: options.now,
      updatedAt: options.now,
    };
    if (options.nextStatus === "rejected" && options.rejectionReason) {
      setFields.rejectionReason = options.rejectionReason;
    }
    return settlements.findOneAndUpdate(
      {
        _id: options.settlementId,
        groupId: options.groupId,
        status: "pending",
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      {
        $set: setFields,
      },
      { returnDocument: "after", session },
    );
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

  async rejectPending(
    options: {
      groupId: ObjectId;
      memberId?: ObjectId;
      respondedByMemberId: ObjectId;
      now: Date;
    },
    session: ClientSession,
  ): Promise<ObjectId[]> {
    const { settlements } = await getCollections();
    const andConditions: Filter<SettlementDoc>[] = [
      { groupId: options.groupId },
      { status: "pending" },
      { $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] },
    ];
    if (options.memberId) {
      andConditions.push({
        $or: [
          { fromMemberId: options.memberId },
          { toMemberId: options.memberId },
        ],
      });
    }

    const matching = await settlements
      .find({ $and: andConditions }, { projection: { _id: 1 }, session })
      .toArray();
    if (matching.length === 0) return [];

    const ids = matching.map((doc) => doc._id);
    await settlements.updateMany(
      { _id: { $in: ids } },
      {
        $set: {
          status: "rejected",
          respondedByMemberId: options.respondedByMemberId,
          respondedAt: options.now,
          updatedAt: options.now,
        },
      },
      { session },
    );
    return ids;
  },
};
