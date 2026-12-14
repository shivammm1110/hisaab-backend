import { z } from "zod";
import { NotificationDoc } from "@/server/db/collections";
import { GroupActivityDto } from "./group";
import { objectIdStringSchema, paiseAmountSchema } from "./personal";

export const ACTIVITY_CATEGORY_ACTIONS = {
  expense: ["expense_added", "expense_updated", "expense_deleted"],
  settlement: [
    "settlement_requested",
    "settlement_confirmed",
    "settlement_rejected",
    "settlement_recorded",
    "settlement_deleted",
  ],
  member: [
    "member_added",
    "member_joined",
    "member_left",
    "member_removed",
    "member_role_changed",
    "ownership_transferred",
  ],
  group: [
    "group_created",
    "group_updated",
    "group_archived",
    "group_unarchived",
  ],
  invite: ["invite_created", "invite_revoked"],
} as const;

export const activityCategorySchema = z.enum([
  "all",
  "expense",
  "settlement",
  "member",
  "group",
  "invite",
]);

export const listNotificationsQuerySchema = z
  .object({
    unreadOnly: z
      .enum(["true", "false"])
      .optional()
      .transform((v) => v === "true"),
    groupId: objectIdStringSchema.optional(),
    type: z.string().trim().min(1).max(60).optional(),
    cursor: z.string().trim().min(1).max(240).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional().default(30),
  })
  .strict();

export const markAllReadBodySchema = z
  .object({
    groupId: objectIdStringSchema.optional(),
  })
  .strict();

export const listGroupActivityQuerySchema = z
  .object({
    category: activityCategorySchema.optional().default("all"),
    actorMemberId: objectIdStringSchema.optional(),
    cursor: z.string().trim().min(1).max(240).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional().default(30),
  })
  .strict();

export const sendPaymentReminderSchema = z
  .object({
    debtorMemberId: objectIdStringSchema,
    amountPaise: paiseAmountSchema,
  })
  .strict();

export type ActivityCategory = z.infer<typeof activityCategorySchema>;
export type ListNotificationsQuery = z.infer<
  typeof listNotificationsQuerySchema
>;
export type ListNotificationsParams = z.input<
  typeof listNotificationsQuerySchema
>;
export type MarkAllReadBody = z.infer<typeof markAllReadBodySchema>;
export type ListGroupActivityQuery = z.infer<
  typeof listGroupActivityQuerySchema
>;
export type ListGroupActivityParams = z.input<
  typeof listGroupActivityQuerySchema
>;
export type SendPaymentReminderInput = z.infer<
  typeof sendPaymentReminderSchema
>;

export interface NotificationDto {
  id: string;
  userId: string;
  type: string;
  title: string;
  body: string;
  groupId: string | null;
  entityType: string | null;
  entityId: string | null;
  metadata: Record<string, unknown> | null;
  isUnread: boolean;
  readAt: string | null;
  createdAt: string;
}

export interface NotificationsPageDto {
  items: NotificationDto[];
  unreadCount: number;
}

export interface GroupActivityPageDto {
  items: GroupActivityDto[];
}

export function toNotificationDto(doc: NotificationDoc): NotificationDto {
  return {
    id: doc._id.toHexString(),
    userId: doc.userId.toHexString(),
    type: doc.type,
    title: doc.title,
    body: doc.body,
    groupId: doc.groupId ? doc.groupId.toHexString() : null,
    entityType: doc.entityType ?? null,
    entityId: doc.entityId ? doc.entityId.toHexString() : null,
    metadata: doc.metadata ?? null,
    isUnread: doc.readAt == null,
    readAt: doc.readAt ? doc.readAt.toISOString() : null,
    createdAt: doc.createdAt.toISOString(),
  };
}
