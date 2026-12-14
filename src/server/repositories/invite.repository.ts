import crypto from "node:crypto";
import { ClientSession, ObjectId } from "mongodb";
import {
  getCollections,
  GroupInviteDoc,
  GroupMemberDoc,
} from "@/server/db/collections";

export function hashInviteToken(rawToken: string): string {
  return crypto
    .createHash("sha256")
    .update(rawToken.trim(), "utf8")
    .digest("hex");
}

export function generateInviteToken(): {
  rawToken: string;
  tokenHash: string;
} {
  const rawToken = crypto.randomBytes(32).toString("base64url");
  return {
    rawToken,
    tokenHash: hashInviteToken(rawToken),
  };
}

export const inviteRepository = {
  async listByGroup(
    groupId: ObjectId,
    options: { activeOnly?: boolean; now?: Date } = {},
    session?: ClientSession,
  ): Promise<GroupInviteDoc[]> {
    const { groupInvites } = await getCollections();
    const docs = await groupInvites
      .find({ groupId }, { session })
      .sort({ createdAt: -1, _id: -1 })
      .toArray();

    if (!options.activeOnly) {
      return docs;
    }

    const nowMs = (options.now ?? new Date()).getTime();
    return docs.filter(
      (inv) =>
        inv.revokedAt == null &&
        inv.expiresAt.getTime() > nowMs &&
        (inv.maxUses == null || inv.useCount < inv.maxUses),
    );
  },

  async findByTokenHash(
    tokenHash: string,
    session?: ClientSession,
  ): Promise<GroupInviteDoc | null> {
    const { groupInvites } = await getCollections();
    return groupInvites.findOne({ tokenHash }, { session });
  },

  async create(
    data: Omit<GroupInviteDoc, "_id">,
    session: ClientSession,
  ): Promise<GroupInviteDoc> {
    const { groupInvites } = await getCollections();
    const doc: GroupInviteDoc = {
      _id: new ObjectId(),
      ...data,
    };
    await groupInvites.insertOne(doc, { session });
    return doc;
  },

  async revoke(
    groupId: ObjectId,
    inviteId: ObjectId,
    revokedAt: Date,
    session: ClientSession,
  ): Promise<GroupInviteDoc | null> {
    const { groupInvites } = await getCollections();
    return groupInvites.findOneAndUpdate(
      {
        _id: inviteId,
        groupId,
        $or: [{ revokedAt: null }, { revokedAt: { $exists: false } }],
      },
      { $set: { revokedAt } },
      { returnDocument: "after", session },
    );
  },

  async incrementUseAtomic(
    inviteId: ObjectId,
    maxUses: number | null | undefined,
    now: Date,
    session: ClientSession,
  ): Promise<GroupInviteDoc | null> {
    const { groupInvites } = await getCollections();
    return groupInvites.findOneAndUpdate(
      {
        _id: inviteId,
        $or: [{ revokedAt: null }, { revokedAt: { $exists: false } }],
        expiresAt: { $gt: now },
        ...(maxUses != null ? { useCount: { $lt: maxUses } } : {}),
      },
      { $inc: { useCount: 1 } },
      { returnDocument: "after", session },
    );
  },

  async findMemberByGroupAndUser(
    groupId: ObjectId,
    userId: ObjectId,
    session: ClientSession,
  ): Promise<GroupMemberDoc | null> {
    const { groupMembers } = await getCollections();
    return groupMembers.findOne({ groupId, userId }, { session });
  },

  async claimPlaceholderAtomic(
    params: {
      groupId: ObjectId;
      placeholderMemberId: ObjectId;
      userId: ObjectId;
      displayNameSnapshot: string;
      inviteId: ObjectId;
    },
    session: ClientSession,
  ): Promise<GroupMemberDoc | null> {
    const { groupMembers } = await getCollections();
    return groupMembers.findOneAndUpdate(
      {
        _id: params.placeholderMemberId,
        groupId: params.groupId,
        userId: null,
        status: "active",
      },
      {
        $set: {
          userId: params.userId,
          placeholderName: null,
          displayNameSnapshot: params.displayNameSnapshot,
          joinedViaInviteId: params.inviteId,
        },
      },
      { returnDocument: "after", session },
    );
  },

  async reactivateFormerMember(
    params: {
      groupId: ObjectId;
      memberId: ObjectId;
      displayNameSnapshot: string;
      inviteId: ObjectId;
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
          joinedViaInviteId: params.inviteId,
        },
      },
      { returnDocument: "after", session },
    );
  },
};
