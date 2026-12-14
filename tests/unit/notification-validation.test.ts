import { describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { AppError } from "@/server/api/errors";
import {
  decodeTimestampIdCursor,
  encodeTimestampIdCursor,
} from "@/server/db/timestamp-cursor";
import {
  listGroupActivityQuerySchema,
  listNotificationsQuerySchema,
  markAllReadBodySchema,
  sendPaymentReminderSchema,
  toNotificationDto,
} from "@/validation/notification";

describe("Module M7: Notification & activity validation & cursors", () => {
  it("round-trips timestamp-id pagination cursors and rejects invalid cursors", () => {
    const now = new Date("2026-12-12T10:15:30.123Z");
    const id = new ObjectId();
    const encoded = encodeTimestampIdCursor(now, id);
    const decoded = decodeTimestampIdCursor(encoded);

    expect(decoded.createdAt.toISOString()).toBe(now.toISOString());
    expect(decoded.id.toHexString()).toBe(id.toHexString());

    expect(() => decodeTimestampIdCursor("not-valid-base64")).toThrowError(
      AppError,
    );
  });

  it("validates strict M7 Zod schemas and maps NotificationDto", () => {
    const groupId = new ObjectId().toHexString();
    const memberId = new ObjectId().toHexString();

    expect(
      listNotificationsQuerySchema.parse({
        unreadOnly: "true",
        groupId,
        limit: "15",
      }),
    ).toEqual({
      unreadOnly: true,
      groupId,
      limit: 15,
    });

    expect(
      listGroupActivityQuerySchema.parse({
        category: "expense",
      }),
    ).toEqual({
      category: "expense",
      limit: 30,
    });

    expect(
      listGroupActivityQuerySchema.safeParse({ category: "invalid" }).success,
    ).toBe(false);

    expect(markAllReadBodySchema.parse({})).toEqual({});
    expect(markAllReadBodySchema.safeParse({ extra: 1 }).success).toBe(false);

    expect(
      sendPaymentReminderSchema.safeParse({
        debtorMemberId: memberId,
        amountPaise: 5000,
      }).success,
    ).toBe(true);
    expect(
      sendPaymentReminderSchema.safeParse({
        debtorMemberId: memberId,
        amountPaise: 0,
      }).success,
    ).toBe(false);

    const userId = new ObjectId();
    const nId = new ObjectId();
    const createdAt = new Date("2026-12-12T08:00:00.000Z");
    const dto = toNotificationDto({
      _id: nId,
      userId,
      type: "payment_reminder",
      title: "Balance reminder",
      body: "Please settle ₹50.00",
      groupId: null,
      entityType: null,
      entityId: null,
      readAt: null,
      createdAt,
    });
    expect(dto.id).toBe(nId.toHexString());
    expect(dto.isUnread).toBe(true);
    expect(dto.readAt).toBeNull();
  });
});
