import { z } from "zod";
import { GroupInviteDoc } from "@/server/db/collections";
import { objectIdStringSchema } from "./personal";

export const createInviteSchema = z
  .object({
    expiryDays: z
      .number()
      .int("Invite expiry must be a whole number of days.")
      .min(1, "Invite expiry must be 1-30 days.")
      .max(30, "Invite expiry must be 1-30 days.")
      .optional()
      .default(7),
    singleUse: z.boolean().optional().default(false),
    claimMemberId: z.union([objectIdStringSchema, z.null()]).optional(),
  })
  .strict();

export const acceptInviteSchema = z
  .object({
    claimMemberId: z.union([objectIdStringSchema, z.null()]).optional(),
  })
  .strict();

export const inviteTokenSchema = z
  .string()
  .trim()
  .min(16, "Invalid invitation token.")
  .max(256, "Invalid invitation token.");

export type CreateInviteInput = z.infer<typeof createInviteSchema>;
export type CreateInvitePayload = z.input<typeof createInviteSchema>;
export type AcceptInviteInput = z.infer<typeof acceptInviteSchema>;

export interface GroupInviteDto {
  id: string;
  groupId: string;
  createdById: string;
  claimMemberId: string | null;
  expiresAt: string;
  maxUses: number | null;
  useCount: number;
  revokedAt: string | null;
  isExpired: boolean;
  isRevoked: boolean;
  isUsedUp: boolean;
  isUsable: boolean;
  createdAt: string;
}

export interface CreatedInviteDto {
  invite: GroupInviteDto;
  rawToken: string;
  invitePath: string;
}

export interface InvitePlaceholderOptionDto {
  id: string;
  displayName: string;
}

export interface InvitePreviewDto {
  inviteId: string;
  groupId: string;
  groupName: string;
  groupEmoji: string;
  inviterName: string;
  activeMemberCount: number;
  expiresAt: string;
  isExpired: boolean;
  isRevoked: boolean;
  isUsedUp: boolean;
  isUsable: boolean;
  isAlreadyMember: boolean;
  claimMemberName: string | null;
  unclaimedPlaceholders: InvitePlaceholderOptionDto[];
}

export interface AcceptInviteResultDto {
  groupId: string;
  memberId: string;
  alreadyMember: boolean;
  claimedPlaceholder: boolean;
}

export function computeInviteFlags(doc: GroupInviteDoc, now = new Date()) {
  const isExpired = now.getTime() > doc.expiresAt.getTime();
  const isRevoked = doc.revokedAt != null;
  const isUsedUp = doc.maxUses != null && doc.useCount >= doc.maxUses;
  const isUsable = !isExpired && !isRevoked && !isUsedUp;
  return { isExpired, isRevoked, isUsedUp, isUsable };
}

export function toGroupInviteDto(
  doc: GroupInviteDoc,
  now = new Date(),
): GroupInviteDto {
  const flags = computeInviteFlags(doc, now);
  return {
    id: doc._id.toHexString(),
    groupId: doc.groupId.toHexString(),
    createdById: doc.createdById.toHexString(),
    claimMemberId: doc.claimMemberId ? doc.claimMemberId.toHexString() : null,
    expiresAt: doc.expiresAt.toISOString(),
    maxUses: doc.maxUses ?? null,
    useCount: doc.useCount,
    revokedAt: doc.revokedAt ? doc.revokedAt.toISOString() : null,
    ...flags,
    createdAt: doc.createdAt.toISOString(),
  };
}
