import { ClientSession, ObjectId } from "mongodb";
import { orderGroupMembersDeterministic } from "@/domain/balance";
import { AppError } from "@/server/api/errors";
import { AuthenticatedActor } from "@/server/auth/require-user";
import { withFinancialTransaction } from "@/server/db/client";
import { GroupMemberDoc, parseObjectId } from "@/server/db/collections";
import { groupActivityRepository } from "@/server/repositories/group-activity.repository";
import { groupMemberRepository } from "@/server/repositories/group-member.repository";
import { groupRepository } from "@/server/repositories/group.repository";
import {
  generateInviteToken,
  hashInviteToken,
  inviteRepository,
} from "@/server/repositories/invite.repository";
import { userRepository } from "@/server/repositories/user.repository";
import { groupService } from "@/server/services/group.service";
import {
  AcceptInviteInput,
  AcceptInviteResultDto,
  computeInviteFlags,
  CreatedInviteDto,
  CreateInviteInput,
  GroupInviteDto,
  InvitePreviewDto,
  toGroupInviteDto,
} from "@/validation/invite";

const MAX_ACTIVE_GROUP_MEMBERS = 50;

function requireAdminOrOwner(member: GroupMemberDoc): void {
  if (member.role !== "owner" && member.role !== "admin") {
    throw AppError.forbidden(
      "Only a group owner or admin can perform this action.",
    );
  }
}

async function notifyOtherActiveMembers(params: {
  groupId: ObjectId;
  actorUserId: ObjectId;
  title: string;
  body: string;
  entityType: string;
  entityId: ObjectId;
  type: string;
  now: Date;
  session: ClientSession;
}): Promise<void> {
  const activeMembers = await groupMemberRepository.listByGroup(
    params.groupId,
    { activeOnly: true },
    params.session,
  );
  const notifications = activeMembers
    .filter((m) => m.userId !== null && !m.userId.equals(params.actorUserId))
    .map((m) => ({
      userId: m.userId!,
      type: params.type,
      title: params.title,
      body: params.body,
      groupId: params.groupId,
      entityType: params.entityType,
      entityId: params.entityId,
      readAt: null,
      createdAt: params.now,
    }));

  await groupActivityRepository.enqueueManyNotifications(
    notifications,
    params.session,
  );
}

export const inviteService = {
  async listGroupInvites(
    actor: AuthenticatedActor,
    rawGroupId: string,
    options: { activeOnly?: boolean } = { activeOnly: true },
  ): Promise<GroupInviteDto[]> {
    const access = await groupService.requireActiveAccess(
      rawGroupId,
      actor.userId,
      { allowDeleted: true },
    );
    const now = new Date();
    const docs = await inviteRepository.listByGroup(access.group._id, {
      activeOnly: options.activeOnly ?? true,
      now,
    });
    return docs.map((d) => toGroupInviteDto(d, now));
  },

  async createInvite(
    actor: AuthenticatedActor,
    rawGroupId: string,
    input: CreateInviteInput,
  ): Promise<CreatedInviteDto> {
    const claimObjId = input.claimMemberId
      ? parseObjectId(input.claimMemberId, "claimMemberId")
      : null;

    return withFinancialTransaction(async (session) => {
      const access = await groupService.requireActiveAccess(
        rawGroupId,
        actor.userId,
        { requireNotArchived: true },
        session,
      );
      if ((access.group.kind ?? "group") === "direct") {
        throw AppError.badRequest(
          "Invite links are only available for multi-person groups.",
        );
      }
      requireAdminOrOwner(access.member);

      if (claimObjId) {
        const placeholder = await groupMemberRepository.findActiveMemberById(
          access.group._id,
          claimObjId,
          session,
        );
        if (!placeholder || placeholder.userId !== null) {
          throw AppError.validation(
            "Selected placeholder member is no longer unclaimed.",
            { field: "claimMemberId" },
          );
        }
      }

      const { rawToken, tokenHash } = generateInviteToken();
      const now = new Date();
      const expiresAt = new Date(
        now.getTime() + input.expiryDays * 24 * 60 * 60 * 1000,
      );
      const maxUses = input.singleUse || claimObjId !== null ? 1 : null;

      const invite = await inviteRepository.create(
        {
          groupId: access.group._id,
          tokenHash,
          createdById: actor.userId,
          claimMemberId: claimObjId,
          expiresAt,
          maxUses,
          useCount: 0,
          revokedAt: null,
          createdAt: now,
        },
        session,
      );

      await Promise.all([
        groupRepository.touchUpdatedAt(access.group._id, now, session),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: "invite_created",
            entityType: "invite",
            entityId: invite._id,
            summary: `${access.member.displayNameSnapshot} created an invite link`,
            createdAt: now,
          },
          session,
        ),
      ]);

      return {
        invite: toGroupInviteDto(invite, now),
        rawToken,
        invitePath: `/invite/${rawToken}`,
      };
    });
  },

  async revokeInvite(
    actor: AuthenticatedActor,
    rawGroupId: string,
    rawInviteId: string,
  ): Promise<{ revoked: true; id: string }> {
    const inviteId = parseObjectId(rawInviteId, "inviteId");

    return withFinancialTransaction(async (session) => {
      const access = await groupService.requireActiveAccess(
        rawGroupId,
        actor.userId,
        {},
        session,
      );
      requireAdminOrOwner(access.member);

      const now = new Date();
      const revoked = await inviteRepository.revoke(
        access.group._id,
        inviteId,
        now,
        session,
      );
      if (!revoked) {
        throw AppError.notFound("Invite not found.");
      }

      await Promise.all([
        groupRepository.touchUpdatedAt(access.group._id, now, session),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: "invite_revoked",
            entityType: "invite",
            entityId: revoked._id,
            summary: `${access.member.displayNameSnapshot} revoked an invite link`,
            createdAt: now,
          },
          session,
        ),
      ]);

      return { revoked: true, id: revoked._id.toHexString() };
    });
  },

  async previewInvite(
    rawToken: string,
    optionalActor: AuthenticatedActor | null,
  ): Promise<InvitePreviewDto> {
    const tokenHash = hashInviteToken(rawToken);
    const invite = await inviteRepository.findByTokenHash(tokenHash);
    if (!invite) {
      throw AppError.notFound("Invitation link not found.");
    }

    const group = await groupRepository.findActiveGroupById(invite.groupId);
    if (!group) {
      throw AppError.notFound("Group no longer exists.");
    }

    const [inviter, activeMembers] = await Promise.all([
      userRepository.findActiveById(invite.createdById),
      groupMemberRepository.listByGroup(group._id, { activeOnly: true }),
    ]);

    const orderedActive = orderGroupMembersDeterministic(activeMembers);
    const now = new Date();
    const flags = computeInviteFlags(invite, now);

    const isAlreadyMember =
      optionalActor !== null &&
      orderedActive.some(
        (m) => m.userId !== null && m.userId.equals(optionalActor.userId),
      );

    let claimMemberName: string | null = null;
    if (invite.claimMemberId) {
      const reserved = orderedActive.find(
        (m) => m._id.equals(invite.claimMemberId!) && m.userId === null,
      );
      if (reserved) {
        claimMemberName = reserved.displayNameSnapshot;
      }
    }

    const unclaimedPlaceholders =
      optionalActor !== null &&
      flags.isUsable &&
      !isAlreadyMember &&
      !invite.claimMemberId
        ? orderedActive
            .filter((m) => m.userId === null)
            .map((m) => ({
              id: m._id.toHexString(),
              displayName: m.displayNameSnapshot,
            }))
        : [];

    return {
      inviteId: invite._id.toHexString(),
      groupId: group._id.toHexString(),
      groupName: group.name,
      groupEmoji: group.emoji,
      inviterName: inviter?.name ?? "Group admin",
      activeMemberCount: orderedActive.length,
      expiresAt: invite.expiresAt.toISOString(),
      ...flags,
      isAlreadyMember,
      claimMemberName,
      unclaimedPlaceholders,
    };
  },

  async acceptInvite(
    actor: AuthenticatedActor,
    rawToken: string,
    input: AcceptInviteInput,
  ): Promise<AcceptInviteResultDto> {
    const tokenHash = hashInviteToken(rawToken);
    const requestedClaimId = input.claimMemberId
      ? parseObjectId(input.claimMemberId, "claimMemberId")
      : null;

    return withFinancialTransaction(async (session) => {
      const now = new Date();
      const invite = await inviteRepository.findByTokenHash(tokenHash, session);
      if (!invite) {
        throw AppError.notFound("Invitation link not found.");
      }

      const group = await groupRepository.findActiveGroupById(
        invite.groupId,
        session,
      );
      if (!group) {
        throw AppError.notFound("Group no longer exists.");
      }

      const existingMember = await inviteRepository.findMemberByGroupAndUser(
        group._id,
        actor.userId,
        session,
      );
      if (existingMember && existingMember.status === "active") {
        return {
          groupId: group._id.toHexString(),
          memberId: existingMember._id.toHexString(),
          alreadyMember: true,
          claimedPlaceholder: false,
        };
      }

      const flags = computeInviteFlags(invite, now);
      if (!flags.isUsable) {
        throw AppError.inviteUnusable(
          flags.isRevoked
            ? "This invitation link has been revoked."
            : flags.isExpired
              ? "This invitation link has expired."
              : "This invitation link has reached its usage limit.",
        );
      }

      if (
        invite.claimMemberId &&
        requestedClaimId &&
        !invite.claimMemberId.equals(requestedClaimId)
      ) {
        throw AppError.inviteUnusable(
          "This invitation link is reserved for a specific member.",
        );
      }

      const resolvedClaimId = invite.claimMemberId ?? requestedClaimId;
      if (resolvedClaimId && existingMember) {
        throw AppError.inviteUnusable(
          "You already have a previous profile in this group. Join without claiming a placeholder to restore your history.",
        );
      }

      if (!resolvedClaimId) {
        const activeCount = await groupMemberRepository.countActiveMembers(
          group._id,
          session,
        );
        if (activeCount >= MAX_ACTIVE_GROUP_MEMBERS) {
          throw AppError.inviteUnusable(
            `This group has reached the ${MAX_ACTIVE_GROUP_MEMBERS}-member limit.`,
          );
        }
      }

      const consumedInvite = await inviteRepository.incrementUseAtomic(
        invite._id,
        invite.maxUses,
        now,
        session,
      );
      if (!consumedInvite) {
        throw AppError.inviteUnusable("This invitation link is no longer usable.");
      }

      let joinedMember: GroupMemberDoc;
      let claimedPlaceholder = false;

      if (resolvedClaimId) {
        const claimed = await inviteRepository.claimPlaceholderAtomic(
          {
            groupId: group._id,
            placeholderMemberId: resolvedClaimId,
            userId: actor.userId,
            displayNameSnapshot: actor.user.name,
            inviteId: invite._id,
          },
          session,
        );
        if (!claimed) {
          throw AppError.inviteUnusable(
            "That placeholder member has already been claimed.",
          );
        }
        joinedMember = claimed;
        claimedPlaceholder = true;
      } else if (existingMember) {
        const reactivated = await inviteRepository.reactivateFormerMember(
          {
            groupId: group._id,
            memberId: existingMember._id,
            displayNameSnapshot: actor.user.name,
            inviteId: invite._id,
          },
          session,
        );
        if (!reactivated) {
          throw AppError.inviteUnusable("Could not restore group membership.");
        }
        joinedMember = reactivated;
      } else {
        joinedMember = await groupMemberRepository.insertMember(
          {
            groupId: group._id,
            userId: actor.userId,
            placeholderName: null,
            displayNameSnapshot: actor.user.name,
            role: "member",
            status: "active",
            joinedAt: now,
            leftAt: null,
            joinedViaInviteId: invite._id,
            addedByUserId: null,
          },
          session,
        );
      }

      await Promise.all([
        groupRepository.touchUpdatedAt(group._id, now, session),
        groupActivityRepository.append(
          {
            groupId: group._id,
            actorMemberId: joinedMember._id,
            action: "member_joined",
            entityType: "member",
            entityId: joinedMember._id,
            summary: `${actor.user.name} joined the group via invite`,
            createdAt: now,
          },
          session,
        ),
        notifyOtherActiveMembers({
          groupId: group._id,
          actorUserId: actor.userId,
          type: "member_joined",
          title: `New member in ${group.name}`,
          body: `${actor.user.name} joined the group.`,
          entityType: "members",
          entityId: joinedMember._id,
          now,
          session,
        }),
      ]);

      return {
        groupId: group._id.toHexString(),
        memberId: joinedMember._id.toHexString(),
        alreadyMember: false,
        claimedPlaceholder,
      };
    });
  },
};
