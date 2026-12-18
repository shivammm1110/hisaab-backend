import { z } from "zod";
import { isValidCalendarDate } from "@/lib/dates";
import {
  GroupActivityDoc,
  GroupDoc,
  GroupKind,
  GroupMemberDoc,
  GroupStatus,
  GroupType,
  MemberRole,
  MemberStatus,
} from "@/server/db/collections";
import { ComputedGroupBalances, ComputedMemberBalance } from "@/domain/balance";
import { objectIdStringSchema } from "./personal";

export const groupKindSchema = z.enum(["group", "direct"]);

export const groupTypeSchema = z.enum([
  "trip",
  "friends",
  "family",
  "home",
  "event",
  "other",
]);

export const groupStatusSchema = z.enum(["active", "archived", "deleted"]);
export const memberRoleSchema = z.enum(["owner", "admin", "member"]);

export const GROUP_TYPE_DEFAULT_EMOJI: Record<GroupType, string> = {
  trip: "✈️",
  friends: "🎉",
  family: "🏡",
  home: "🛋️",
  event: "🎊",
  other: "✨",
};

const optionalCalendarDateInput = z
  .union([
    z
      .string()
      .trim()
      .refine(
        (v) => v === "" || isValidCalendarDate(v),
        "Invalid YYYY-MM-DD calendar date.",
      )
      .transform((v) => (v === "" ? null : v)),
    z.null(),
  ])
  .optional();

export const listGroupsQuerySchema = z
  .object({
    kind: groupKindSchema.optional(),
    status: groupStatusSchema.optional(),
    q: z
      .string()
      .trim()
      .max(60, "Search query must be at most 60 characters.")
      .optional()
      .transform((v) => (v && v.length > 0 ? v : undefined)),
  })
  .strict();

export const guestMemberInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, "Guest name is required.")
      .max(50, "Guest name must be at most 50 characters."),
    phone: z
      .string()
      .trim()
      .min(1, "Mobile number is required.")
      .max(32, "Mobile number is too long."),
  })
  .strict();

export const createGroupSchema = z
  .object({
    kind: groupKindSchema.default("group"),
    name: z
      .string()
      .trim()
      .max(60, "Group name must be at most 60 characters.")
      .optional()
      .default(""),
    type: groupTypeSchema.default("friends"),
    emoji: z.string().trim().max(16).optional(),
    description: z
      .string()
      .trim()
      .max(240, "Description must be at most 240 characters.")
      .optional()
      .default(""),
    startsOn: optionalCalendarDateInput,
    endsOn: optionalCalendarDateInput,
    memberUserIds: z
      .array(objectIdStringSchema)
      .max(49, "Groups support up to 50 active members including you.")
      .optional()
      .default([]),
    guestMembers: z
      .array(guestMemberInputSchema)
      .max(49, "Groups support up to 50 active members including you.")
      .optional()
      .default([]),
    placeholderMemberNames: z
      .array(
        z
          .string()
          .trim()
          .min(1, "Member name cannot be empty.")
          .max(50, "Member name must be at most 50 characters."),
      )
      .max(49, "Groups support up to 50 active members including you.")
      .optional()
      .default([]),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (d.kind === "group" && d.name.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Group name is required.",
        path: ["name"],
      });
    }
    if (d.kind === "direct" && d.placeholderMemberNames.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "One-to-One splits require a phone number or registered account.",
        path: ["placeholderMemberNames"],
      });
    }
    if (d.startsOn && d.endsOn && d.endsOn < d.startsOn) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "End date cannot be before start date.",
        path: ["endsOn"],
      });
    }
  });

export const updateGroupSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, "Group name is required.")
      .max(60, "Group name must be at most 60 characters.")
      .optional(),
    type: groupTypeSchema.optional(),
    emoji: z.string().trim().max(16).optional(),
    description: z
      .string()
      .trim()
      .max(240, "Description must be at most 240 characters.")
      .optional(),
    startsOn: optionalCalendarDateInput,
    endsOn: optionalCalendarDateInput,
  })
  .strict()
  .refine(
    (d) =>
      d.name !== undefined ||
      d.type !== undefined ||
      d.emoji !== undefined ||
      d.description !== undefined ||
      d.startsOn !== undefined ||
      d.endsOn !== undefined,
    { message: "Provide at least one group field to update." },
  )
  .refine((d) => !(d.startsOn && d.endsOn && d.endsOn < d.startsOn), {
    message: "End date cannot be before start date.",
    path: ["endsOn"],
  });

export const archiveGroupSchema = z
  .object({
    archived: z.boolean(),
  })
  .strict();

export const addPlaceholderMemberSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, "Member name is required.")
      .max(50, "Member name must be at most 50 characters."),
    phone: z
      .string()
      .trim()
      .max(32, "Mobile number is too long.")
      .optional(),
  })
  .strict();

export const addRegisteredMemberSchema = z
  .object({
    userId: objectIdStringSchema,
    customName: z
      .string()
      .trim()
      .max(50, "Custom name must be at most 50 characters.")
      .optional(),
  })
  .strict();

export const updateMemberContactNameSchema = z
  .object({
    name: z
      .string()
      .trim()
      .max(50, "Custom name must be at most 50 characters."),
  })
  .strict();

export const addGroupMemberSchema = z.union([
  addPlaceholderMemberSchema,
  addRegisteredMemberSchema,
]);

export const changeMemberRoleSchema = z
  .object({
    role: memberRoleSchema,
  })
  .strict();

export const transferOwnershipSchema = z
  .object({
    toMemberId: objectIdStringSchema,
  })
  .strict();

export type ListGroupsQuery = z.infer<typeof listGroupsQuerySchema>;
export type CreateGroupInput = z.infer<typeof createGroupSchema>;
export type CreateGroupPayload = z.input<typeof createGroupSchema>;
export type UpdateGroupInput = z.infer<typeof updateGroupSchema>;
export type ArchiveGroupInput = z.infer<typeof archiveGroupSchema>;
export type GuestMemberInput = z.infer<typeof guestMemberInputSchema>;
export type UpdateMemberContactNameInput = z.infer<typeof updateMemberContactNameSchema>;
export type AddPlaceholderMemberInput = z.infer<typeof addPlaceholderMemberSchema>;
export type AddRegisteredMemberInput = z.infer<typeof addRegisteredMemberSchema>;
export type AddGroupMemberInput = z.infer<typeof addGroupMemberSchema>;
export type ChangeMemberRoleInput = z.infer<typeof changeMemberRoleSchema>;
export type TransferOwnershipInput = z.infer<typeof transferOwnershipSchema>;

export interface GroupDto {
  id: string;
  kind: GroupKind;
  name: string;
  type: GroupType;
  emoji: string;
  description: string;
  currency: string;
  status: GroupStatus;
  startsOn: string | null;
  endsOn: string | null;
  createdById: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  deletedByName: string | null;
}

export interface GroupMemberDto {
  id: string;
  groupId: string;
  userId: string | null;
  isPlaceholder: boolean;
  isGuest: boolean;
  guestPhoneMasked: string | null;
  hasCustomName: boolean;
  displayName: string;
  role: MemberRole;
  status: MemberStatus;
  joinedAt: string;
  leftAt: string | null;
}

export interface GroupActivityDto {
  id: string;
  groupId: string;
  actorMemberId: string;
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface GroupListItemDto {
  group: GroupDto;
  callerMember: GroupMemberDto;
  members: GroupMemberDto[];
  totalSpentPaise: number;
  callerNetPaise: number;
  latestExpenseTitle: string | null;
  latestActivityAt: string;
}

export interface GroupDetailDto {
  group: GroupDto;
  callerMember: GroupMemberDto;
  members: GroupMemberDto[];
  balances: {
    groupTotalPaise: number;
    outstandingPaise: number;
    members: ComputedMemberBalance[];
  };
  recentActivities: GroupActivityDto[];
}

export function toGroupDto(doc: GroupDoc): GroupDto {
  const effectiveStatus: GroupStatus =
    doc.deletedAt != null || doc.status === "deleted" ? "deleted" : doc.status;
  return {
    id: doc._id.toHexString(),
    kind: doc.kind ?? "group",
    name: doc.name,
    type: doc.type,
    emoji: doc.emoji,
    description: doc.description,
    currency: doc.currency,
    status: effectiveStatus,
    startsOn: doc.startsOn ?? null,
    endsOn: doc.endsOn ?? null,
    createdById: doc.createdById.toHexString(),
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
    deletedAt: doc.deletedAt ? doc.deletedAt.toISOString() : null,
    deletedByName: doc.deletedByName ?? null,
  };
}

function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const trimmed = phone.trim();
  if (trimmed.length <= 4) return trimmed;
  return `${trimmed.slice(0, trimmed.length - 4).replace(/\d/g, "•")}${trimmed.slice(-4)}`;
}

export function toGroupMemberDto(
  doc: GroupMemberDoc,
  customName?: string | null,
): GroupMemberDto {
  const trimmedCustom = customName?.trim() ?? "";
  return {
    id: doc._id.toHexString(),
    groupId: doc.groupId.toHexString(),
    userId: doc.userId ? doc.userId.toHexString() : null,
    isPlaceholder: doc.userId === null,
    isGuest: doc.userId === null && Boolean(doc.guestPhone || doc.guestUserId),
    guestPhoneMasked: maskPhone(doc.guestPhone),
    hasCustomName: trimmedCustom.length > 0,
    displayName: trimmedCustom.length > 0 ? trimmedCustom : doc.displayNameSnapshot,
    role: doc.role,
    status: doc.status,
    joinedAt: doc.joinedAt.toISOString(),
    leftAt: doc.leftAt ? doc.leftAt.toISOString() : null,
  };
}

export function toGroupActivityDto(doc: GroupActivityDoc): GroupActivityDto {
  return {
    id: doc._id.toHexString(),
    groupId: doc.groupId.toHexString(),
    actorMemberId: doc.actorMemberId.toHexString(),
    action: doc.action,
    entityType: doc.entityType,
    entityId: doc.entityId.toHexString(),
    summary: doc.summary,
    metadata: doc.metadata ?? null,
    createdAt: doc.createdAt.toISOString(),
  };
}

export function toGroupBalancesDto(balances: ComputedGroupBalances) {
  return {
    groupTotalPaise: balances.groupTotalPaise,
    outstandingPaise: balances.outstandingPaise,
    members: balances.members,
  };
}
