import { ClientSession, ObjectId } from "mongodb";
import { AppError, isMongoDuplicateKeyError } from "@/server/api/errors";
import { getCollections, GuestUserDoc } from "@/server/db/collections";

export const guestUserRepository = {
  async findByPhone(
    phone: string,
    session?: ClientSession,
  ): Promise<GuestUserDoc | null> {
    const { guestUsers } = await getCollections();
    return guestUsers.findOne({ phone }, { session });
  },

  async findById(
    id: ObjectId,
    session?: ClientSession,
  ): Promise<GuestUserDoc | null> {
    const { guestUsers } = await getCollections();
    return guestUsers.findOne({ _id: id }, { session });
  },

  async findOrCreateByPhone(
    params: {
      phone: string;
      defaultName: string;
      createdByUserId: ObjectId;
      now: Date;
    },
    session: ClientSession,
  ): Promise<GuestUserDoc> {
    const { guestUsers } = await getCollections();
    const existing = await guestUsers.findOne(
      { phone: params.phone },
      { session },
    );
    if (existing) return existing;

    const doc: GuestUserDoc = {
      _id: new ObjectId(),
      phone: params.phone,
      defaultName: params.defaultName,
      linkedUserId: null,
      linkedAt: null,
      createdByUserId: params.createdByUserId,
      createdAt: params.now,
      updatedAt: params.now,
    };

    try {
      await guestUsers.insertOne(doc, { session });
      return doc;
    } catch (err) {
      if (isMongoDuplicateKeyError(err)) {
        const retry = await guestUsers.findOne(
          { phone: params.phone },
          { session },
        );
        if (retry) return retry;
      }
      throw err;
    }
  },

  async claimForVerifiedUser(
    params: {
      phone: string;
      userId: ObjectId;
      now: Date;
    },
    session: ClientSession,
  ): Promise<GuestUserDoc | null> {
    const { guestUsers } = await getCollections();
    const existing = await guestUsers.findOne(
      { phone: params.phone },
      { session },
    );
    if (!existing) return null;

    if (existing.linkedUserId && !existing.linkedUserId.equals(params.userId)) {
      throw AppError.conflict(
        "This phone number's guest ledger is already linked to another registered account.",
      );
    }

    if (existing.linkedUserId && existing.linkedUserId.equals(params.userId)) {
      return existing;
    }

    const claimed = await guestUsers.findOneAndUpdate(
      {
        _id: existing._id,
        $or: [{ linkedUserId: null }, { linkedUserId: { $exists: false } }],
      },
      {
        $set: {
          linkedUserId: params.userId,
          linkedAt: params.now,
          updatedAt: params.now,
        },
      },
      { returnDocument: "after", session },
    );

    if (!claimed) {
      const refreshed = await guestUsers.findOne(
        { _id: existing._id },
        { session },
      );
      if (
        refreshed?.linkedUserId &&
        !refreshed.linkedUserId.equals(params.userId)
      ) {
        throw AppError.conflict(
          "This phone number's guest ledger is already linked to another registered account.",
        );
      }
      return refreshed;
    }

    return claimed;
  },
};
