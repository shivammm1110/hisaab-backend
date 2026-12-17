import { ClientSession, ObjectId } from "mongodb";
import {
  computeGroupBalances,
  getMemberNetPaise,
  orderGroupMembersDeterministic,
} from "@/domain/balance";
import { formatInr } from "@/domain/money";
import { buildSettlementPlan, SettlementPlanStep } from "@/domain/settlement";
import { AppError } from "@/server/api/errors";
import { AuthenticatedActor } from "@/server/auth/require-user";
import { withFinancialTransaction } from "@/server/db/client";
import {
  GroupDoc,
  GroupMemberDoc,
  MemberRole,
  parseObjectId,
} from "@/server/db/collections";
import { groupActivityRepository } from "@/server/repositories/group-activity.repository";
import { groupMemberRepository } from "@/server/repositories/group-member.repository";
import {
  GroupAccessContext,
  groupRepository,
  GroupSyncRawBundle,
} from "@/server/repositories/group.repository";
import { notificationRepository } from "@/server/repositories/notification.repository";
import { settlementRepository } from "@/server/repositories/settlement.repository";
import { userRepository } from "@/server/repositories/user.repository";
import {
  GroupExpenseDto,
  GroupSettlementDto,
  toGroupExpenseDto,
  toGroupSettlementDto,
} from "@/validation/expense-settlement";
import {
  AddGroupMemberInput,
  AddPlaceholderMemberInput,
  ArchiveGroupInput,
  ChangeMemberRoleInput,
  CreateGroupInput,
  GROUP_TYPE_DEFAULT_EMOJI,
  GroupActivityDto,
  GroupDetailDto,
  GroupDto,
  GroupListItemDto,
  GroupMemberDto,
  ListGroupsQuery,
  toGroupActivityDto,
  toGroupBalancesDto,
  toGroupDto,
  toGroupMemberDto,
  TransferOwnershipInput,
  UpdateGroupInput,
} from "@/validation/group";
import { GroupInviteDto, toGroupInviteDto } from "@/validation/invite";
import type { ComputedMemberBalance } from "@/domain/balance";

export interface GroupSyncSnapshotDto {
  group: GroupDto;
  callerMember: GroupMemberDto;
  members: GroupMemberDto[];
  balances: {
    groupTotalPaise: number;
    outstandingPaise: number;
    members: ComputedMemberBalance[];
    settlementPlan: SettlementPlanStep[];
  };
  expenses: GroupExpenseDto[];
  settlements: GroupSettlementDto[];
  invites: GroupInviteDto[];
  activities: GroupActivityDto[];
}

function buildGroupSyncSnapshot(
  bundle: GroupSyncRawBundle,
  now: Date,
): GroupSyncSnapshotDto {
  const orderedMembers = orderGroupMembersDeterministic(bundle.allMembers);
  const balances = computeGroupBalances({
    members: orderedMembers,
    expenses: bundle.expenses,
    settlements: bundle.settlements,
  });
  const baseBalances = toGroupBalancesDto(balances);
  const settlementPlan = buildSettlementPlan(balances.members);

  return {
    group: toGroupDto(bundle.group),
    callerMember: toGroupMemberDto(bundle.callerMember),
    members: orderedMembers.map(toGroupMemberDto),
    balances: {
      ...baseBalances,
      settlementPlan,
    },
    expenses: bundle.expenses.map((e) => toGroupExpenseDto(e)),
    settlements: bundle.settlements.map(toGroupSettlementDto),
    invites: bundle.invites.map((inv) => toGroupInviteDto(inv, now)),
    activities: bundle.activities.map(toGroupActivityDto),
  };
}

const MAX_ACTIVE_GROUP_MEMBERS = 50;

function requireAdminOrOwner(member: GroupMemberDoc): void {
  if (member.role !== "owner" && member.role !== "admin") {
    throw AppError.forbidden(
      "Only a group owner or admin can perform this action.",
    );
  }
}

function requireMultiPersonGroup(group: GroupDoc): void {
  if ((group.kind ?? "group") === "direct") {
    throw AppError.badRequest(
      "This action is only available for multi-person groups.",
    );
  }
}

function computeLatestActivityAt(params: {
  groupUpdatedAt: Date;
  expenses: readonly { createdAt: Date }[];
  settlements: readonly { updatedAt?: Date; createdAt: Date }[];
}): string {
  let latestMs = params.groupUpdatedAt.getTime();
  for (const e of params.expenses) {
    const t = e.createdAt.getTime();
    if (t > latestMs) latestMs = t;
  }
  for (const s of params.settlements) {
    const t = (s.updatedAt ?? s.createdAt).getTime();
    if (t > latestMs) latestMs = t;
  }
  return new Date(latestMs).toISOString();
}

export const groupService = {
  /**
   * Shared membership guard for all group-scoped modules (M3, M5, M6, M7, M8).
   * Always returns 404 NOT_FOUND to non-members so group existence is never leaked.
   */
  async requireActiveAccess(
    rawGroupId: string,
    userId: ObjectId,
    options: { requireNotArchived?: boolean } = {},
    session?: ClientSession,
  ): Promise<GroupAccessContext> {
    const groupId = parseObjectId(rawGroupId, "groupId");
    const access = await groupRepository.findActiveMembership(
      groupId,
      userId,
      session,
    );
    if (!access) {
      throw AppError.notFound("Group not found.");
    }
    if (options.requireNotArchived && access.group.status === "archived") {
      throw AppError.groupArchived();
    }
    return access;
  },

  async listGroups(
    actor: AuthenticatedActor,
    query: ListGroupsQuery,
  ): Promise<GroupListItemDto[]> {
    const bundles = await groupRepository.listActiveGroupsForUser(
      actor.userId,
      {
        kind: query.kind,
        status: query.status,
        q: query.q,
      },
    );

    return bundles.map((b) => {
      const balances = computeGroupBalances({
        members: b.allMembers,
        expenses: b.expenses,
        settlements: b.settlements,
      });
      const activeOrdered = orderGroupMembersDeterministic(
        b.allMembers.filter((m) => m.status === "active"),
      );
      return {
        group: toGroupDto(b.group),
        callerMember: toGroupMemberDto(b.callerMember),
        members: activeOrdered.map(toGroupMemberDto),
        totalSpentPaise: balances.groupTotalPaise,
        callerNetPaise: getMemberNetPaise(
          balances,
          b.callerMember._id.toHexString(),
        ),
        latestExpenseTitle: b.expenses[0]?.title ?? null,
        latestActivityAt: computeLatestActivityAt({
          groupUpdatedAt: b.group.updatedAt,
          expenses: b.expenses,
          settlements: b.settlements,
        }),
      };
    });
  },

  async getGroupDetail(
    actor: AuthenticatedActor,
    rawGroupId: string,
  ): Promise<GroupDetailDto> {
    const access = await this.requireActiveAccess(rawGroupId, actor.userId);
    const [bundle, recentActivities] = await Promise.all([
      groupRepository.findGroupLedgerBundle(access.group._id),
      groupActivityRepository.listRecentForGroup(access.group._id, 25),
    ]);

    const orderedMembers = orderGroupMembersDeterministic(bundle.members);
    const balances = computeGroupBalances({
      members: orderedMembers,
      expenses: bundle.expenses,
      settlements: bundle.settlements,
    });

    return {
      group: toGroupDto(access.group),
      callerMember: toGroupMemberDto(access.member),
      members: orderedMembers.map(toGroupMemberDto),
      balances: toGroupBalancesDto(balances),
      recentActivities: recentActivities.map(toGroupActivityDto),
    };
  },

  async syncAllGroups(
    actor: AuthenticatedActor,
  ): Promise<GroupSyncSnapshotDto[]> {
    const bundles = await groupRepository.listSyncBundlesForUser(actor.userId);
    const now = new Date();
    return bundles.map((bundle) => buildGroupSyncSnapshot(bundle, now));
  },

  async syncGroupDetail(
    actor: AuthenticatedActor,
    rawGroupId: string,
  ): Promise<GroupSyncSnapshotDto> {
    const access = await this.requireActiveAccess(rawGroupId, actor.userId);
    const bundle = await groupRepository.findGroupSyncBundle(
      access.group,
      access.member,
    );
    return buildGroupSyncSnapshot(bundle, new Date());
  },

  async createGroup(
    actor: AuthenticatedActor,
    input: CreateGroupInput,
  ): Promise<GroupDetailDto> {
    const kind = input.kind ?? "group";
    const actorIdHex = actor.userId.toHexString();
    const uniqueMemberUserIds = Array.from(
      new Set(input.memberUserIds.filter((id) => id !== actorIdHex)),
    );
    const cleanedPlaceholders = input.placeholderMemberNames
      .map((n) => n.trim())
      .filter((n) => n.length > 0);

    if (kind === "direct") {
      if (uniqueMemberUserIds.length !== 1 || cleanedPlaceholders.length > 0) {
        throw AppError.validation(
          "Select 1 registered friend to start a 1-to-1 split.",
          { field: "memberUserIds" },
        );
      }
    } else if (input.name.trim().length === 0) {
      throw AppError.validation("Group name is required.", { field: "name" });
    }

    if (
      1 + uniqueMemberUserIds.length + cleanedPlaceholders.length >
      MAX_ACTIVE_GROUP_MEMBERS
    ) {
      throw AppError.validation(
        `Groups support up to ${MAX_ACTIVE_GROUP_MEMBERS} active members.`,
        { field: "placeholderMemberNames" },
      );
    }

    const effectiveType = kind === "direct" ? "friends" : input.type;
    const emoji =
      kind === "direct"
        ? "💬"
        : input.emoji && input.emoji.length > 0
          ? input.emoji
          : GROUP_TYPE_DEFAULT_EMOJI[effectiveType];

    return withFinancialTransaction(async (session) => {
      const requestedUserObjIds = uniqueMemberUserIds.map((id) =>
        parseObjectId(id, "memberUserIds"),
      );
      const registeredUsers = await userRepository.findManyActiveByIds(
        requestedUserObjIds,
        session,
      );
      const registeredById = new Map(
        registeredUsers.map((u) => [u._id.toHexString(), u]),
      );
      const orderedRegistered = uniqueMemberUserIds.map((id) => {
        const match = registeredById.get(id);
        if (!match) {
          throw AppError.validation(
            "One or more selected users were not found.",
            { field: "memberUserIds" },
          );
        }
        return match;
      });

      if (kind === "direct") {
        const friend = orderedRegistered[0]!;
        const existingDirect = await groupRepository.findActiveDirectBetweenUsers(
          actor.userId,
          friend._id,
          session,
        );
        if (existingDirect) {
          let effectiveGroup = existingDirect.group;
          if (effectiveGroup.status === "archived") {
            const unarchived = await groupRepository.setStatus(
              effectiveGroup._id,
              "active",
              session,
            );
            if (unarchived) effectiveGroup = unarchived;
          }
          const [bundle, recentActivities] = await Promise.all([
            groupRepository.findGroupLedgerBundle(effectiveGroup._id, session),
            groupActivityRepository.listRecentForGroup(
              effectiveGroup._id,
              25,
              session,
            ),
          ]);
          const orderedMembers = orderGroupMembersDeterministic(bundle.members);
          const balances = computeGroupBalances({
            members: orderedMembers,
            expenses: bundle.expenses,
            settlements: bundle.settlements,
          });
          return {
            group: toGroupDto(effectiveGroup),
            callerMember: toGroupMemberDto(existingDirect.member),
            members: orderedMembers.map(toGroupMemberDto),
            balances: toGroupBalancesDto(balances),
            recentActivities: recentActivities.map(toGroupActivityDto),
          };
        }
      }

      const now = new Date();
      const groupName =
        kind === "direct"
          ? input.name.trim() || `${actor.user.name} & ${orderedRegistered[0]!.name}`
          : input.name.trim();
      const group = await groupRepository.createGroup(
        {
          name: groupName,
          kind,
          type: effectiveType,
          emoji,
          description: input.description ?? "",
          currency: "INR",
          status: "active",
          startsOn: kind === "direct" ? null : (input.startsOn ?? null),
          endsOn: kind === "direct" ? null : (input.endsOn ?? null),
          createdById: actor.userId,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
        session,
      );

      const memberInputs: Array<Omit<GroupMemberDoc, "_id">> = [
        {
          groupId: group._id,
          userId: actor.userId,
          placeholderName: null,
          displayNameSnapshot: actor.user.name,
          role: "owner",
          status: "active",
          joinedAt: now,
          leftAt: null,
          joinedViaInviteId: null,
          addedByUserId: actor.userId,
        },
        ...orderedRegistered.map((u, idx) => ({
          groupId: group._id,
          userId: u._id,
          placeholderName: null,
          displayNameSnapshot: u.name,
          role: "member" as MemberRole,
          status: "active" as const,
          joinedAt: new Date(now.getTime() + idx + 1),
          leftAt: null,
          joinedViaInviteId: null,
          addedByUserId: actor.userId,
        })),
        ...cleanedPlaceholders.map((memberName, idx) => ({
          groupId: group._id,
          userId: null,
          placeholderName: memberName,
          displayNameSnapshot: memberName,
          role: "member" as MemberRole,
          status: "active" as const,
          joinedAt: new Date(
            now.getTime() + orderedRegistered.length + idx + 1,
          ),
          leftAt: null,
          joinedViaInviteId: null,
          addedByUserId: actor.userId,
        })),
      ];

      const insertedMembers = await groupMemberRepository.insertManyMembers(
        memberInputs,
        session,
      );
      const ownerMember = insertedMembers[0]!;

      const notifications = orderedRegistered.map((u, idx) => ({
        userId: u._id,
        type: "member_joined",
        title:
          kind === "direct" ? "New 1-to-1 split" : `Added to ${group.name}`,
        body:
          kind === "direct"
            ? `${actor.user.name} started a 1-to-1 split with you.`
            : `${actor.user.name} added you to this group.`,
        groupId: group._id,
        entityType: kind === "direct" ? "balances" : "members",
        entityId:
          kind === "direct" ? group._id : insertedMembers[idx + 1]!._id,
        readAt: null,
        createdAt: now,
      }));

      const [createdActivity] = await Promise.all([
        groupActivityRepository.append(
          {
            groupId: group._id,
            actorMemberId: ownerMember._id,
            action: "group_created",
            entityType: "group",
            entityId: group._id,
            summary:
              kind === "direct"
                ? `${actor.user.name} started a 1-to-1 split with ${orderedRegistered[0]!.name}`
                : `${actor.user.name} created ${group.name}`,
            createdAt: now,
          },
          session,
        ),
        groupActivityRepository.enqueueManyNotifications(notifications, session),
      ]);

      const balances = computeGroupBalances({
        members: insertedMembers,
        expenses: [],
        settlements: [],
      });

      return {
        group: toGroupDto(group),
        callerMember: toGroupMemberDto(ownerMember),
        members: insertedMembers.map(toGroupMemberDto),
        balances: toGroupBalancesDto(balances),
        recentActivities: [toGroupActivityDto(createdActivity)],
      };
    });
  },

  async updateGroup(
    actor: AuthenticatedActor,
    rawGroupId: string,
    input: UpdateGroupInput,
  ): Promise<GroupDto> {
    return withFinancialTransaction(async (session) => {
      const access = await this.requireActiveAccess(
        rawGroupId,
        actor.userId,
        {},
        session,
      );
      requireAdminOrOwner(access.member);
      requireMultiPersonGroup(access.group);

      const nextType = input.type ?? access.group.type;
      const nextStartsOn =
        input.startsOn !== undefined ? input.startsOn : access.group.startsOn;
      const nextEndsOn =
        input.endsOn !== undefined ? input.endsOn : access.group.endsOn;

      if (nextStartsOn && nextEndsOn && nextEndsOn < nextStartsOn) {
        throw AppError.validation("End date cannot be before start date.", {
          field: "endsOn",
        });
      }

      const nextEmoji =
        input.emoji !== undefined
          ? input.emoji.length > 0
            ? input.emoji
            : GROUP_TYPE_DEFAULT_EMOJI[nextType]
          : undefined;

      const updated = await groupRepository.updateGroup(
        access.group._id,
        {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.type !== undefined ? { type: input.type } : {}),
          ...(nextEmoji !== undefined ? { emoji: nextEmoji } : {}),
          ...(input.description !== undefined
            ? { description: input.description }
            : {}),
          ...(input.startsOn !== undefined ? { startsOn: input.startsOn } : {}),
          ...(input.endsOn !== undefined ? { endsOn: input.endsOn } : {}),
        },
        session,
      );

      if (!updated) {
        throw AppError.notFound("Group not found.");
      }

      await groupActivityRepository.append(
        {
          groupId: updated._id,
          actorMemberId: access.member._id,
          action: "group_updated",
          entityType: "group",
          entityId: updated._id,
          summary: `${access.member.displayNameSnapshot} updated group details`,
          createdAt: updated.updatedAt,
        },
        session,
      );

      return toGroupDto(updated);
    });
  },

  async setGroupArchived(
    actor: AuthenticatedActor,
    rawGroupId: string,
    input: ArchiveGroupInput,
  ): Promise<GroupDto> {
    return withFinancialTransaction(async (session) => {
      const access = await this.requireActiveAccess(
        rawGroupId,
        actor.userId,
        {},
        session,
      );
      requireAdminOrOwner(access.member);

      const targetStatus = input.archived ? "archived" : "active";
      const updated = await groupRepository.setStatus(
        access.group._id,
        targetStatus,
        session,
      );
      if (!updated) {
        throw AppError.notFound("Group not found.");
      }

      await groupActivityRepository.append(
        {
          groupId: updated._id,
          actorMemberId: access.member._id,
          action: input.archived ? "group_archived" : "group_unarchived",
          entityType: "group",
          entityId: updated._id,
          summary: input.archived
            ? `${access.member.displayNameSnapshot} archived the group`
            : `${access.member.displayNameSnapshot} unarchived the group`,
          createdAt: updated.updatedAt,
        },
        session,
      );

      return toGroupDto(updated);
    });
  },

  async deleteGroup(
    actor: AuthenticatedActor,
    rawGroupId: string,
  ): Promise<{ deleted: true; id: string }> {
    return withFinancialTransaction(async (session) => {
      const access = await this.requireActiveAccess(
        rawGroupId,
        actor.userId,
        {},
        session,
      );
      if (access.member.role !== "owner") {
        throw AppError.forbidden("Only the group owner can delete this group.");
      }

      const now = new Date();
      const deleted = await groupRepository.softDelete(
        access.group._id,
        session,
      );
      if (!deleted) {
        throw AppError.notFound("Group not found.");
      }

      await Promise.all([
        settlementRepository.rejectPending(
          {
            groupId: access.group._id,
            respondedByMemberId: access.member._id,
            now,
          },
          session,
        ),
        notificationRepository.deleteByGroupId(access.group._id, session),
      ]);

      return { deleted: true, id: deleted._id.toHexString() };
    });
  },

  async listMembers(
    actor: AuthenticatedActor,
    rawGroupId: string,
  ): Promise<GroupMemberDto[]> {
    const access = await this.requireActiveAccess(rawGroupId, actor.userId);
    const members = await groupMemberRepository.listByGroup(access.group._id);
    return orderGroupMembersDeterministic(members).map(toGroupMemberDto);
  },

  async addMember(
    actor: AuthenticatedActor,
    rawGroupId: string,
    input: AddGroupMemberInput,
  ): Promise<GroupMemberDto> {
    if ("name" in input) {
      return this.addPlaceholderMember(actor, rawGroupId, input);
    }

    const targetUserId = parseObjectId(input.userId, "userId");

    return withFinancialTransaction(async (session) => {
      const access = await this.requireActiveAccess(
        rawGroupId,
        actor.userId,
        { requireNotArchived: true },
        session,
      );
      requireAdminOrOwner(access.member);
      requireMultiPersonGroup(access.group);

      const targetUser = await userRepository.findActiveById(
        targetUserId,
        session,
      );
      if (!targetUser) {
        throw AppError.notFound("User not found.");
      }

      const existing = await groupMemberRepository.findMemberByGroupAndUser(
        access.group._id,
        targetUser._id,
        session,
      );
      if (existing && existing.status === "active") {
        throw AppError.badRequest(
          `${targetUser.name} is already an active member of this group.`,
        );
      }

      const activeCount = await groupMemberRepository.countActiveMembers(
        access.group._id,
        session,
      );
      if (activeCount >= MAX_ACTIVE_GROUP_MEMBERS) {
        throw AppError.validation(
          `Groups support up to ${MAX_ACTIVE_GROUP_MEMBERS} active members.`,
        );
      }

      const now = new Date();
      let added: GroupMemberDoc;
      if (existing) {
        const reactivated = await groupMemberRepository.reactivateMember(
          {
            groupId: access.group._id,
            memberId: existing._id,
            displayNameSnapshot: targetUser.name,
            addedByUserId: actor.userId,
          },
          session,
        );
        if (!reactivated) {
          throw AppError.badRequest("Could not reactivate member.");
        }
        added = reactivated;
      } else {
        added = await groupMemberRepository.insertMember(
          {
            groupId: access.group._id,
            userId: targetUser._id,
            placeholderName: null,
            displayNameSnapshot: targetUser.name,
            role: "member",
            status: "active",
            joinedAt: now,
            leftAt: null,
            joinedViaInviteId: null,
            addedByUserId: actor.userId,
          },
          session,
        );
      }

      await Promise.all([
        groupRepository.touchUpdatedAt(access.group._id, now, session),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: "member_added",
            entityType: "member",
            entityId: added._id,
            summary: `${access.member.displayNameSnapshot} added ${targetUser.name}`,
            createdAt: now,
          },
          session,
        ),
        ...(!targetUser._id.equals(actor.userId)
          ? [
              groupActivityRepository.enqueueNotification(
                {
                  userId: targetUser._id,
                  type: "member_joined",
                  title: `Added to ${access.group.name}`,
                  body: `${access.member.displayNameSnapshot} added you to this group.`,
                  groupId: access.group._id,
                  entityType: "members",
                  entityId: added._id,
                  readAt: null,
                  createdAt: now,
                },
                session,
              ),
            ]
          : []),
      ]);

      return toGroupMemberDto(added);
    });
  },

  async addPlaceholderMember(
    actor: AuthenticatedActor,
    rawGroupId: string,
    input: AddPlaceholderMemberInput,
  ): Promise<GroupMemberDto> {
    return withFinancialTransaction(async (session) => {
      const access = await this.requireActiveAccess(
        rawGroupId,
        actor.userId,
        { requireNotArchived: true },
        session,
      );
      requireAdminOrOwner(access.member);
      requireMultiPersonGroup(access.group);

      const activeCount = await groupMemberRepository.countActiveMembers(
        access.group._id,
        session,
      );
      if (activeCount >= MAX_ACTIVE_GROUP_MEMBERS) {
        throw AppError.validation(
          `Groups support up to ${MAX_ACTIVE_GROUP_MEMBERS} active members.`,
        );
      }

      const now = new Date();
      const created = await groupMemberRepository.insertMember(
        {
          groupId: access.group._id,
          userId: null,
          placeholderName: input.name,
          displayNameSnapshot: input.name,
          role: "member",
          status: "active",
          joinedAt: now,
          leftAt: null,
          joinedViaInviteId: null,
          addedByUserId: actor.userId,
        },
        session,
      );

      await Promise.all([
        groupRepository.touchUpdatedAt(access.group._id, now, session),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: "member_added",
            entityType: "member",
            entityId: created._id,
            summary: `${access.member.displayNameSnapshot} added ${input.name} (name-only)`,
            createdAt: now,
          },
          session,
        ),
      ]);

      return toGroupMemberDto(created);
    });
  },

  async changeMemberRole(
    actor: AuthenticatedActor,
    rawGroupId: string,
    rawMemberId: string,
    input: ChangeMemberRoleInput,
  ): Promise<GroupMemberDto> {
    const targetMemberId = parseObjectId(rawMemberId, "memberId");

    return withFinancialTransaction(async (session) => {
      const access = await this.requireActiveAccess(
        rawGroupId,
        actor.userId,
        {},
        session,
      );
      requireMultiPersonGroup(access.group);
      if (access.member.role !== "owner") {
        throw AppError.forbidden("Only the group owner can change roles.");
      }
      if (input.role === "owner") {
        throw AppError.badRequest(
          "Use Transfer Ownership to assign a new owner.",
        );
      }

      const target = await groupMemberRepository.findActiveMemberById(
        access.group._id,
        targetMemberId,
        session,
      );
      if (!target) {
        throw AppError.notFound("Member not found.");
      }
      if (target.role === "owner") {
        throw AppError.badRequest(
          "Transfer ownership before changing the owner role.",
        );
      }
      if (target.userId === null && input.role === "admin") {
        throw AppError.badRequest(
          "Name-only members cannot be promoted until they join with an account.",
        );
      }

      const updated = await groupMemberRepository.updateRole(
        access.group._id,
        target._id,
        input.role,
        session,
      );
      if (!updated) {
        throw AppError.notFound("Member not found.");
      }

      const now = new Date();
      const roleLabel = input.role === "admin" ? "Admin" : "Member";

      await groupActivityRepository.append(
        {
          groupId: access.group._id,
          actorMemberId: access.member._id,
          action: "member_role_changed",
          entityType: "member",
          entityId: target._id,
          summary: `${access.member.displayNameSnapshot} changed ${target.displayNameSnapshot} to ${roleLabel}`,
          createdAt: now,
        },
        session,
      );

      if (target.userId && !target.userId.equals(actor.userId)) {
        await groupActivityRepository.enqueueNotification(
          {
            userId: target.userId,
            type: "member_role_changed",
            title: `Role updated in ${access.group.name}`,
            body: `You are now ${roleLabel}.`,
            groupId: access.group._id,
            entityType: "members",
            entityId: target._id,
            readAt: null,
            createdAt: now,
          },
          session,
        );
      }

      return toGroupMemberDto(updated);
    });
  },

  async removeMember(
    actor: AuthenticatedActor,
    rawGroupId: string,
    rawMemberId: string,
  ): Promise<{ removed: true; memberId: string }> {
    const targetMemberId = parseObjectId(rawMemberId, "memberId");

    return withFinancialTransaction(async (session) => {
      const access = await this.requireActiveAccess(
        rawGroupId,
        actor.userId,
        {},
        session,
      );
      requireAdminOrOwner(access.member);
      requireMultiPersonGroup(access.group);

      const target = await groupMemberRepository.findActiveMemberById(
        access.group._id,
        targetMemberId,
        session,
      );
      if (!target) {
        throw AppError.notFound("Member not found.");
      }
      if (target._id.equals(access.member._id)) {
        throw AppError.badRequest("Use Leave Group to leave.");
      }
      if (target.role === "owner") {
        throw AppError.forbidden("The group owner cannot be removed.");
      }
      if (access.member.role === "admin" && target.role !== "member") {
        throw AppError.forbidden("Admins can only remove regular members.");
      }

      const bundle = await groupRepository.findGroupLedgerBundle(
        access.group._id,
        session,
      );
      const balances = computeGroupBalances(bundle);
      const targetNetPaise = getMemberNetPaise(
        balances,
        target._id.toHexString(),
      );
      // Owners have authority to remove any non-owner member (including admins
      // or members with unsettled balances); admins remain restricted to zero-balance
      // regular members so ledger accountability stays intact for delegated admins.
      if (access.member.role !== "owner" && targetNetPaise !== 0) {
        throw AppError.memberHasBalance(
          `${target.displayNameSnapshot} has an unsettled balance of ${formatInr(targetNetPaise)}. Settle to ₹0.00 before removing.`,
        );
      }

      const now = new Date();
      await groupMemberRepository.markExited(
        access.group._id,
        target._id,
        "removed",
        now,
        session,
      );

      const rejectedSettlementIds = await settlementRepository.rejectPending(
        {
          groupId: access.group._id,
          memberId: target._id,
          respondedByMemberId: access.member._id,
          now,
        },
        session,
      );

      const activitySummary =
        targetNetPaise === 0
          ? `${access.member.displayNameSnapshot} removed ${target.displayNameSnapshot}`
          : `${access.member.displayNameSnapshot} removed ${target.displayNameSnapshot} (unsettled balance ${formatInr(targetNetPaise)})`;

      await Promise.all([
        groupRepository.touchUpdatedAt(access.group._id, now, session),
        groupActivityRepository.markSettlementRequestNotificationsResponded(
          {
            settlementIds: rejectedSettlementIds,
            nextStatus: "rejected",
            now,
          },
          session,
        ),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: "member_removed",
            entityType: "member",
            entityId: target._id,
            summary: activitySummary,
            createdAt: now,
          },
          session,
        ),
        ...(target.userId
          ? [
              groupActivityRepository.enqueueNotification(
                {
                  userId: target.userId,
                  type: "member_removed",
                  title: `Removed from ${access.group.name}`,
                  body: `${access.member.displayNameSnapshot} removed you from this group.`,
                  groupId: null,
                  entityType: null,
                  entityId: null,
                  metadata: {
                    removedFromGroupId: access.group._id.toHexString(),
                  },
                  readAt: null,
                  createdAt: now,
                },
                session,
              ),
            ]
          : []),
      ]);

      return { removed: true, memberId: target._id.toHexString() };
    });
  },

  async leaveGroup(
    actor: AuthenticatedActor,
    rawGroupId: string,
  ): Promise<{ left: true; groupId: string }> {
    return withFinancialTransaction(async (session) => {
      const access = await this.requireActiveAccess(
        rawGroupId,
        actor.userId,
        {},
        session,
      );
      requireMultiPersonGroup(access.group);
      if (access.member.role === "owner") {
        throw AppError.forbidden(
          "Transfer ownership to another active member before leaving this group.",
        );
      }

      const bundle = await groupRepository.findGroupLedgerBundle(
        access.group._id,
        session,
      );
      const balances = computeGroupBalances(bundle);
      const callerNetPaise = getMemberNetPaise(
        balances,
        access.member._id.toHexString(),
      );
      if (callerNetPaise !== 0) {
        throw AppError.memberHasBalance(
          `Settle your balance (${formatInr(callerNetPaise)}) to ₹0.00 before leaving.`,
        );
      }

      const now = new Date();
      await groupMemberRepository.markExited(
        access.group._id,
        access.member._id,
        "left",
        now,
        session,
      );

      await Promise.all([
        groupRepository.touchUpdatedAt(access.group._id, now, session),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: "member_left",
            entityType: "member",
            entityId: access.member._id,
            summary: `${access.member.displayNameSnapshot} left the group`,
            createdAt: now,
          },
          session,
        ),
      ]);

      return { left: true, groupId: access.group._id.toHexString() };
    });
  },

  async transferOwnership(
    actor: AuthenticatedActor,
    rawGroupId: string,
    input: TransferOwnershipInput,
  ): Promise<{ ownerMember: GroupMemberDto }> {
    const targetMemberId = parseObjectId(input.toMemberId, "toMemberId");

    return withFinancialTransaction(async (session) => {
      const access = await this.requireActiveAccess(
        rawGroupId,
        actor.userId,
        {},
        session,
      );
      requireMultiPersonGroup(access.group);
      if (access.member.role !== "owner") {
        throw AppError.forbidden(
          "Only the current owner can transfer ownership.",
        );
      }

      const target = await groupMemberRepository.findActiveMemberById(
        access.group._id,
        targetMemberId,
        session,
      );
      if (!target) {
        throw AppError.notFound("Target member not found.");
      }
      if (target.userId === null) {
        throw AppError.badRequest(
          "Ownership can only be transferred to a registered member.",
        );
      }
      if (target._id.equals(access.member._id)) {
        return { ownerMember: toGroupMemberDto(access.member) };
      }

      const { newOwner } = await groupMemberRepository.transferOwnershipAtomic(
        access.group._id,
        access.member._id,
        target._id,
        session,
      );

      const now = new Date();
      await Promise.all([
        groupRepository.touchUpdatedAt(access.group._id, now, session),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: "ownership_transferred",
            entityType: "member",
            entityId: newOwner._id,
            summary: `${access.member.displayNameSnapshot} transferred ownership to ${newOwner.displayNameSnapshot}`,
            createdAt: now,
          },
          session,
        ),
        ...(newOwner.userId
          ? [
              groupActivityRepository.enqueueNotification(
                {
                  userId: newOwner.userId,
                  type: "ownership_transferred",
                  title: `You are now the owner of ${access.group.name}`,
                  body: `${access.member.displayNameSnapshot} transferred group ownership to you.`,
                  groupId: access.group._id,
                  entityType: "members",
                  entityId: newOwner._id,
                  readAt: null,
                  createdAt: now,
                },
                session,
              ),
            ]
          : []),
      ]);

      return { ownerMember: toGroupMemberDto(newOwner) };
    });
  },
};
