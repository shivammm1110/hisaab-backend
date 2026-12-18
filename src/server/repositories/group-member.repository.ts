import { ClientSession, ObjectId } from "mongodb";
import { AppError } from "@/server/api/errors";
import {
  getCollections,
  GroupMemberDoc,
  MemberRole,
} from "@/server/db/collections";

export const groupMemberRepository = {
  async listByGroup(
    groupId: ObjectId,
    options: { activeOnly?: boolean } = {},
    session?: ClientSession,
  ): Promise<GroupMemberDoc[]> {
    const { groupMembers } = await getCollections();
    return groupMembers
      .find(
        {
          groupId,
          ...(options.activeOnly ? { status: "active" } : {}),
        },
        { session },
      )
      .sort({ joinedAt: 1, _id: 1 })
      .toArray();
  },

  async countActiveMembers(
    groupId: ObjectId,
    session?: ClientSession,
  ): Promise<number> {
    const { groupMembers } = await getCollections();
    return groupMembers.countDocuments(
      { groupId, status: "active" },
      { session },
    );
  },

  async findMemberByGroupAndUser(
    groupId: ObjectId,
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<GroupMemberDoc | null> {
    const { groupMembers } = await getCollections();
    return groupMembers.findOne({ groupId, userId }, { session });
  },

  async findMemberByGroupAndGuest(
    params: {
      groupId: ObjectId;
      guestUserId?: ObjectId | null;
      guestPhone?: string | null;
    },
    session?: ClientSession,
  ): Promise<GroupMemberDoc | null> {
    const { groupMembers } = await getCollections();
    const orClauses: Array<Record<string, unknown>> = [];
    if (params.guestUserId) {
      orClauses.push({ guestUserId: params.guestUserId });
    }
    if (params.guestPhone) {
      orClauses.push({ guestPhone: params.guestPhone });
    }
    if (orClauses.length === 0) return null;
    return groupMembers.findOne(
      { groupId: params.groupId, $or: orClauses },
      { session },
    );
  },

  async reactivateGuestMember(
    params: {
      groupId: ObjectId;
      memberId: ObjectId;
      displayNameSnapshot: string;
      guestUserId?: ObjectId | null;
      guestPhone?: string | null;
      addedByUserId: ObjectId | null;
    },
    session: ClientSession,
  ): Promise<GroupMemberDoc | null> {
    const { groupMembers } = await getCollections();
    return groupMembers.findOneAndUpdate(
      {
        _id: params.memberId,
        groupId: params.groupId,
        status: { $ne: "active" },
      },
      {
        $set: {
          displayNameSnapshot: params.displayNameSnapshot,
          ...(params.guestUserId ? { guestUserId: params.guestUserId } : {}),
          ...(params.guestPhone ? { guestPhone: params.guestPhone } : {}),
          status: "active",
          role: "member",
          leftAt: null,
          addedByUserId: params.addedByUserId,
        },
      },
      { returnDocument: "after", session },
    );
  },

  async reactivateMember(
    params: {
      groupId: ObjectId;
      memberId: ObjectId;
      displayNameSnapshot: string;
      addedByUserId: ObjectId | null;
    },
    session: ClientSession,
  ): Promise<GroupMemberDoc | null> {
    const { groupMembers } = await getCollections();
    return groupMembers.findOneAndUpdate(
      {
        _id: params.memberId,
        groupId: params.groupId,
        status: { $ne: "active" },
      },
      {
        $set: {
          displayNameSnapshot: params.displayNameSnapshot,
          status: "active",
          role: "member",
          leftAt: null,
          addedByUserId: params.addedByUserId,
        },
      },
      { returnDocument: "after", session },
    );
  },

  async findActiveMemberById(
    groupId: ObjectId,
    memberId: ObjectId,
    session?: ClientSession,
  ): Promise<GroupMemberDoc | null> {
    const { groupMembers } = await getCollections();
    return groupMembers.findOne(
      { _id: memberId, groupId, status: "active" },
      { session },
    );
  },

  async findMemberById(
    groupId: ObjectId,
    memberId: ObjectId,
    session?: ClientSession,
  ): Promise<GroupMemberDoc | null> {
    const { groupMembers } = await getCollections();
    return groupMembers.findOne({ _id: memberId, groupId }, { session });
  },

  async listActiveMembershipsForUser(
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<GroupMemberDoc[]> {
    const { groupMembers } = await getCollections();
    return groupMembers.find({ userId, status: "active" }, { session }).toArray();
  },

  async insertManyMembers(
    docs: Array<Omit<GroupMemberDoc, "_id">>,
    session: ClientSession,
  ): Promise<GroupMemberDoc[]> {
    if (docs.length === 0) return [];
    const { groupMembers } = await getCollections();
    const withIds: GroupMemberDoc[] = docs.map((d) => ({
      _id: new ObjectId(),
      ...d,
    }));
    await groupMembers.insertMany(withIds, { session });
    return withIds;
  },

  async insertMember(
    data: Omit<GroupMemberDoc, "_id">,
    session: ClientSession,
  ): Promise<GroupMemberDoc> {
    const { groupMembers } = await getCollections();
    const doc: GroupMemberDoc = {
      _id: new ObjectId(),
      ...data,
    };
    await groupMembers.insertOne(doc, { session });
    return doc;
  },

  async updateRole(
    groupId: ObjectId,
    memberId: ObjectId,
    role: MemberRole,
    session: ClientSession,
  ): Promise<GroupMemberDoc | null> {
    const { groupMembers } = await getCollections();
    return groupMembers.findOneAndUpdate(
      { _id: memberId, groupId, status: "active" },
      { $set: { role } },
      { returnDocument: "after", session },
    );
  },

  async markExited(
    groupId: ObjectId,
    memberId: ObjectId,
    status: "left" | "removed",
    leftAt: Date,
    session: ClientSession,
  ): Promise<GroupMemberDoc | null> {
    const { groupMembers } = await getCollections();
    return groupMembers.findOneAndUpdate(
      { _id: memberId, groupId, status: "active" },
      { $set: { status, leftAt } },
      { returnDocument: "after", session },
    );
  },

  /**
   * Atomically transfers ownership inside an active transaction.
   * Demotes the previous owner BEFORE promoting the target to satisfy the
   * partial unique index gm_single_active_owner.
   */
  async transferOwnershipAtomic(
    groupId: ObjectId,
    fromOwnerMemberId: ObjectId,
    toMemberId: ObjectId,
    session: ClientSession,
  ): Promise<{ previousOwner: GroupMemberDoc; newOwner: GroupMemberDoc }> {
    const { groupMembers } = await getCollections();

    const previousOwner = await groupMembers.findOneAndUpdate(
      {
        _id: fromOwnerMemberId,
        groupId,
        role: "owner",
        status: "active",
      },
      { $set: { role: "admin" } },
      { returnDocument: "after", session },
    );
    if (!previousOwner) {
      throw AppError.forbidden("Only the current owner can transfer ownership.");
    }

    const newOwner = await groupMembers.findOneAndUpdate(
      {
        _id: toMemberId,
        groupId,
        status: "active",
        userId: { $type: "objectId" },
      },
      { $set: { role: "owner" } },
      { returnDocument: "after", session },
    );
    if (!newOwner) {
      throw AppError.badRequest(
        "Ownership can only be transferred to an active registered member.",
      );
    }

    return { previousOwner, newOwner };
  },
};
