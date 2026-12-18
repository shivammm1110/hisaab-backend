import { assertValidPaise, formatInr } from "@/domain/money";
import { AppError } from "@/server/api/errors";
import { enforceRateLimit } from "@/server/api/rate-limit";
import { AuthenticatedActor } from "@/server/auth/require-user";
import { parseObjectId } from "@/server/db/collections";
import { decodeTimestampIdCursor } from "@/server/db/timestamp-cursor";
import { groupActivityRepository } from "@/server/repositories/group-activity.repository";
import { groupMemberRepository } from "@/server/repositories/group-member.repository";
import { notificationRepository } from "@/server/repositories/notification.repository";
import { groupService } from "@/server/services/group.service";
import { toGroupActivityDto } from "@/validation/group";
import {
  ACTIVITY_CATEGORY_ACTIONS,
  GroupActivityPageDto,
  ListGroupActivityQuery,
  ListNotificationsQuery,
  MarkAllReadBody,
  NotificationDto,
  NotificationsPageDto,
  SendPaymentReminderInput,
  toNotificationDto,
} from "@/validation/notification";

export const notificationService = {
  async listUserNotifications(
    actor: AuthenticatedActor,
    query: ListNotificationsQuery,
  ): Promise<{ page: NotificationsPageDto; nextCursor: string | null }> {
    const groupId = query.groupId
      ? parseObjectId(query.groupId, "groupId")
      : undefined;
    const cursor = query.cursor
      ? decodeTimestampIdCursor(query.cursor)
      : undefined;

    const [{ docs, nextCursor }, unreadCount] = await Promise.all([
      notificationRepository.listPaginated({
        userId: actor.userId,
        unreadOnly: query.unreadOnly,
        groupId,
        type: query.type,
        cursor,
        limit: query.limit,
      }),
      notificationRepository.countUnread(actor.userId),
    ]);

    return {
      page: {
        items: docs.map(toNotificationDto),
        unreadCount,
      },
      nextCursor,
    };
  },

  async markNotificationRead(
    actor: AuthenticatedActor,
    rawNotificationId: string,
  ): Promise<{ notification: NotificationDto; unreadCount: number }> {
    const notificationId = parseObjectId(rawNotificationId, "notificationId");
    const existing = await notificationRepository.findByIdForUser(
      notificationId,
      actor.userId,
    );
    if (!existing) {
      throw AppError.notFound("Notification not found.");
    }

    let finalDoc = existing;
    if (existing.readAt == null) {
      const updated = await notificationRepository.markReadForUser(
        notificationId,
        actor.userId,
        new Date(),
      );
      if (updated) {
        finalDoc = updated;
      }
    }

    const unreadCount = await notificationRepository.countUnread(actor.userId);
    return {
      notification: toNotificationDto(finalDoc),
      unreadCount,
    };
  },

  async getUnreadStatus(
    actor: AuthenticatedActor,
  ): Promise<{ unreadCount: number; totalCount: number; latestId: string | null }> {
    return notificationRepository.getSyncStatus(actor.userId);
  },

  async deleteNotification(
    actor: AuthenticatedActor,
    rawNotificationId: string,
  ): Promise<{ deleted: true; id: string; unreadCount: number }> {
    const notificationId = parseObjectId(rawNotificationId, "notificationId");
    const deleted = await notificationRepository.deleteByIdForUser(
      notificationId,
      actor.userId,
    );
    if (!deleted) {
      throw AppError.notFound("Notification not found.");
    }
    const unreadCount = await notificationRepository.countUnread(actor.userId);
    return {
      deleted: true,
      id: deleted._id.toHexString(),
      unreadCount,
    };
  },

  async markAllNotificationsRead(
    actor: AuthenticatedActor,
    body: MarkAllReadBody,
  ): Promise<{ markedCount: number; unreadCount: number }> {
    const groupId = body.groupId
      ? parseObjectId(body.groupId, "groupId")
      : undefined;
    const markedCount = await notificationRepository.markAllReadForUser(
      actor.userId,
      new Date(),
      groupId,
    );
    const unreadCount = await notificationRepository.countUnread(actor.userId);
    return { markedCount, unreadCount };
  },

  async listGroupActivities(
    actor: AuthenticatedActor,
    rawGroupId: string,
    query: ListGroupActivityQuery,
  ): Promise<{ page: GroupActivityPageDto; nextCursor: string | null }> {
    const access = await groupService.requireActiveAccess(
      rawGroupId,
      actor.userId,
      { allowDeleted: true },
    );

    const actions =
      query.category && query.category !== "all"
        ? ACTIVITY_CATEGORY_ACTIONS[query.category]
        : undefined;
    const actorMemberId = query.actorMemberId
      ? parseObjectId(query.actorMemberId, "actorMemberId")
      : undefined;
    const cursor = query.cursor
      ? decodeTimestampIdCursor(query.cursor)
      : undefined;

    const { docs, nextCursor } =
      await groupActivityRepository.listPaginatedForGroup({
        groupId: access.group._id,
        actions,
        actorMemberId,
        cursor,
        limit: query.limit,
      });

    return {
      page: {
        items: docs.map(toGroupActivityDto),
      },
      nextCursor,
    };
  },

  async sendPaymentReminder(
    actor: AuthenticatedActor,
    rawGroupId: string,
    input: SendPaymentReminderInput,
  ): Promise<{ sent: true; notificationId: string }> {
    const debtorMemberId = parseObjectId(
      input.debtorMemberId,
      "debtorMemberId",
    );
    assertValidPaise(input.amountPaise, "amountPaise");

    const access = await groupService.requireActiveAccess(
      rawGroupId,
      actor.userId,
    );

    const target = await groupMemberRepository.findActiveMemberById(
      access.group._id,
      debtorMemberId,
    );
    if (!target) {
      throw AppError.notFound("Member not found.");
    }
    if (target.userId === null) {
      if (target.guestUserId || target.guestPhone) {
        throw AppError.badRequest(
          `${target.displayNameSnapshot} is a guest member who hasn't joined Hisaab yet. Share an invite link so they can sign up with their mobile number and receive reminders.`,
        );
      }
      throw AppError.badRequest(
        `${target.displayNameSnapshot} is a name-only member without an account yet. Invite them to send reminders.`,
      );
    }
    if (target.userId.equals(actor.userId)) {
      throw AppError.badRequest(
        "You cannot send a payment reminder to yourself.",
      );
    }

    enforceRateLimit(
      `reminder:${actor.userId.toHexString()}:${access.group._id.toHexString()}:${target._id.toHexString()}`,
      5,
      60_000,
    );

    const isDirect = (access.group.kind ?? "group") === "direct";
    const created = await groupActivityRepository.enqueueNotification({
      userId: target.userId,
      type: "payment_reminder",
      title: isDirect
        ? `Balance reminder from ${access.member.displayNameSnapshot}`
        : `Balance reminder · ${access.group.name}`,
      body: `${access.member.displayNameSnapshot} sent a gentle reminder for ${formatInr(input.amountPaise)}`,
      groupId: access.group._id,
      entityType: "balances",
      entityId: access.group._id,
      readAt: null,
      createdAt: new Date(),
    });

    return {
      sent: true,
      notificationId: created._id.toHexString(),
    };
  },
};
