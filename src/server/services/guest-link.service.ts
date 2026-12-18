import { ClientSession, Filter, ObjectId } from "mongodb";
import { tryNormalizePhoneNumber } from "@/domain/phone";
import { withFinancialTransaction } from "@/server/db/client";
import { getCollections, GroupMemberDoc } from "@/server/db/collections";
import { groupActivityRepository } from "@/server/repositories/group-activity.repository";
import { guestUserRepository } from "@/server/repositories/guest-user.repository";
import { userContactRepository } from "@/server/repositories/user-contact.repository";
import { userRepository } from "@/server/repositories/user.repository";

async function mergeDuplicateGuestMemberIntoExisting(
  params: {
    groupId: ObjectId;
    guestMember: GroupMemberDoc;
    existingMember: GroupMemberDoc;
    userId: ObjectId;
    displayName: string;
    guestUserId?: ObjectId | null;
    guestPhone: string;
    now: Date;
  },
  session: ClientSession,
): Promise<void> {
  const {
    groupId,
    guestMember,
    existingMember,
    userId,
    displayName,
    guestUserId,
    guestPhone,
    now,
  } = params;
  const { groupMembers, expenses, settlements, groupActivities, notifications } =
    await getCollections();

  await Promise.all([
    expenses.updateMany(
      { groupId, "payers.memberId": guestMember._id },
      { $set: { "payers.$[el].memberId": existingMember._id } },
      { arrayFilters: [{ "el.memberId": guestMember._id }], session },
    ),
    expenses.updateMany(
      { groupId, "splits.memberId": guestMember._id },
      { $set: { "splits.$[el].memberId": existingMember._id } },
      { arrayFilters: [{ "el.memberId": guestMember._id }], session },
    ),
    expenses.updateMany(
      { groupId, createdById: guestMember._id },
      { $set: { createdById: existingMember._id } },
      { session },
    ),
    expenses.updateMany(
      { groupId, updatedById: guestMember._id },
      { $set: { updatedById: existingMember._id } },
      { session },
    ),
    expenses.updateMany(
      { groupId, "editHistory.editedByMemberId": guestMember._id },
      { $set: { "editHistory.$[el].editedByMemberId": existingMember._id } },
      {
        arrayFilters: [{ "el.editedByMemberId": guestMember._id }],
        session,
      },
    ),
    settlements.updateMany(
      { groupId, fromMemberId: guestMember._id },
      { $set: { fromMemberId: existingMember._id, fromUserId: userId } },
      { session },
    ),
    settlements.updateMany(
      { groupId, toMemberId: guestMember._id },
      { $set: { toMemberId: existingMember._id, toUserId: userId } },
      { session },
    ),
    settlements.updateMany(
      { groupId, requestedByMemberId: guestMember._id },
      { $set: { requestedByMemberId: existingMember._id } },
      { session },
    ),
    settlements.updateMany(
      { groupId, respondedByMemberId: guestMember._id },
      { $set: { respondedByMemberId: existingMember._id } },
      { session },
    ),
    settlements.updateMany(
      { groupId, createdById: guestMember._id },
      { $set: { createdById: existingMember._id } },
      { session },
    ),
    groupActivities.updateMany(
      { groupId, actorMemberId: guestMember._id },
      { $set: { actorMemberId: existingMember._id } },
      { session },
    ),
    notifications.updateMany(
      { groupId, entityId: guestMember._id },
      { $set: { entityId: existingMember._id } },
      { session },
    ),
  ]);

  await groupMembers.updateOne(
    { _id: existingMember._id },
    {
      $set: {
        status:
          existingMember.status === "active" || guestMember.status === "active"
            ? "active"
            : existingMember.status,
        leftAt:
          existingMember.status === "active" || guestMember.status === "active"
            ? null
            : existingMember.leftAt ?? null,
        displayNameSnapshot: displayName,
        ...(guestUserId ? { guestUserId } : {}),
        guestPhone,
      },
    },
    { session },
  );

  await groupMembers.deleteOne({ _id: guestMember._id }, { session });
  await groupActivities.insertOne(
    {
      _id: new ObjectId(),
      groupId,
      actorMemberId: existingMember._id,
      action: "member_joined",
      entityType: "member",
      entityId: existingMember._id,
      summary: `${displayName} linked their Hisaab account`,
      createdAt: now,
    },
    { session },
  );
}

export const guestLinkService = {
  /**
   * Atomically and idempotently links verified user accounts to all matching
   * unlinked guest identities and group memberships by verified 10-digit phone.
   */
  async linkVerifiedUserAccount(
    userId: ObjectId,
    outerSession?: ClientSession,
  ): Promise<{ linkedMembersCount: number }> {
    const runWithSession = async (session: ClientSession) => {
      const user = await userRepository.findActiveById(userId, session);
      if (!user || user.deletedAt || !user.emailVerified) {
        return { linkedMembersCount: 0 };
      }

      const rawPhone = typeof user.phone === "string" ? user.phone.trim() : "";
      const normalizedPhone = tryNormalizePhoneNumber(rawPhone);
      if (!normalizedPhone) {
        return { linkedMembersCount: 0 };
      }

      const now = new Date();
      if (!user.phoneVerifiedAt) {
        await userRepository.markPhoneVerified(user._id, now, session);
      }

      const guestUser = await guestUserRepository.claimForVerifiedUser(
        {
          phone: normalizedPhone,
          userId: user._id,
          now,
        },
        session,
      );

      await userContactRepository.bindLinkedUser(
        {
          targetPhone: normalizedPhone,
          targetGuestId: guestUser?._id ?? null,
          userId: user._id,
          now,
        },
        session,
      );

      const { groupMembers, groups, settlements } = await getCollections();
      const memberOrFilter: Filter<GroupMemberDoc>[] = [
        { guestPhone: normalizedPhone },
      ];
      if (guestUser) {
        memberOrFilter.push({ guestUserId: guestUser._id });
      }

      const unlinkedGuests = await groupMembers
        .find(
          {
            userId: null,
            $or: memberOrFilter,
          },
          { session },
        )
        .toArray();

      if (unlinkedGuests.length === 0) {
        return { linkedMembersCount: 0 };
      }

      const linkedMemberIds: ObjectId[] = [];
      const linkedActiveGroupIds: ObjectId[] = [];

      for (const gm of unlinkedGuests) {
        const existingInGroup = await groupMembers.findOne(
          { groupId: gm.groupId, userId: user._id },
          { session },
        );

        if (existingInGroup) {
          await mergeDuplicateGuestMemberIntoExisting(
            {
              groupId: gm.groupId,
              guestMember: gm,
              existingMember: existingInGroup,
              userId: user._id,
              displayName: user.name,
              guestUserId: guestUser?._id ?? gm.guestUserId ?? null,
              guestPhone: normalizedPhone,
              now,
            },
            session,
          );
          linkedMemberIds.push(existingInGroup._id);
        } else {
          await groupMembers.updateOne(
            { _id: gm._id, userId: null },
            {
              $set: {
                userId: user._id,
                guestUserId: guestUser?._id ?? gm.guestUserId ?? null,
                guestPhone: normalizedPhone,
                displayNameSnapshot: user.name,
              },
            },
            { session },
          );
          linkedMemberIds.push(gm._id);
        }

        const grp = await groups.findOne({ _id: gm.groupId }, { session });
        if (grp && !grp.deletedAt && grp.status !== "deleted") {
          linkedActiveGroupIds.push(grp._id);
        }
      }

      if (linkedMemberIds.length > 0) {
        await Promise.all([
          settlements.updateMany(
            { fromMemberId: { $in: linkedMemberIds } },
            { $set: { fromUserId: user._id } },
            { session },
          ),
          settlements.updateMany(
            { toMemberId: { $in: linkedMemberIds } },
            { $set: { toUserId: user._id } },
            { session },
          ),
        ]);
      }

      if (linkedActiveGroupIds.length > 0) {
        const firstGroup = await groups.findOne(
          { _id: linkedActiveGroupIds[0]! },
          { session },
        );
        await groupActivityRepository.enqueueNotification(
          {
            userId: user._id,
            type: "guest_linked",
            title: "Existing guest expenses linked",
            body: `Linked ${linkedActiveGroupIds.length} ${linkedActiveGroupIds.length === 1 ? "group" : "groups"} (including ${firstGroup?.name ?? "shared splits"}) to your verified mobile number.`,
            groupId: linkedActiveGroupIds[0] ?? null,
            entityType: "balances",
            entityId: linkedActiveGroupIds[0] ?? null,
            metadata: {
              linkedGroupCount: linkedActiveGroupIds.length,
            },
            readAt: null,
            createdAt: now,
          },
          session,
        );
      }

      return { linkedMembersCount: linkedMemberIds.length };
    };

    if (outerSession) {
      return runWithSession(outerSession);
    }
    return withFinancialTransaction(runWithSession);
  },
};
