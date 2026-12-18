import { ClientSession, Filter, ObjectId } from "mongodb";
import { isMongoDuplicateKeyError } from "@/server/api/errors";
import {
  getCollections,
  GroupMemberDoc,
  UserContactDoc,
} from "@/server/db/collections";

export interface ContactNameLookup {
  resolve(member: Pick<GroupMemberDoc, "userId" | "guestUserId" | "guestPhone">): string | null;
  resolveByPhone(phone: string): string | null;
  resolveByUserId(userId: ObjectId): string | null;
}

export const userContactRepository = {
  async listByOwner(
    ownerUserId: ObjectId,
    session?: ClientSession,
  ): Promise<UserContactDoc[]> {
    const { userContacts } = await getCollections();
    return userContacts.find({ ownerUserId }, { session }).toArray();
  },

  buildLookup(contacts: readonly UserContactDoc[]): ContactNameLookup {
    const byUserId = new Map<string, string>();
    const byGuestId = new Map<string, string>();
    const byPhone = new Map<string, string>();

    for (const c of contacts) {
      const clean = c.customName.trim();
      if (!clean) continue;
      if (c.targetUserId) {
        byUserId.set(c.targetUserId.toHexString(), clean);
      }
      if (c.targetGuestId) {
        byGuestId.set(c.targetGuestId.toHexString(), clean);
      }
      if (c.targetPhone) {
        byPhone.set(c.targetPhone, clean);
      }
    }

    return {
      resolve(member) {
        if (member.userId) {
          const hit = byUserId.get(member.userId.toHexString());
          if (hit) return hit;
        }
        if (member.guestUserId) {
          const hit = byGuestId.get(member.guestUserId.toHexString());
          if (hit) return hit;
        }
        if (member.guestPhone) {
          const hit = byPhone.get(member.guestPhone);
          if (hit) return hit;
        }
        return null;
      },
      resolveByPhone(phone) {
        return byPhone.get(phone) ?? null;
      },
      resolveByUserId(userId) {
        return byUserId.get(userId.toHexString()) ?? null;
      },
    };
  },

  async findLookupForOwner(
    ownerUserId: ObjectId,
    session?: ClientSession,
  ): Promise<ContactNameLookup> {
    const docs = await this.listByOwner(ownerUserId, session);
    return this.buildLookup(docs);
  },

  async upsertAlias(
    params: {
      ownerUserId: ObjectId;
      targetPhone?: string | null;
      targetGuestId?: ObjectId | null;
      targetUserId?: ObjectId | null;
      customName: string;
      now: Date;
    },
    session: ClientSession,
  ): Promise<void> {
    const { userContacts } = await getCollections();
    const cleanName = params.customName.trim();
    const matchConditions: Filter<UserContactDoc>[] = [];
    if (params.targetPhone) {
      matchConditions.push({ targetPhone: params.targetPhone });
    }
    if (params.targetUserId) {
      matchConditions.push({ targetUserId: params.targetUserId });
    }
    if (params.targetGuestId) {
      matchConditions.push({ targetGuestId: params.targetGuestId });
    }
    if (matchConditions.length === 0) return;

    const filter: Filter<UserContactDoc> = {
      ownerUserId: params.ownerUserId,
      $or: matchConditions,
    };

    if (!cleanName) {
      await userContacts.deleteMany(filter, { session });
      return;
    }

    const existing = await userContacts.findOne(filter, { session });
    if (existing) {
      await userContacts.updateOne(
        { _id: existing._id },
        {
          $set: {
            customName: cleanName,
            ...(params.targetPhone ? { targetPhone: params.targetPhone } : {}),
            ...(params.targetGuestId ? { targetGuestId: params.targetGuestId } : {}),
            ...(params.targetUserId ? { targetUserId: params.targetUserId } : {}),
            updatedAt: params.now,
          },
        },
        { session },
      );
      return;
    }

    const doc: UserContactDoc = {
      _id: new ObjectId(),
      ownerUserId: params.ownerUserId,
      targetPhone: params.targetPhone ?? null,
      targetGuestId: params.targetGuestId ?? null,
      targetUserId: params.targetUserId ?? null,
      customName: cleanName,
      createdAt: params.now,
      updatedAt: params.now,
    };
    try {
      await userContacts.insertOne(doc, { session });
    } catch (err) {
      if (isMongoDuplicateKeyError(err)) {
        await userContacts.updateOne(
          filter,
          { $set: { customName: cleanName, updatedAt: params.now } },
          { session },
        );
        return;
      }
      throw err;
    }
  },

  async bindLinkedUser(
    params: {
      targetPhone: string;
      targetGuestId?: ObjectId | null;
      userId: ObjectId;
      now: Date;
    },
    session: ClientSession,
  ): Promise<void> {
    const { userContacts } = await getCollections();
    const orClauses: Filter<UserContactDoc>[] = [
      { targetPhone: params.targetPhone },
    ];
    if (params.targetGuestId) {
      orClauses.push({ targetGuestId: params.targetGuestId });
    }

    const matchingDocs = await userContacts
      .find({ $or: orClauses }, { session })
      .toArray();

    for (const c of matchingDocs) {
      if (c.ownerUserId.equals(params.userId)) continue;
      if (c.targetUserId && c.targetUserId.equals(params.userId)) continue;

      const existingForUser = await userContacts.findOne(
        {
          ownerUserId: c.ownerUserId,
          targetUserId: params.userId,
          _id: { $ne: c._id },
        },
        { session },
      );
      if (existingForUser) {
        // Owner already has a separate contact alias for this userId; ensure phone/guest links stay intact without violating user_contacts_owner_user_unique
        await userContacts.deleteOne({ _id: c._id }, { session });
        continue;
      }

      await userContacts.updateOne(
        { _id: c._id },
        {
          $set: {
            targetUserId: params.userId,
            ...(params.targetGuestId && !c.targetGuestId
              ? { targetGuestId: params.targetGuestId }
              : {}),
            updatedAt: params.now,
          },
        },
        { session },
      );
    }
  },
};
