import { ClientSession, Filter, ObjectId } from "mongodb";
import { runAfterSessionCommit } from "@/server/db/client";
import { getCollections, NotificationDoc } from "@/server/db/collections";
import {
  buildTimestampCursorOrFilter,
  encodeTimestampIdCursor,
  TimestampIdCursor,
} from "@/server/db/timestamp-cursor";
import { notificationHub } from "@/server/realtime/notification-hub";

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
    const updated = await notifications.findOneAndUpdate(
      {
        _id: notificationId,
        userId,
        $or: [{ readAt: null }, { readAt: { $exists: false } }],
      },
      { $set: { readAt } },
      { returnDocument: "after", session },
    );
    if (updated) {
      runAfterSessionCommit(session, () => {
        notificationHub.publish(userId.toHexString(), "notification_read");
      });
    }
    return updated;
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
    if (res.modifiedCount > 0) {
      runAfterSessionCommit(session, () => {
        notificationHub.publish(userId.toHexString(), "notifications_read_all");
      });
    }
    return res.modifiedCount;
  },

  async getSyncStatus(
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<{ unreadCount: number; totalCount: number; latestId: string | null }> {
    const { notifications } = await getCollections();
    const [unreadCount, totalCount, latestDoc] = await Promise.all([
      notifications.countDocuments(
        {
          userId,
          $or: [{ readAt: null }, { readAt: { $exists: false } }],
        },
        { session },
      ),
      notifications.countDocuments({ userId }, { session }),
      notifications.findOne(
        { userId },
        { sort: { createdAt: -1, _id: -1 }, projection: { _id: 1 }, session },
      ),
    ]);

    return {
      unreadCount,
      totalCount,
      latestId: latestDoc ? latestDoc._id.toHexString() : null,
    };
  },

  async deleteByIdForUser(
    notificationId: ObjectId,
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<NotificationDoc | null> {
    const { notifications } = await getCollections();
    const deleted = await notifications.findOneAndDelete(
      { _id: notificationId, userId },
      { session },
    );
    if (deleted) {
      runAfterSessionCommit(session, () => {
        notificationHub.publish(userId.toHexString(), "notification_deleted");
      });
    }
    return deleted;
  },

  async deleteByGroupId(
    groupId: ObjectId,
    session?: ClientSession,
  ): Promise<number> {
    const { notifications } = await getCollections();
    const groupIdHex = groupId.toHexString();
    const filter: Filter<NotificationDoc> = {
      $or: [
        { groupId },
        { "metadata.groupId": groupIdHex },
        { "metadata.removedFromGroupId": groupIdHex },
      ],
    };
    const affected = await notifications
      .find(filter, { projection: { userId: 1 }, session })
      .toArray();
    if (affected.length === 0) return 0;

    const affectedUserIds = affected.map((d) => d.userId.toHexString());
    const res = await notifications.deleteMany(filter, { session });
    if (res.deletedCount > 0) {
      runAfterSessionCommit(session, () => {
        notificationHub.publish(affectedUserIds, "group_deleted");
      });
    }
    return res.deletedCount;
  },
};
