import { ClientSession, Filter, ObjectId } from "mongodb";
import {
  ExpenseDoc,
  getCollections,
  GroupActivityDoc,
  GroupDoc,
  GroupInviteDoc,
  GroupMemberDoc,
  GroupStatus,
  SettlementDoc,
} from "@/server/db/collections";

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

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

export const groupRepository = {
  /**
   * Returns active group + active caller membership, or null if either is missing.
   * Callers must convert null to 404 NOT_FOUND so group existence is never leaked.
   */
  async findActiveMembership(
    groupId: ObjectId,
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<GroupAccessContext | null> {
    const { groups, groupMembers } = await getCollections();
    const [group, member] = await Promise.all([
      groups.findOne(
        {
          _id: groupId,
          $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
        },
        { session },
      ),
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

  async listActiveGroupsForUser(
    userId: ObjectId,
    options: { status?: GroupStatus; q?: string } = {},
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

    const andConditions: Filter<GroupDoc>[] = [
      { _id: { $in: groupIds } },
      { $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] },
    ];
    if (options.status) {
      andConditions.push({ status: options.status });
    }
    if (options.q) {
      const escaped = escapeRegex(options.q);
      andConditions.push({
        $or: [
          { name: { $regex: escaped, $options: "i" } },
          { description: { $regex: escaped, $options: "i" } },
        ],
      });
    }

    const matchedGroups = await groups
      .find({ $and: andConditions })
      .sort({ updatedAt: -1, _id: -1 })
      .toArray();

    if (matchedGroups.length === 0) return [];

    const matchedIds = matchedGroups.map((g) => g._id);
    const [allMembersDocs, allExpensesDocs, allSettlementsDocs] =
      await Promise.all([
        groupMembers.find({ groupId: { $in: matchedIds } }).toArray(),
        expenses
          .find({
            groupId: { $in: matchedIds },
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
          })
          .toArray(),
        settlements
          .find({
            groupId: { $in: matchedIds },
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
          })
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

    return matchedGroups.map((group) => {
      const key = group._id.toHexString();
      return {
        group,
        callerMember: callerByGroup.get(key)!,
        allMembers: membersByGroup.get(key) ?? [],
        expenses: expensesByGroup.get(key) ?? [],
        settlements: settlementsByGroup.get(key) ?? [],
      };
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
      .find({
        _id: { $in: groupIds },
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      })
      .sort({ updatedAt: -1, _id: -1 })
      .toArray();
    if (matchedGroups.length === 0) return [];

    const matchedIds = matchedGroups.map((g) => g._id);
    const [allMembers, allExpenses, allSettlements, allInvites, allActivities] =
      await Promise.all([
        groupMembers.find({ groupId: { $in: matchedIds } }).toArray(),
        expenses
          .find({
            groupId: { $in: matchedIds },
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
          })
          .sort({ expenseDate: -1, _id: -1 })
          .toArray(),
        settlements
          .find({
            groupId: { $in: matchedIds },
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
          })
          .sort({ settledOn: -1, _id: -1 })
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

    return matchedGroups.map((group) => {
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
          .sort({ expenseDate: -1, _id: -1 })
          .toArray(),
        settlements
          .find({
            groupId,
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
          })
          .sort({ settledOn: -1, _id: -1 })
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
          deletedAt: now,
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
