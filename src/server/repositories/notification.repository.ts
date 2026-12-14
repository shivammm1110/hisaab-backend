import { ClientSession, Filter, ObjectId } from "mongodb";
import { getCollections, NotificationDoc } from "@/server/db/collections";
import {
  buildTimestampCursorOrFilter,
  encodeTimestampIdCursor,
  TimestampIdCursor,
} from "@/server/db/timestamp-cursor";

export interface NotificationFilterOptions {
  userId: ObjectId;
  unreadOnly?: boolean;
  groupId?: ObjectId;
  type?: string;
}

function buildFilter(
  options: NotificationFilterOptions,
): Filter<NotificationDoc> {
  const andConditions: Filter<NotificationDoc>[] = [{ userId: options.userId }];

  if (options.unreadOnly) {
    andConditions.push({
      $or: [{ readAt: null }, { readAt: { $exists: false } }],
    });
  }
  if (options.groupId) {
    andConditions.push({ groupId: options.groupId });
  }
  if (options.type) {
    andConditions.push({ type: options.type });
  }

  return { $and: andConditions };
}

export const notificationRepository = {
  async listPaginated(
    options: NotificationFilterOptions & {
      cursor?: TimestampIdCursor;
      limit: number;
    },
    session?: ClientSession,
  ): Promise<{ docs: NotificationDoc[]; nextCursor: string | null }> {
    const { notifications } = await getCollections();
    const baseFilter = buildFilter(options);

    const queryFilter: Filter<NotificationDoc> = options.cursor
      ? { $and: [baseFilter, buildTimestampCursorOrFilter(options.cursor)] }
      : baseFilter;

    const rows = await notifications
      .find(queryFilter, { session })
      .sort({ createdAt: -1, _id: -1 })
      .limit(options.limit + 1)
      .toArray();

    const hasMore = rows.length > options.limit;
    const docs = hasMore ? rows.slice(0, options.limit) : rows;
    const last = docs[docs.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeTimestampIdCursor(last.createdAt, last._id)
        : null;

    return { docs, nextCursor };
  },

  async countUnread(
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<number> {
    const { notifications } = await getCollections();
    return notifications.countDocuments(
      {
        userId,
        $or: [{ readAt: null }, { readAt: { $exists: false } }],
      },
      { session },
    );
  },

  async findByIdForUser(
    notificationId: ObjectId,
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<NotificationDoc | null> {
    const { notifications } = await getCollections();
    return notifications.findOne(
      { _id: notificationId, userId },
      { session },
    );
  },

  async markReadForUser(
    notificationId: ObjectId,
    userId: ObjectId,
    readAt: Date,
    session?: ClientSession,
  ): Promise<NotificationDoc | null> {
    const { notifications } = await getCollections();
    return notifications.findOneAndUpdate(
      {
        _id: notificationId,
        userId,
        $or: [{ readAt: null }, { readAt: { $exists: false } }],
      },
      { $set: { readAt } },
      { returnDocument: "after", session },
    );
  },

  async markAllReadForUser(
    userId: ObjectId,
    readAt: Date,
    groupId?: ObjectId,
    session?: ClientSession,
  ): Promise<number> {
    const { notifications } = await getCollections();
    const res = await notifications.updateMany(
      {
        userId,
        ...(groupId ? { groupId } : {}),
        $or: [{ readAt: null }, { readAt: { $exists: false } }],
      },
      { $set: { readAt } },
      { session },
    );
    return res.modifiedCount;
  },
};
