import { ClientSession, ObjectId } from "mongodb";
import { AppError, isMongoDuplicateKeyError } from "@/server/api/errors";
import { getDb } from "@/server/db/client";
import { getCollections, SessionDoc, UserDoc } from "@/server/db/collections";

export const userRepository = {
  async findActiveById(
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<UserDoc | null> {
    const { users } = await getCollections();
    return users.findOne(
      {
        _id: userId,
        $or: [{ deletedAt: { $exists: false } }, { deletedAt: null }],
      },
      { session },
    );
  },

  async findManyActiveByIds(
    userIds: ObjectId[],
    session?: ClientSession,
  ): Promise<UserDoc[]> {
    if (userIds.length === 0) return [];
    const { users } = await getCollections();
    return users
      .find(
        {
          _id: { $in: userIds },
          $or: [{ deletedAt: { $exists: false } }, { deletedAt: null }],
        },
        { session },
      )
      .toArray();
  },

  async findActiveByPhone(
    normalizedPhone: string,
    session?: ClientSession,
  ): Promise<UserDoc | null> {
    const { users } = await getCollections();
    return users.findOne(
      {
        phone: normalizedPhone,
        $or: [{ deletedAt: { $exists: false } }, { deletedAt: null }],
      },
      { session },
    );
  },

  async findCredentialPasswordHash(
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<string | null> {
    const db = await getDb();
    const account = await db.collection("accounts").findOne(
      {
        userId: { $in: [userId, userId.toHexString()] },
        providerId: "credential",
      },
      { session, projection: { password: 1 } },
    );
    return typeof account?.password === "string" ? account.password : null;
  },

  async updateProfile(
    userId: ObjectId,
    patch: Partial<Pick<UserDoc, "name" | "phone" | "theme" | "timezone">>,
    session?: ClientSession,
  ): Promise<UserDoc | null> {
    const { users, groupMembers } = await getCollections();
    const now = new Date();
    let updated: UserDoc | null;
    try {
      updated = await users.findOneAndUpdate(
        {
          _id: userId,
          $or: [{ deletedAt: { $exists: false } }, { deletedAt: null }],
        },
        {
          $set: {
            ...patch,
            ...(patch.phone !== undefined ? { phoneVerifiedAt: null } : {}),
            updatedAt: now,
          },
        },
        { returnDocument: "after", session },
      );
    } catch (err) {
      if (isMongoDuplicateKeyError(err)) {
        throw AppError.badRequest(
          "An account with this phone number already exists.",
          { field: "phone" },
        );
      }
      throw err;
    }

    if (updated && patch.name) {
      await groupMembers.updateMany(
        { userId },
        { $set: { displayNameSnapshot: patch.name } },
        { session },
      );
    }
    return updated;
  },

  async markPhoneVerified(
    userId: ObjectId,
    now: Date,
    session?: ClientSession,
  ): Promise<void> {
    const { users } = await getCollections();
    await users.updateOne(
      {
        _id: userId,
        $or: [{ phoneVerifiedAt: null }, { phoneVerifiedAt: { $exists: false } }],
      },
      { $set: { phoneVerifiedAt: now, updatedAt: now } },
      { session },
    );
  },

  async listActiveSessions(userId: ObjectId): Promise<SessionDoc[]> {
    const { sessions } = await getCollections();
    const now = new Date();
    return sessions
      .find({
        userId: { $in: [userId, userId.toHexString()] } as never,
        expiresAt: { $gt: now },
      })
      .sort({ updatedAt: -1 })
      .toArray();
  },

  async revokeOtherSessions(
    userId: ObjectId,
    currentSessionId: ObjectId,
  ): Promise<number> {
    const { sessions, refreshTokens } = await getCollections();
    const now = new Date();
    const [res] = await Promise.all([
      sessions.deleteMany({
        userId: { $in: [userId, userId.toHexString()] } as never,
        _id: { $ne: currentSessionId },
      }),
      refreshTokens.updateMany(
        {
          userId,
          sessionId: { $ne: currentSessionId },
          revokedAt: null,
        },
        { $set: { revokedAt: now, updatedAt: now } },
      ),
    ]);
    return res.deletedCount;
  },

  /**
   * Anonymises the user and deletes all personal-class documents inside a transaction,
   * leaving group ledger rows intact under "Deleted user" (Section B M1 / D3).
   */
  async anonymiseAndErasePersonalData(
    userId: ObjectId,
    session: ClientSession,
  ): Promise<void> {
    const db = await getDb();
    const cols = await getCollections();
    const now = new Date();

    const userLoans = await cols.loans
      .find({ ownerId: userId }, { session, projection: { _id: 1 } })
      .toArray();
    const loanIds = userLoans.map((l) => l._id);

    await cols.personalTransactions.deleteMany({ userId }, { session });
    if (loanIds.length > 0) {
      await cols.loanPayments.deleteMany(
        { loanId: { $in: loanIds } },
        { session },
      );
    }
    await cols.loans.deleteMany({ ownerId: userId }, { session });
    await cols.contacts.deleteMany({ ownerId: userId }, { session });
    await cols.userContacts.deleteMany({ ownerUserId: userId }, { session });
    await cols.categories.deleteMany({ userId }, { session });
    await cols.notifications.deleteMany({ userId }, { session });

    // Remove auth sessions, refresh tokens, and credential/OAuth accounts
    await cols.sessions.deleteMany(
      { userId: { $in: [userId, userId.toHexString()] } as never },
      { session },
    );
    await cols.refreshTokens.deleteMany({ userId }, { session });
    await db
      .collection("accounts")
      .deleteMany(
        { userId: { $in: [userId, userId.toHexString()] } },
        { session },
      );

    // Anonymise retained user document and preserve group ledger history
    await cols.users.updateOne(
      { _id: userId },
      {
        $set: {
          name: "Deleted user",
          email: `deleted_${userId.toHexString()}@anonymised.local`,
          phone: null,
          image: null,
          deletedAt: now,
          updatedAt: now,
        },
      },
      { session },
    );

    await cols.groupMembers.updateMany(
      { userId },
      {
        $set: {
          displayNameSnapshot: "Deleted user",
          status: "left",
          leftAt: now,
        },
      },
      { session },
    );
  },
};
