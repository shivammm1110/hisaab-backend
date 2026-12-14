import { ClientSession, Filter, ObjectId } from "mongodb";
import {
  ExpenseDoc,
  getCollections,
  GroupDoc,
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
    const group = await groups.findOne(
      {
        _id: groupId,
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      { session },
    );
    if (!group) return null;

    const member = await groupMembers.findOne(
      {
        groupId,
        userId,
        status: "active",
      },
      { session },
    );
    if (!member) return null;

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
