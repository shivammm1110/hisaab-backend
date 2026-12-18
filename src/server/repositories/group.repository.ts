import { ClientSession, Filter, ObjectId } from "mongodb";
import {
  ExpenseDoc,
  getCollections,
  GroupActivityDoc,
  GroupDoc,
  GroupInviteDoc,
  GroupKind,
  GroupMemberDoc,
  GroupStatus,
  SettlementDoc,
} from "@/server/db/collections";

export interface GroupAccessContext {
  group: GroupDoc;
  member: GroupMemberDoc;
}

export interface GroupLedgerBundle {
  members: GroupMemberDoc[];
  expenses: ExpenseDoc[];
  settlements: SettlementDoc[];
}

export interface GroupSyncRawBundle {
  group: GroupDoc;
  callerMember: GroupMemberDoc;
  allMembers: GroupMemberDoc[];
  expenses: ExpenseDoc[];
  settlements: SettlementDoc[];
  invites: GroupInviteDoc[];
  activities: GroupActivityDoc[];
}

function groupByGroupId<T extends { groupId: ObjectId }>(
  docs: readonly T[],
): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const doc of docs) {
    const key = doc.groupId.toHexString();
    const list = map.get(key);
    if (list) {
      list.push(doc);
    } else {
      map.set(key, [doc]);
    }
  }
  return map;
}

function isGroupDeleted(doc: Pick<GroupDoc, "deletedAt" | "status">): boolean {
  return doc.deletedAt != null || doc.status === "deleted";
}

function isGroupVisibleForCaller(
  group: GroupDoc,
  callerMember: GroupMemberDoc,
): boolean {
  if (!isGroupDeleted(group)) return true;
  return callerMember.role !== "owner";
}

export const groupRepository = {
  /**
   * Returns group + active caller membership, or null if absent/exited or deleted by the owner themselves.
   * Non-owner active members still retain read + Leave Group access to deleted groups.
   * Callers must convert null to 404 NOT_FOUND so group existence is never leaked.
   */
  async findActiveMembership(
    groupId: ObjectId,
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<GroupAccessContext | null> {
    const { groups, groupMembers } = await getCollections();
    const [group, member] = await Promise.all([
      groups.findOne({ _id: groupId }, { session }),
      groupMembers.findOne(
        {
          groupId,
          userId,
          status: "active",
        },
        { session },
      ),
    ]);
    if (!group || !member) return null;
    if (!isGroupVisibleForCaller(group, member)) return null;

    return { group, member };
  },

  async findActiveGroupById(
    groupId: ObjectId,
    session?: ClientSession,
  ): Promise<GroupDoc | null> {
    const { groups } = await getCollections();
    return groups.findOne(
      {
        _id: groupId,
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      { session },
    );
  },

  async findActiveDirectBetweenUsers(
    userAId: ObjectId,
    userBId: ObjectId,
    session?: ClientSession,
  ): Promise<GroupAccessContext | null> {
    const { groups, groupMembers } = await getCollections();
    const userAMemberships = await groupMembers
      .find({ userId: userAId, status: "active" }, { session })
      .toArray();
    if (userAMemberships.length === 0) return null;

    const candidateGroupIds = userAMemberships.map((m) => m.groupId);
    const directGroups = await groups
      .find(
        {
          _id: { $in: candidateGroupIds },
          kind: "direct",
          $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
        },
        { session },
      )
      .sort({ updatedAt: -1, _id: -1 })
      .toArray();
    if (directGroups.length === 0) return null;

    const directGroupIds = directGroups.map((g) => g._id);
    const peerMembership = await groupMembers.findOne(
      {
        groupId: { $in: directGroupIds },
        userId: userBId,
        status: "active",
      },
      { session },
    );
    if (!peerMembership) return null;

    const matchedGroup = directGroups.find((g) =>
      g._id.equals(peerMembership.groupId),
    );
    const callerMember = userAMemberships.find((m) =>
      m.groupId.equals(peerMembership.groupId),
    );
    if (!matchedGroup || !callerMember) return null;

    return { group: matchedGroup, member: callerMember };
  },

  async findActiveDirectBetweenOwnerAndGuest(
    ownerUserId: ObjectId,
    guestUserId: ObjectId,
    session?: ClientSession,
  ): Promise<GroupAccessContext | null> {
    const { groups, groupMembers } = await getCollections();
    const ownerMemberships = await groupMembers
      .find({ userId: ownerUserId, status: "active" }, { session })
      .toArray();
    if (ownerMemberships.length === 0) return null;

    const candidateGroupIds = ownerMemberships.map((m) => m.groupId);
    const directGroups = await groups
      .find(
        {
          _id: { $in: candidateGroupIds },
          kind: "direct",
          status: { $ne: "deleted" },
          $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
        },
        { session },
      )
      .sort({ updatedAt: -1, _id: -1 })
      .toArray();
    if (directGroups.length === 0) return null;

    const directGroupIds = directGroups.map((g) => g._id);
    const guestMembership = await groupMembers.findOne(
      {
        groupId: { $in: directGroupIds },
        guestUserId,
        status: "active",
      },
      { session },
    );
    if (!guestMembership) return null;

    const matchedGroup = directGroups.find((g) =>
      g._id.equals(guestMembership.groupId),
    );
    const callerMember = ownerMemberships.find((m) =>
      m.groupId.equals(guestMembership.groupId),
    );
    if (!matchedGroup || !callerMember) return null;

    return { group: matchedGroup, member: callerMember };
  },

  async listActiveGroupsForUser(
    userId: ObjectId,
    options: { kind?: GroupKind; status?: GroupStatus; q?: string } = {},
  ): Promise<
    Array<{
      group: GroupDoc;
      callerMember: GroupMemberDoc;
      allMembers: GroupMemberDoc[];
      expenses: ExpenseDoc[];
      settlements: SettlementDoc[];
    }>
  > {
    const { groups, groupMembers, expenses, settlements } =
      await getCollections();

    const callerMemberships = await groupMembers
      .find({ userId, status: "active" })
      .toArray();
    if (callerMemberships.length === 0) return [];

    const callerByGroup = new Map<string, GroupMemberDoc>();
    const groupIds: ObjectId[] = [];
    for (const m of callerMemberships) {
      const gid = m.groupId.toHexString();
      callerByGroup.set(gid, m);
      groupIds.push(m.groupId);
    }

    const andConditions: Filter<GroupDoc>[] = [{ _id: { $in: groupIds } }];
    if (options.status === "deleted") {
      andConditions.push({
        $or: [{ status: "deleted" }, { deletedAt: { $ne: null } }],
      });
    } else if (options.status === "active" || options.status === "archived") {
      andConditions.push(
        { status: options.status },
        { $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] },
      );
    }

    const matchedGroups = await groups
      .find({ $and: andConditions })
      .sort({ updatedAt: -1, _id: -1 })
      .toArray();

    const visibleGroups = matchedGroups.filter((group) => {
      const caller = callerByGroup.get(group._id.toHexString())!;
      return isGroupVisibleForCaller(group, caller);
    });

    if (visibleGroups.length === 0) return [];

    const matchedIds = visibleGroups.map((g) => g._id);
    const [allMembersDocs, allExpensesDocs, allSettlementsDocs] =
      await Promise.all([
        groupMembers.find({ groupId: { $in: matchedIds } }).toArray(),
        expenses
          .find({
            groupId: { $in: matchedIds },
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
          })
          .sort({ expenseDate: -1, createdAt: -1, _id: -1 })
          .toArray(),
        settlements
          .find({
            groupId: { $in: matchedIds },
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
          })
          .sort({ settledOn: -1, createdAt: -1, _id: -1 })
          .toArray(),
      ]);

    const membersByGroup = new Map<string, GroupMemberDoc[]>();
    for (const m of allMembersDocs) {
      const key = m.groupId.toHexString();
      const arr = membersByGroup.get(key) ?? [];
      arr.push(m);
      membersByGroup.set(key, arr);
    }

    const expensesByGroup = new Map<string, ExpenseDoc[]>();
    for (const e of allExpensesDocs) {
      const key = e.groupId.toHexString();
      const arr = expensesByGroup.get(key) ?? [];
      arr.push(e);
      expensesByGroup.set(key, arr);
    }

    const settlementsByGroup = new Map<string, SettlementDoc[]>();
    for (const s of allSettlementsDocs) {
      const key = s.groupId.toHexString();
      const arr = settlementsByGroup.get(key) ?? [];
      arr.push(s);
      settlementsByGroup.set(key, arr);
    }

    const needle = options.q?.trim().toLowerCase();
    const rawBundles = visibleGroups.map((group) => {
      const key = group._id.toHexString();
      return {
        group,
        callerMember: callerByGroup.get(key)!,
        allMembers: membersByGroup.get(key) ?? [],
        expenses: expensesByGroup.get(key) ?? [],
        settlements: settlementsByGroup.get(key) ?? [],
      };
    });

    const isOneToOneBundle = (b: {
      group: GroupDoc;
      allMembers: GroupMemberDoc[];
    }) =>
      (b.group.kind ?? "group") === "direct" ||
      b.allMembers.filter((m) => m.status === "active").length === 2;

    const kindFiltered =
      options.kind === "direct"
        ? rawBundles.filter(isOneToOneBundle)
        : options.kind === "group"
          ? rawBundles.filter((b) => !isOneToOneBundle(b))
          : rawBundles;

    if (!needle) return kindFiltered;

    return kindFiltered.filter((b) => {
      if (b.group.name.toLowerCase().includes(needle)) return true;
      if (b.group.description.toLowerCase().includes(needle)) return true;
      if (
        b.allMembers.some(
          (m) =>
            m.status === "active" &&
            m.displayNameSnapshot.toLowerCase().includes(needle),
        )
      ) {
        return true;
      }
      if (b.expenses[0]?.title.toLowerCase().includes(needle)) {
        return true;
      }
      return false;
    });
  },

  async listSyncBundlesForUser(userId: ObjectId): Promise<GroupSyncRawBundle[]> {
    const {
      groups,
      groupMembers,
      expenses,
      settlements,
      groupInvites,
      groupActivities,
    } = await getCollections();

    const callerMemberships = await groupMembers
      .find({ userId, status: "active" })
      .toArray();
    if (callerMemberships.length === 0) return [];

    const callerByGroup = new Map<string, GroupMemberDoc>();
    const groupIds: ObjectId[] = [];
    for (const m of callerMemberships) {
      callerByGroup.set(m.groupId.toHexString(), m);
      groupIds.push(m.groupId);
    }

    const matchedGroups = await groups
      .find({ _id: { $in: groupIds } })
      .sort({ updatedAt: -1, _id: -1 })
      .toArray();
    const visibleGroups = matchedGroups.filter((group) => {
      const caller = callerByGroup.get(group._id.toHexString())!;
      return isGroupVisibleForCaller(group, caller);
    });
    if (visibleGroups.length === 0) return [];

    const matchedIds = visibleGroups.map((g) => g._id);
    const [allMembers, allExpenses, allSettlements, allInvites, allActivities] =
      await Promise.all([
        groupMembers.find({ groupId: { $in: matchedIds } }).toArray(),
        expenses
          .find({
            groupId: { $in: matchedIds },
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
          })
          .sort({ expenseDate: -1, createdAt: -1, _id: -1 })
          .toArray(),
        settlements
          .find({
            groupId: { $in: matchedIds },
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
          })
          .sort({ settledOn: -1, createdAt: -1, _id: -1 })
          .toArray(),
        groupInvites
          .find({ groupId: { $in: matchedIds } })
          .sort({ createdAt: -1, _id: -1 })
          .toArray(),
        groupActivities
          .find({ groupId: { $in: matchedIds } })
          .sort({ createdAt: -1, _id: -1 })
          .toArray(),
      ]);

    const membersByGroup = groupByGroupId(allMembers);
    const expensesByGroup = groupByGroupId(allExpenses);
    const settlementsByGroup = groupByGroupId(allSettlements);
    const invitesByGroup = groupByGroupId(allInvites);
    const activitiesByGroup = groupByGroupId(allActivities);

    return visibleGroups.map((group) => {
      const key = group._id.toHexString();
      return {
        group,
        callerMember: callerByGroup.get(key)!,
        allMembers: membersByGroup.get(key) ?? [],
        expenses: expensesByGroup.get(key) ?? [],
        settlements: settlementsByGroup.get(key) ?? [],
        invites: invitesByGroup.get(key) ?? [],
        activities: (activitiesByGroup.get(key) ?? []).slice(0, 100),
      };
    });
  },

  async findGroupSyncBundle(
    group: GroupDoc,
    callerMember: GroupMemberDoc,
  ): Promise<GroupSyncRawBundle> {
    const {
      groupMembers,
      expenses,
      settlements,
      groupInvites,
      groupActivities,
    } = await getCollections();
    const groupId = group._id;

    const [allMembers, allExpenses, allSettlements, allInvites, allActivities] =
      await Promise.all([
        groupMembers.find({ groupId }).toArray(),
        expenses
          .find({
            groupId,
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
          })
          .sort({ expenseDate: -1, createdAt: -1, _id: -1 })
          .toArray(),
        settlements
          .find({
            groupId,
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
          })
          .sort({ settledOn: -1, createdAt: -1, _id: -1 })
          .toArray(),
        groupInvites
          .find({ groupId })
          .sort({ createdAt: -1, _id: -1 })
          .toArray(),
        groupActivities
          .find({ groupId })
          .sort({ createdAt: -1, _id: -1 })
          .limit(100)
          .toArray(),
      ]);

    return {
      group,
      callerMember,
      allMembers,
      expenses: allExpenses,
      settlements: allSettlements,
      invites: allInvites,
      activities: allActivities,
    };
  },

  async findGroupLedgerBundle(
    groupId: ObjectId,
    session?: ClientSession,
  ): Promise<GroupLedgerBundle> {
    const { groupMembers, expenses, settlements } = await getCollections();
    const [members, groupExpenses, groupSettlements] = await Promise.all([
      groupMembers.find({ groupId }, { session }).toArray(),
      expenses
        .find(
          {
            groupId,
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
          },
          { session },
        )
        .toArray(),
      settlements
        .find(
          {
            groupId,
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
          },
          { session },
        )
        .toArray(),
    ]);

    return {
      members,
      expenses: groupExpenses,
      settlements: groupSettlements,
    };
  },

  async createGroup(
    data: Omit<GroupDoc, "_id">,
    session: ClientSession,
  ): Promise<GroupDoc> {
    const { groups } = await getCollections();
    const doc: GroupDoc = {
      _id: new ObjectId(),
      ...data,
    };
    await groups.insertOne(doc, { session });
    return doc;
  },

  async updateGroup(
    groupId: ObjectId,
    patch: Partial<
      Pick<
        GroupDoc,
        "name" | "type" | "emoji" | "description" | "startsOn" | "endsOn"
      >
    >,
    session: ClientSession,
  ): Promise<GroupDoc | null> {
    const { groups } = await getCollections();
    return groups.findOneAndUpdate(
      {
        _id: groupId,
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      {
        $set: {
          ...patch,
          updatedAt: new Date(),
        },
      },
      { returnDocument: "after", session },
    );
  },

  async setStatus(
    groupId: ObjectId,
    status: GroupStatus,
    session: ClientSession,
  ): Promise<GroupDoc | null> {
    const { groups } = await getCollections();
    return groups.findOneAndUpdate(
      {
        _id: groupId,
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      {
        $set: {
          status,
          updatedAt: new Date(),
        },
      },
      { returnDocument: "after", session },
    );
  },

  async softDelete(
    groupId: ObjectId,
    deletedById: ObjectId,
    deletedByName: string,
    session: ClientSession,
  ): Promise<GroupDoc | null> {
    const { groups } = await getCollections();
    const now = new Date();
    return groups.findOneAndUpdate(
      {
        _id: groupId,
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      {
        $set: {
          status: "deleted",
          deletedAt: now,
          deletedById,
          deletedByName,
          updatedAt: now,
        },
      },
      { returnDocument: "after", session },
    );
  },

  async touchUpdatedAt(
    groupId: ObjectId,
    now: Date,
    session: ClientSession,
  ): Promise<void> {
    const { groups } = await getCollections();
    await groups.updateOne(
      { _id: groupId },
      { $set: { updatedAt: now } },
      { session },
    );
  },
};
