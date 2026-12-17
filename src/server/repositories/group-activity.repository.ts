import { ClientSession, Filter, ObjectId } from "mongodb";
import { runAfterSessionCommit } from "@/server/db/client";
import {
  getCollections,
  GroupActivityDoc,
  NotificationDoc,
} from "@/server/db/collections";
import {
  buildTimestampCursorOrFilter,
  encodeTimestampIdCursor,
  TimestampIdCursor,
} from "@/server/db/timestamp-cursor";
import { notificationHub } from "@/server/realtime/notification-hub";

export const groupActivityRepository = {
  async append(
    data: Omit<GroupActivityDoc, "_id">,
    session?: ClientSession,
  ): Promise<GroupActivityDoc> {
    const { groupActivities } = await getCollections();
    const doc: GroupActivityDoc = {
      _id: new ObjectId(),
      ...data,
    };
    await groupActivities.insertOne(doc, { session });
    return doc;
  },

  async listRecentForGroups(
    groupIds: ObjectId[],
    limit = 20,
    session?: ClientSession,
  ): Promise<GroupActivityDoc[]> {
    if (groupIds.length === 0) return [];
    const { groupActivities } = await getCollections();
    return groupActivities
      .find({ groupId: { $in: groupIds } }, { session })
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit)
      .toArray();
  },

  async listRecentForGroup(
    groupId: ObjectId,
    limit = 25,
    session?: ClientSession,
  ): Promise<GroupActivityDoc[]> {
    const { groupActivities } = await getCollections();
    return groupActivities
      .find({ groupId }, { session })
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit)
      .toArray();
  },

  async listPaginatedForGroup(
    options: {
      groupId: ObjectId;
      actions?: readonly string[];
      actorMemberId?: ObjectId;
      cursor?: TimestampIdCursor;
      limit: number;
    },
    session?: ClientSession,
  ): Promise<{ docs: GroupActivityDoc[]; nextCursor: string | null }> {
    const { groupActivities } = await getCollections();
    const andConditions: Filter<GroupActivityDoc>[] = [
      { groupId: options.groupId },
    ];
    if (options.actions && options.actions.length > 0) {
      andConditions.push({ action: { $in: [...options.actions] } });
    }
    if (options.actorMemberId) {
      andConditions.push({ actorMemberId: options.actorMemberId });
    }
    if (options.cursor) {
      andConditions.push(buildTimestampCursorOrFilter(options.cursor));
    }

    const rows = await groupActivities
      .find({ $and: andConditions }, { session })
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

  async enqueueNotification(
    data: Omit<NotificationDoc, "_id">,
    session?: ClientSession,
  ): Promise<NotificationDoc> {
    const { notifications } = await getCollections();
    const doc: NotificationDoc = {
      _id: new ObjectId(),
      ...data,
    };
    await notifications.insertOne(doc, { session });
    runAfterSessionCommit(session, () => {
      notificationHub.publish(data.userId.toHexString(), data.type);
    });
    return doc;
  },

  async enqueueManyNotifications(
    docs: Array<Omit<NotificationDoc, "_id">>,
    session?: ClientSession,
  ): Promise<NotificationDoc[]> {
    if (docs.length === 0) return [];
    const { notifications } = await getCollections();
    const withIds: NotificationDoc[] = docs.map((d) => ({
      _id: new ObjectId(),
      ...d,
    }));
    await notifications.insertMany(withIds, { session });
    const recipientIds = withIds.map((d) => d.userId.toHexString());
    runAfterSessionCommit(session, () => {
      notificationHub.publish(recipientIds, withIds[0]!.type);
    });
    return withIds;
  },

  async markSettlementRequestNotificationsResponded(
    options: {
      settlementId?: ObjectId;
      settlementIds?: readonly ObjectId[];
      groupId?: ObjectId;
      nextStatus: "completed" | "rejected";
      now: Date;
    },
    session: ClientSession,
  ): Promise<void> {
    const filter: Filter<NotificationDoc> = {
      type: "settlement_request",
    };
    if (options.settlementId) {
      filter.entityId = options.settlementId;
    } else if (options.settlementIds) {
      if (options.settlementIds.length === 0) return;
      filter.entityId = { $in: [...options.settlementIds] };
    } else if (options.groupId) {
      filter.groupId = options.groupId;
    } else {
      return;
    }

    const { notifications } = await getCollections();
    const affected = await notifications
      .find(filter, { projection: { userId: 1 }, session })
      .toArray();
    await notifications.updateMany(
      filter,
      {
        $set: {
          readAt: options.now,
          "metadata.status": options.nextStatus,
          "metadata.respondedAt": options.now.toISOString(),
        },
      },
      { session },
    );
    if (affected.length > 0) {
      const recipientIds = affected.map((d) => d.userId.toHexString());
      runAfterSessionCommit(session, () => {
        notificationHub.publish(recipientIds, "settlement_responded");
      });
    }
  },
};
