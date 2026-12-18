import { ClientSession, ObjectId } from "mongodb";
import {
  ComputedMemberBalance,
  computeGroupBalances,
  getMemberNetPaise,
  orderGroupMembersDeterministic,
} from "@/domain/balance";
import { formatInr } from "@/domain/money";
import { tryNormalizePhoneNumber } from "@/domain/phone";
import { buildSettlementPlan, SettlementPlanStep } from "@/domain/settlement";
import { AppError } from "@/server/api/errors";
import { AuthenticatedActor } from "@/server/auth/require-user";
import { withFinancialTransaction } from "@/server/db/client";
import {
  GroupDoc,
  GroupMemberDoc,
  GuestUserDoc,
  MemberRole,
  parseObjectId,
  UserDoc,
} from "@/server/db/collections";
import { groupActivityRepository } from "@/server/repositories/group-activity.repository";
import { groupMemberRepository } from "@/server/repositories/group-member.repository";
import {
  GroupAccessContext,
  groupRepository,
  GroupSyncRawBundle,
} from "@/server/repositories/group.repository";
import { guestUserRepository } from "@/server/repositories/guest-user.repository";
import { notificationRepository } from "@/server/repositories/notification.repository";
import { settlementRepository } from "@/server/repositories/settlement.repository";
import {
  ContactNameLookup,
  userContactRepository,
} from "@/server/repositories/user-contact.repository";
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
  UpdateMemberContactNameInput,
} from "@/validation/group";
import { GroupInviteDto, toGroupInviteDto } from "@/validation/invite";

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

function mapMemberForViewer(
  member: GroupMemberDoc,
  actorUserId: ObjectId,
  contactLookup?: ContactNameLookup,
): GroupMemberDto {
  const customName =
    contactLookup && (!member.userId || !member.userId.equals(actorUserId))
      ? contactLookup.resolve(member)
      : null;
  return toGroupMemberDto(member, customName);
}

type ResolvedPhoneParticipant =
  | {
      kind: "registered";
      user: UserDoc;
      phone: string;
      customName: string;
    }
  | {
      kind: "guest";
      guestUser: GuestUserDoc;
      phone: string;
      customName: string;
    };

async function resolvePhoneParticipant(
  params: {
    actor: AuthenticatedActor;
    name: string;
    rawPhone: string;
    now: Date;
  },
  session: ClientSession,
): Promise<ResolvedPhoneParticipant> {
  const cleanName = params.name.trim();
  const normalizedPhone = tryNormalizePhoneNumber(params.rawPhone);
  if (!normalizedPhone) {
    throw AppError.validation("Enter a valid 10-digit mobile number.", {
      field: "phone",
    });
  }
  const actorPhone = params.actor.user.phone
    ? tryNormalizePhoneNumber(params.actor.user.phone)
    : null;
  if (actorPhone && actorPhone === normalizedPhone) {
    throw AppError.validation("You are already a member of this group.", {
      field: "phone",
    });
  }

  const regUser = await userRepository.findActiveByPhone(
    normalizedPhone,
    session,
  );
  if (regUser) {
    return {
      kind: "registered",
      user: regUser,
      phone: normalizedPhone,
      customName: cleanName,
    };
  }

  const guestUser = await guestUserRepository.findOrCreateByPhone(
    {
      phone: normalizedPhone,
      defaultName: cleanName,
      createdByUserId: params.actor.userId,
      now: params.now,
    },
    session,
  );

  if (guestUser.linkedUserId) {
    const linkedUser = await userRepository.findActiveById(
      guestUser.linkedUserId,
      session,
    );
    if (linkedUser) {
      return {
        kind: "registered",
        user: linkedUser,
        phone: normalizedPhone,
        customName: cleanName,
      };
    }
  }

  return {
    kind: "guest",
    guestUser,
    phone: normalizedPhone,
    customName: cleanName,
  };
}

function buildGroupSyncSnapshot(
  bundle: GroupSyncRawBundle,
  actorUserId: ObjectId,
  now: Date,
  contactLookup?: ContactNameLookup,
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
    members: orderedMembers.map((m) =>
      mapMemberForViewer(m, actorUserId, contactLookup),
    ),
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
    options: { requireNotArchived?: boolean; allowDeleted?: boolean } = {},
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
    const isDeleted =
      access.group.deletedAt != null || access.group.status === "deleted";
    if (isDeleted && !options.allowDeleted) {
      throw AppError.groupDeleted();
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
    const [bundles, contactLookup] = await Promise.all([
      groupRepository.listActiveGroupsForUser(actor.userId, {
        kind: query.kind,
        status: query.status,
      }),
      userContactRepository.findLookupForOwner(actor.userId),
    ]);

    const mapped = bundles.map((b) => {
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
        members: activeOrdered.map((m) =>
          mapMemberForViewer(m, actor.userId, contactLookup),
        ),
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

    const needle = query.q?.trim().toLowerCase();
    if (!needle) return mapped;

    return mapped.filter((item) => {
      if (item.group.name.toLowerCase().includes(needle)) return true;
      if (item.group.description.toLowerCase().includes(needle)) return true;
      if (
        item.members.some((m) => m.displayName.toLowerCase().includes(needle))
      ) {
        return true;
      }
      if ((item.latestExpenseTitle ?? "").toLowerCase().includes(needle)) {
        return true;
      }
      return false;
    });
  },

  async getGroupDetail(
    actor: AuthenticatedActor,
    rawGroupId: string,
  ): Promise<GroupDetailDto> {
    const access = await this.requireActiveAccess(rawGroupId, actor.userId, {
      allowDeleted: true,
    });
    const [bundle, recentActivities, contactLookup] = await Promise.all([
      groupRepository.findGroupLedgerBundle(access.group._id),
      groupActivityRepository.listRecentForGroup(access.group._id, 25),
      userContactRepository.findLookupForOwner(actor.userId),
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
      members: orderedMembers.map((m) =>
        mapMemberForViewer(m, actor.userId, contactLookup),
      ),
      balances: toGroupBalancesDto(balances),
      recentActivities: recentActivities.map(toGroupActivityDto),
    };
  },

  async syncAllGroups(
    actor: AuthenticatedActor,
  ): Promise<GroupSyncSnapshotDto[]> {
    const [bundles, contactLookup] = await Promise.all([
      groupRepository.listSyncBundlesForUser(actor.userId),
      userContactRepository.findLookupForOwner(actor.userId),
    ]);
    const now = new Date();
    return bundles.map((bundle) =>
      buildGroupSyncSnapshot(bundle, actor.userId, now, contactLookup),
    );
  },

  async syncGroupDetail(
    actor: AuthenticatedActor,
    rawGroupId: string,
  ): Promise<GroupSyncSnapshotDto> {
    const access = await this.requireActiveAccess(rawGroupId, actor.userId, {
      allowDeleted: true,
    });
    const [bundle, contactLookup] = await Promise.all([
      groupRepository.findGroupSyncBundle(access.group, access.member),
      userContactRepository.findLookupForOwner(actor.userId),
    ]);
    return buildGroupSyncSnapshot(bundle, actor.userId, new Date(), contactLookup);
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
    const guestInputs = input.guestMembers ?? [];

    if (kind === "direct") {
      if (
        cleanedPlaceholders.length > 0 ||
        uniqueMemberUserIds.length + guestInputs.length !== 1
      ) {
        throw AppError.validation(
          "Select 1 friend or enter their mobile number to start a 1-to-1 split.",
          { field: "memberUserIds" },
        );
      }
    } else if (input.name.trim().length === 0) {
      throw AppError.validation("Group name is required.", { field: "name" });
    }

    if (
      1 +
        uniqueMemberUserIds.length +
        guestInputs.length +
        cleanedPlaceholders.length >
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
      const now = new Date();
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

      const seenRegisteredIds = new Set(
        orderedRegistered.map((u) => u._id.toHexString()),
      );
      const seenGuestIds = new Set<string>();
      const resolvedGuests: Array<{
        guestUser: GuestUserDoc;
        phone: string;
        customName: string;
      }> = [];
      const customAliasesToSave: Array<{
        targetPhone?: string | null;
        targetGuestId?: ObjectId | null;
        targetUserId?: ObjectId | null;
        customName: string;
      }> = [];

      for (const guestInput of guestInputs) {
        const resolved = await resolvePhoneParticipant(
          {
            actor,
            name: guestInput.name,
            rawPhone: guestInput.phone,
            now,
          },
          session,
        );
        if (resolved.kind === "registered") {
          const hex = resolved.user._id.toHexString();
          if (!seenRegisteredIds.has(hex)) {
            seenRegisteredIds.add(hex);
            orderedRegistered.push(resolved.user);
          }
          if (
            resolved.customName.length > 0 &&
            resolved.customName !== resolved.user.name
          ) {
            customAliasesToSave.push({
              targetPhone: resolved.phone,
              targetUserId: resolved.user._id,
              customName: resolved.customName,
            });
          }
        } else {
          const guestHex = resolved.guestUser._id.toHexString();
          if (!seenGuestIds.has(guestHex)) {
            seenGuestIds.add(guestHex);
            resolvedGuests.push({
              guestUser: resolved.guestUser,
              phone: resolved.phone,
              customName: resolved.customName,
            });
          }
          customAliasesToSave.push({
            targetPhone: resolved.phone,
            targetGuestId: resolved.guestUser._id,
            customName: resolved.customName,
          });
        }
      }

      if (
        1 +
          orderedRegistered.length +
          resolvedGuests.length +
          cleanedPlaceholders.length >
        MAX_ACTIVE_GROUP_MEMBERS
      ) {
        throw AppError.validation(
          `Groups support up to ${MAX_ACTIVE_GROUP_MEMBERS} active members.`,
          { field: "guestMembers" },
        );
      }

      if (kind === "direct") {
        let existingDirect: GroupAccessContext | null = null;
        if (orderedRegistered.length === 1 && resolvedGuests.length === 0) {
          existingDirect = await groupRepository.findActiveDirectBetweenUsers(
            actor.userId,
            orderedRegistered[0]!._id,
            session,
          );
        } else if (orderedRegistered.length === 0 && resolvedGuests.length === 1) {
          existingDirect =
            await groupRepository.findActiveDirectBetweenOwnerAndGuest(
              actor.userId,
              resolvedGuests[0]!.guestUser._id,
              session,
            );
        }
        if (existingDirect) {
          for (const alias of customAliasesToSave) {
            await userContactRepository.upsertAlias(
              {
                ownerUserId: actor.userId,
                ...alias,
                now,
              },
              session,
            );
          }
          let effectiveGroup = existingDirect.group;
          if (effectiveGroup.status === "archived") {
            const unarchived = await groupRepository.setStatus(
              effectiveGroup._id,
              "active",
              session,
            );
            if (unarchived) effectiveGroup = unarchived;
          }
          const [bundle, recentActivities, contactLookup] = await Promise.all([
            groupRepository.findGroupLedgerBundle(effectiveGroup._id, session),
            groupActivityRepository.listRecentForGroup(
              effectiveGroup._id,
              25,
              session,
            ),
            userContactRepository.findLookupForOwner(actor.userId, session),
          ]);
          const orderedMembers = orderGroupMembersDeterministic(bundle.members);
          const balances = computeGroupBalances({
            members: orderedMembers,
            expenses: bundle.expenses,
            settlements: bundle.settlements,
          });
          return {
            group: toGroupDto(effectiveGroup),
            callerMember: mapMemberForViewer(
              existingDirect.member,
              actor.userId,
              contactLookup,
            ),
            members: orderedMembers.map((m) =>
              mapMemberForViewer(m, actor.userId, contactLookup),
            ),
            balances: toGroupBalancesDto(balances),
            recentActivities: recentActivities.map(toGroupActivityDto),
          };
        }
      }

      const peerDirectDisplayName =
        (orderedRegistered[0]
          ? customAliasesToSave.find((a) =>
              a.targetUserId?.equals(orderedRegistered[0]!._id),
            )?.customName ?? orderedRegistered[0]!.name
          : null) ??
        resolvedGuests[0]?.customName ??
        resolvedGuests[0]?.guestUser.defaultName ??
        "Friend";
      const groupName =
        kind === "direct"
          ? input.name.trim() || `${actor.user.name} & ${peerDirectDisplayName}`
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
          deletedById: null,
          deletedByName: null,
        },
        session,
      );

      const memberInputs: Array<Omit<GroupMemberDoc, "_id">> = [
        {
          groupId: group._id,
          userId: actor.userId,
          guestUserId: null,
          guestPhone: null,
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
          guestUserId: null,
          guestPhone: null,
          placeholderName: null,
          displayNameSnapshot: u.name,
          role: "member" as MemberRole,
          status: "active" as const,
          joinedAt: new Date(now.getTime() + idx + 1),
          leftAt: null,
          joinedViaInviteId: null,
          addedByUserId: actor.userId,
        })),
        ...resolvedGuests.map((g, idx) => ({
          groupId: group._id,
          userId: null,
          guestUserId: g.guestUser._id,
          guestPhone: g.phone,
          placeholderName: null,
          displayNameSnapshot: g.guestUser.defaultName,
          role: "member" as MemberRole,
          status: "active" as const,
          joinedAt: new Date(
            now.getTime() + orderedRegistered.length + idx + 1,
          ),
          leftAt: null,
          joinedViaInviteId: null,
          addedByUserId: actor.userId,
        })),
        ...cleanedPlaceholders.map((memberName, idx) => ({
          groupId: group._id,
          userId: null,
          guestUserId: null,
          guestPhone: null,
          placeholderName: memberName,
          displayNameSnapshot: memberName,
          role: "member" as MemberRole,
          status: "active" as const,
          joinedAt: new Date(
            now.getTime() +
              orderedRegistered.length +
              resolvedGuests.length +
              idx +
              1,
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

      for (const alias of customAliasesToSave) {
        await userContactRepository.upsertAlias(
          {
            ownerUserId: actor.userId,
            ...alias,
            now,
          },
          session,
        );
      }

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

      const [createdActivity, contactLookup] = await Promise.all([
        groupActivityRepository.append(
          {
            groupId: group._id,
            actorMemberId: ownerMember._id,
            action: "group_created",
            entityType: "group",
            entityId: group._id,
            summary:
              kind === "direct"
                ? `${actor.user.name} started a 1-to-1 split with ${peerDirectDisplayName}`
                : `${actor.user.name} created ${group.name}`,
            createdAt: now,
          },
          session,
        ),
        userContactRepository.findLookupForOwner(actor.userId, session),
        groupActivityRepository.enqueueManyNotifications(notifications, session),
      ]);

      const balances = computeGroupBalances({
        members: insertedMembers,
        expenses: [],
        settlements: [],
      });

      return {
        group: toGroupDto(group),
        callerMember: mapMemberForViewer(
          ownerMember,
          actor.userId,
          contactLookup,
        ),
        members: insertedMembers.map((m) =>
          mapMemberForViewer(m, actor.userId, contactLookup),
        ),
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
        actor.userId,
        actor.user.name,
        session,
      );
      if (!deleted) {
        throw AppError.notFound("Group not found.");
      }

      const isDirect = (access.group.kind ?? "group") === "direct";
      await Promise.all([
        settlementRepository.rejectPending(
          {
            groupId: access.group._id,
            respondedByMemberId: access.member._id,
            now,
          },
          session,
        ),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: "group_deleted",
            entityType: "group",
            entityId: access.group._id,
            summary: isDirect
              ? `${actor.user.name} deleted the 1-to-1 split`
              : `${actor.user.name} deleted the group`,
            createdAt: now,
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
    const access = await this.requireActiveAccess(rawGroupId, actor.userId, {
      allowDeleted: true,
    });
    const [members, contactLookup] = await Promise.all([
      groupMemberRepository.listByGroup(access.group._id),
      userContactRepository.findLookupForOwner(actor.userId),
    ]);
    return orderGroupMembersDeterministic(members).map((m) =>
      mapMemberForViewer(m, actor.userId, contactLookup),
    );
  },

  async addMember(
    actor: AuthenticatedActor,
    rawGroupId: string,
    input: AddGroupMemberInput,
  ): Promise<GroupMemberDto> {
    if ("name" in input && (!input.phone || input.phone.trim().length === 0)) {
      return this.addPlaceholderMember(actor, rawGroupId, input);
    }

    return withFinancialTransaction(async (session) => {
      const access = await this.requireActiveAccess(
        rawGroupId,
        actor.userId,
        { requireNotArchived: true },
        session,
      );
      requireAdminOrOwner(access.member);
      requireMultiPersonGroup(access.group);

      const now = new Date();

      const attachRegisteredUser = async (
        targetUser: UserDoc,
        customName?: string,
      ): Promise<GroupMemberDto> => {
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
              guestUserId: null,
              guestPhone: null,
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

        const trimmedCustom = customName?.trim() ?? "";
        const normalizedUserPhone = targetUser.phone
          ? tryNormalizePhoneNumber(targetUser.phone)
          : null;
        if (trimmedCustom.length > 0 && trimmedCustom !== targetUser.name) {
          await userContactRepository.upsertAlias(
            {
              ownerUserId: actor.userId,
              targetPhone: normalizedUserPhone,
              targetUserId: targetUser._id,
              customName: trimmedCustom,
              now,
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

        const contactLookup = await userContactRepository.findLookupForOwner(
          actor.userId,
          session,
        );
        return mapMemberForViewer(added, actor.userId, contactLookup);
      };

      if ("userId" in input) {
        const targetUserId = parseObjectId(input.userId, "userId");
        const targetUser = await userRepository.findActiveById(
          targetUserId,
          session,
        );
        if (!targetUser) {
          throw AppError.notFound("User not found.");
        }
        return attachRegisteredUser(targetUser, input.customName);
      }

      const resolved = await resolvePhoneParticipant(
        {
          actor,
          name: input.name,
          rawPhone: input.phone ?? "",
          now,
        },
        session,
      );

      if (resolved.kind === "registered") {
        return attachRegisteredUser(resolved.user, resolved.customName);
      }

      const existingGuestMember =
        await groupMemberRepository.findMemberByGroupAndGuest(
          {
            groupId: access.group._id,
            guestUserId: resolved.guestUser._id,
            guestPhone: resolved.phone,
          },
          session,
        );
      if (existingGuestMember && existingGuestMember.status === "active") {
        throw AppError.badRequest(
          `${resolved.customName || existingGuestMember.displayNameSnapshot} is already an active member of this group.`,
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

      let addedGuest: GroupMemberDoc;
      if (existingGuestMember) {
        const reactivated = await groupMemberRepository.reactivateGuestMember(
          {
            groupId: access.group._id,
            memberId: existingGuestMember._id,
            displayNameSnapshot: resolved.guestUser.defaultName,
            guestUserId: resolved.guestUser._id,
            guestPhone: resolved.phone,
            addedByUserId: actor.userId,
          },
          session,
        );
        if (!reactivated) {
          throw AppError.badRequest("Could not reactivate guest member.");
        }
        addedGuest = reactivated;
      } else {
        addedGuest = await groupMemberRepository.insertMember(
          {
            groupId: access.group._id,
            userId: null,
            guestUserId: resolved.guestUser._id,
            guestPhone: resolved.phone,
            placeholderName: null,
            displayNameSnapshot: resolved.guestUser.defaultName,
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

      await userContactRepository.upsertAlias(
        {
          ownerUserId: actor.userId,
          targetPhone: resolved.phone,
          targetGuestId: resolved.guestUser._id,
          targetUserId: null,
          customName: resolved.customName,
          now,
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
            entityId: addedGuest._id,
            summary: `${access.member.displayNameSnapshot} added ${addedGuest.displayNameSnapshot} (guest)`,
            createdAt: now,
          },
          session,
        ),
      ]);

      return toGroupMemberDto(addedGuest, resolved.customName);
    });
  },

  async updateMemberContactName(
    actor: AuthenticatedActor,
    rawGroupId: string,
    rawMemberId: string,
    input: UpdateMemberContactNameInput,
  ): Promise<GroupMemberDto> {
    const targetMemberId = parseObjectId(rawMemberId, "memberId");

    return withFinancialTransaction(async (session) => {
      const access = await this.requireActiveAccess(
        rawGroupId,
        actor.userId,
        { requireNotArchived: true },
        session,
      );

      const target = await groupMemberRepository.findActiveMemberById(
        access.group._id,
        targetMemberId,
        session,
      );
      if (!target) {
        throw AppError.notFound("Member not found.");
      }
      if (target.userId && target.userId.equals(actor.userId)) {
        throw AppError.badRequest(
          "Update your own profile name in Account Settings instead.",
        );
      }

      let targetPhone = target.guestPhone ?? null;
      if (!targetPhone && target.userId) {
        const targetUser = await userRepository.findActiveById(
          target.userId,
          session,
        );
        targetPhone = targetUser?.phone
          ? tryNormalizePhoneNumber(targetUser.phone)
          : null;
      }

      if (!target.userId && !target.guestUserId && !targetPhone) {
        throw AppError.badRequest(
          "Custom contact names require a phone-backed or registered member.",
        );
      }

      const trimmedName = input.name.trim();
      await userContactRepository.upsertAlias(
        {
          ownerUserId: actor.userId,
          targetPhone,
          targetGuestId: target.guestUserId ?? null,
          targetUserId: target.userId ?? null,
          customName: trimmedName,
          now: new Date(),
        },
        session,
      );

      return toGroupMemberDto(
        target,
        trimmedName.length > 0 ? trimmedName : null,
      );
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
          guestUserId: null,
          guestPhone: null,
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
        { allowDeleted: true },
        session,
      );
      const isDeleted =
        access.group.deletedAt != null || access.group.status === "deleted";

      if (access.member.role === "owner") {
        throw AppError.forbidden(
          isDeleted
            ? "Owners cannot leave a deleted group."
            : "Transfer ownership to another active member before leaving this group.",
        );
      }

      if (!isDeleted) {
        requireMultiPersonGroup(access.group);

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
      }

      const now = new Date();
      await groupMemberRepository.markExited(
        access.group._id,
        access.member._id,
        "left",
        now,
        session,
      );

      if (!isDeleted) {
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
      }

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
