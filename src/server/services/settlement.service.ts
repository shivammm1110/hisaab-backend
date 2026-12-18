import { ObjectId } from "mongodb";
import {
  computeGroupBalances,
  getMemberNetPaise,
  orderGroupMembersDeterministic,
} from "@/domain/balance";
import { assertValidPaise, formatInr } from "@/domain/money";
import { buildSettlementPlan } from "@/domain/settlement";
import { assertValidCalendarDate } from "@/lib/dates";
import { AppError } from "@/server/api/errors";
import { AuthenticatedActor } from "@/server/auth/require-user";
import { withFinancialTransaction } from "@/server/db/client";
import { parseObjectId } from "@/server/db/collections";
import { decodeDateIdCursor } from "@/server/db/date-cursor";
import { groupActivityRepository } from "@/server/repositories/group-activity.repository";
import { expenseRepository } from "@/server/repositories/expense.repository";
import { groupMemberRepository } from "@/server/repositories/group-member.repository";
import { groupRepository } from "@/server/repositories/group.repository";
import { idempotencyRepository } from "@/server/repositories/idempotency.repository";
import { settlementRepository } from "@/server/repositories/settlement.repository";
import { groupService } from "@/server/services/group.service";
import {
  CreateSettlementInput,
  GroupBalancesWithPlanDto,
  GroupSettlementDto,
  GroupSettlementsPageDto,
  ListSettlementsQuery,
  toGroupSettlementDto,
} from "@/validation/expense-settlement";

export const settlementService = {
  async getGroupBalances(
    actor: AuthenticatedActor,
    rawGroupId: string,
  ): Promise<GroupBalancesWithPlanDto> {
    const access = await groupService.requireActiveAccess(
      rawGroupId,
      actor.userId,
      { allowDeleted: true },
    );
    const bundle = await groupRepository.findGroupLedgerBundle(
      access.group._id,
    );
    const orderedMembers = orderGroupMembersDeterministic(bundle.members);
    const balances = computeGroupBalances({
      members: orderedMembers,
      expenses: bundle.expenses,
      settlements: bundle.settlements,
    });
    const settlementPlan = buildSettlementPlan(balances.members);

    return {
      groupId: access.group._id.toHexString(),
      groupTotalPaise: balances.groupTotalPaise,
      outstandingPaise: balances.outstandingPaise,
      members: balances.members,
      settlementPlan,
    };
  },

  async listSettlements(
    actor: AuthenticatedActor,
    rawGroupId: string,
    query: ListSettlementsQuery,
  ): Promise<{ page: GroupSettlementsPageDto; nextCursor: string | null }> {
    const access = await groupService.requireActiveAccess(
      rawGroupId,
      actor.userId,
      { allowDeleted: true },
    );
    const memberId = query.memberId
      ? parseObjectId(query.memberId, "memberId")
      : undefined;
    const cursor = query.cursor ? decodeDateIdCursor(query.cursor) : undefined;

    const filters = {
      groupId: access.group._id,
      memberId,
      status: query.status,
      startDate: query.startDate,
      endDate: query.endDate,
    };

    const [{ docs, nextCursor }, summary] = await Promise.all([
      settlementRepository.listPaginated({
        ...filters,
        cursor,
        limit: query.limit,
      }),
      settlementRepository.aggregateSummary(filters),
    ]);

    return {
      page: {
        items: docs.map(toGroupSettlementDto),
        totalSettledPaise: summary.totalSettledPaise,
        count: summary.count,
      },
      nextCursor,
    };
  },

  async recordSettlement(
    actor: AuthenticatedActor,
    rawGroupId: string,
    input: CreateSettlementInput,
    idempotencyKey: string,
  ): Promise<{ settlement: GroupSettlementDto; replayed: boolean }> {
    const fromMemberId = parseObjectId(input.fromMemberId, "fromMemberId");
    const toMemberId = parseObjectId(input.toMemberId, "toMemberId");
    if (fromMemberId.equals(toMemberId)) {
      throw AppError.validation(
        "Sender and receiver must be different members.",
        { field: "toMemberId" },
      );
    }
    assertValidPaise(input.amountPaise, "amountPaise");
    assertValidCalendarDate(input.settledOn, "settledOn");
    const normalizedNote = input.note ?? "";

    const result = await withFinancialTransaction(async (session) => {
      const access = await groupService.requireActiveAccess(
        rawGroupId,
        actor.userId,
        { requireNotArchived: true },
        session,
      );

      if (!fromMemberId.equals(access.member._id)) {
        throw AppError.forbidden(
          "Only the member paying can send a settlement request from their own account.",
        );
      }

      return idempotencyRepository.executeOnce<GroupSettlementDto>({
        scope: `settlement:${access.group._id.toHexString()}`,
        key: idempotencyKey,
        requestPayload: {
          fromMemberId: input.fromMemberId,
          toMemberId: input.toMemberId,
          amountPaise: input.amountPaise,
          settledOn: input.settledOn,
          note: normalizedNote,
        },
        session,
        run: async () => {
          const [fromMember, toMember] = await Promise.all([
            groupMemberRepository.findActiveMemberById(
              access.group._id,
              fromMemberId,
              session,
            ),
            groupMemberRepository.findActiveMemberById(
              access.group._id,
              toMemberId,
              session,
            ),
          ]);

          if (!fromMember) {
            throw AppError.validation(
              "Sender must be an active member of this group.",
              { field: "fromMemberId" },
            );
          }
          if (!toMember) {
            throw AppError.validation(
              "Receiver must be an active member of this group.",
              { field: "toMemberId" },
            );
          }
          if (!fromMember._id.equals(access.member._id)) {
            throw AppError.forbidden(
              "Only the member paying can send a settlement request from their own account.",
            );
          }
          if (!toMember.userId) {
            throw AppError.validation(
              "The recipient must join with a registered account before receiving settlement requests.",
              { field: "toMemberId" },
            );
          }
          const targetRecipientUserId = toMember.userId;

          const existingPending =
            await settlementRepository.findPendingBetweenMembers(
              access.group._id,
              fromMember._id,
              toMember._id,
              session,
            );
          if (existingPending) {
            throw AppError.conflict(
              "A pending settlement request already exists between these members. Wait for confirmation or reject the existing request first.",
            );
          }

          const ledgerBundle = await groupRepository.findGroupLedgerBundle(
            access.group._id,
            session,
          );
          const liveBalances = computeGroupBalances({
            members: ledgerBundle.members,
            expenses: ledgerBundle.expenses,
            settlements: ledgerBundle.settlements,
          });
          const fromNet = getMemberNetPaise(
            liveBalances,
            fromMember._id.toHexString(),
          );
          const toNet = getMemberNetPaise(
            liveBalances,
            toMember._id.toHexString(),
          );
          const fromOwedPaise = fromNet < 0 ? -fromNet : 0;
          const toOwedPaise = toNet > 0 ? toNet : 0;

          if (fromOwedPaise <= 0) {
            throw AppError.validation(
              "You do not have an outstanding balance to settle in this group.",
              { field: "amountPaise" },
            );
          }
          if (toOwedPaise <= 0) {
            throw AppError.validation(
              `${toMember.displayNameSnapshot} is not owed any balance in this group.`,
              { field: "toMemberId" },
            );
          }

          let pendingOutgoingFromSender = 0;
          let pendingIncomingToRecipient = 0;
          for (const st of ledgerBundle.settlements) {
            if (st.deletedAt || st.status !== "pending") continue;
            if (st.fromMemberId.equals(fromMember._id)) {
              pendingOutgoingFromSender += st.amountPaise;
            }
            if (st.toMemberId.equals(toMember._id)) {
              pendingIncomingToRecipient += st.amountPaise;
            }
          }

          const remainingCapacity = Math.max(
            0,
            Math.min(
              fromOwedPaise - pendingOutgoingFromSender,
              toOwedPaise - pendingIncomingToRecipient,
            ),
          );
          if (input.amountPaise > remainingCapacity) {
            throw AppError.validation(
              remainingCapacity > 0
                ? `Settlement amount exceeds your remaining outstanding balance (${formatInr(remainingCapacity)}).`
                : "Your full outstanding balance is already committed to pending settlement requests.",
              { field: "amountPaise" },
            );
          }

          const { docs: recentGroupExpenses } =
            await expenseRepository.listPaginated(
              {
                groupId: access.group._id,
                limit: 3,
              },
              session,
            );
          const relatedExpenses = recentGroupExpenses.map(
            (e) => `${e.title} (${formatInr(e.totalPaise)})`,
          );

          const now = new Date();
          const created = await settlementRepository.create(
            {
              groupId: access.group._id,
              fromMemberId: fromMember._id,
              toMemberId: toMember._id,
              fromUserId: actor.userId,
              toUserId: targetRecipientUserId,
              amountPaise: input.amountPaise,
              note: normalizedNote,
              settledOn: input.settledOn,
              status: "pending",
              requestedByMemberId: access.member._id,
              respondedByMemberId: null,
              respondedAt: null,
              createdById: access.member._id,
              idempotencyKey,
              createdAt: now,
              updatedAt: now,
              deletedAt: null,
            },
            session,
          );

          const settlementMeta: Record<string, unknown> = {
            settlementId: created._id.toHexString(),
            groupId: access.group._id.toHexString(),
            groupName: access.group.name,
            type: "settlement",
            status: "pending",
            amountPaise: input.amountPaise,
            requestedByMemberId: access.member._id.toHexString(),
            requestedByName: access.member.displayNameSnapshot,
            fromMemberId: fromMember._id.toHexString(),
            fromUserId: actor.userId.toHexString(),
            fromName: fromMember.displayNameSnapshot,
            payerName: fromMember.displayNameSnapshot,
            toMemberId: toMember._id.toHexString(),
            toUserId: targetRecipientUserId.toHexString(),
            toName: toMember.displayNameSnapshot,
            receiverName: toMember.displayNameSnapshot,
            settledOn: input.settledOn,
            note: normalizedNote,
            relatedExpenses,
          };

          const notifications: Array<{
            userId: ObjectId;
            type: string;
            title: string;
            body: string;
            groupId: ObjectId;
            entityType: string;
            entityId: ObjectId;
            metadata: Record<string, unknown>;
            readAt: null;
            createdAt: Date;
          }> = [];

          // Notify User B (the designated recipient) to verify payment receipt.
          if (!targetRecipientUserId.equals(actor.userId)) {
            const isDirect = (access.group.kind ?? "group") === "direct";
            const contextText = isDirect
              ? "in your 1-to-1 split"
              : `in ${access.group.name}`;
            const relatedPart =
              relatedExpenses.length > 0
                ? ` · Expenses: ${relatedExpenses.slice(0, 2).join(", ")}`
                : "";
            const notePart = normalizedNote ? ` · Note: ${normalizedNote}` : "";
            notifications.push({
              userId: targetRecipientUserId,
              type: "settlement_request",
              title: isDirect
                ? `Settlement request from ${fromMember.displayNameSnapshot}`
                : `Settlement request in ${access.group.name}`,
              body: `${fromMember.displayNameSnapshot} has sent you a settlement request of ${formatInr(input.amountPaise)} ${contextText}. Please verify whether you have received the payment.${relatedPart}${notePart}`,
              groupId: access.group._id,
              entityType: "settlement",
              entityId: created._id,
              metadata: settlementMeta,
              readAt: null,
              createdAt: now,
            });
          }

          await Promise.all([
            groupRepository.touchUpdatedAt(access.group._id, now, session),
            groupActivityRepository.append(
              {
                groupId: access.group._id,
                actorMemberId: access.member._id,
                action: "settlement_requested",
                entityType: "settlement",
                entityId: created._id,
                summary: `${fromMember.displayNameSnapshot} sent settlement request of ${formatInr(input.amountPaise)} to ${toMember.displayNameSnapshot}`,
                metadata: settlementMeta,
                createdAt: now,
              },
              session,
            ),
            groupActivityRepository.enqueueManyNotifications(
              notifications,
              session,
            ),
          ]);

          return {
            resourceId: created._id,
            response: toGroupSettlementDto(created),
          };
        },
      });
    });

    return {
      settlement: result.response,
      replayed: result.replayed,
    };
  },

  async _respondToSettlement(params: {
    actor: AuthenticatedActor;
    rawGroupId: string;
    rawSettlementId: string;
    nextStatus: "completed" | "rejected";
    note?: string;
  }): Promise<GroupSettlementDto> {
    const { actor, rawGroupId, rawSettlementId, nextStatus, note } = params;
    const settlementId = parseObjectId(rawSettlementId, "settlementId");
    const isConfirm = nextStatus === "completed";

    return withFinancialTransaction(async (session) => {
      const access = await groupService.requireActiveAccess(
        rawGroupId,
        actor.userId,
        { requireNotArchived: true },
        session,
      );

      const existing = await settlementRepository.findActiveById(
        access.group._id,
        settlementId,
        session,
      );
      if (!existing) {
        throw AppError.notFound("Settlement request not found.");
      }

      const [fromMember, toMember, requestedByMember] = await Promise.all([
        groupMemberRepository.findMemberById(
          access.group._id,
          existing.fromMemberId,
          session,
        ),
        groupMemberRepository.findMemberById(
          access.group._id,
          existing.toMemberId,
          session,
        ),
        groupMemberRepository.findMemberById(
          access.group._id,
          existing.requestedByMemberId ?? existing.createdById,
          session,
        ),
      ]);

      const senderUserId = existing.fromUserId ?? fromMember?.userId ?? null;
      const isSenderOrRequester =
        (senderUserId != null && senderUserId.equals(actor.userId)) ||
        existing.fromMemberId.equals(access.member._id) ||
        existing.createdById.equals(access.member._id) ||
        (existing.requestedByMemberId != null &&
          existing.requestedByMemberId.equals(access.member._id));
      if (isSenderOrRequester) {
        throw AppError.forbidden(
          "You cannot confirm or reject your own settlement request.",
        );
      }

      const recipientUserId = existing.toUserId ?? toMember?.userId ?? null;
      if (!recipientUserId || !recipientUserId.equals(actor.userId)) {
        throw AppError.forbidden(
          "Only the designated recipient can confirm or reject this settlement request.",
        );
      }

      const currentStatus = existing.status ?? "completed";
      if (currentStatus === "completed") {
        throw AppError.conflict(
          isConfirm
            ? "This settlement has already been confirmed."
            : "Completed settlements cannot be rejected.",
        );
      }
      if (currentStatus === "rejected") {
        throw AppError.validation(
          isConfirm
            ? "Rejected settlement requests cannot be confirmed."
            : "This settlement request was already rejected.",
        );
      }

      const now = new Date();
      const rejectionNote = note?.trim() ?? "";
      const updated = await settlementRepository.transitionPendingStatus(
        {
          groupId: access.group._id,
          settlementId: existing._id,
          nextStatus,
          respondedByMemberId: access.member._id,
          rejectionReason: !isConfirm && rejectionNote ? rejectionNote : null,
          now,
        },
        session,
      );
      if (!updated) {
        throw AppError.conflict(
          "This settlement request has already been processed.",
        );
      }

      const toName = toMember?.displayNameSnapshot ?? "Member";
      const fromName = fromMember?.displayNameSnapshot ?? "Member";
      const metadata: Record<string, unknown> = {
        settlementId: updated._id.toHexString(),
        groupId: access.group._id.toHexString(),
        groupName: access.group.name,
        type: "settlement",
        status: nextStatus,
        amountPaise: updated.amountPaise,
        requestedByMemberId: (
          updated.requestedByMemberId ?? updated.createdById
        ).toHexString(),
        requestedByName: requestedByMember?.displayNameSnapshot ?? fromName,
        fromMemberId: updated.fromMemberId.toHexString(),
        fromUserId: senderUserId ? senderUserId.toHexString() : null,
        fromName,
        payerName: fromName,
        toMemberId: updated.toMemberId.toHexString(),
        toUserId: recipientUserId.toHexString(),
        toName,
        receiverName: toName,
        respondedByMemberId: access.member._id.toHexString(),
        respondedByName: access.member.displayNameSnapshot,
        settledOn: updated.settledOn,
        rejectionReason: !isConfirm && rejectionNote ? rejectionNote : null,
        note: !isConfirm && rejectionNote ? rejectionNote : updated.note,
      };

      const notifications: Array<{
        userId: ObjectId;
        type: string;
        title: string;
        body: string;
        groupId: ObjectId;
        entityType: string;
        entityId: ObjectId;
        metadata: Record<string, unknown>;
        readAt: null;
        createdAt: Date;
      }> = [];

      if (senderUserId && !senderUserId.equals(actor.userId)) {
        const isDirect = (access.group.kind ?? "group") === "direct";
        const contextText = isDirect
          ? "in your 1-to-1 split"
          : `in ${access.group.name}`;
        notifications.push({
          userId: senderUserId,
          type: isConfirm ? "settlement_confirmed" : "settlement_rejected",
          title: isConfirm
            ? isDirect
              ? `Settlement confirmed by ${toName}`
              : `Settlement confirmed in ${access.group.name}`
            : isDirect
              ? `Settlement rejected by ${toName}`
              : `Settlement rejected in ${access.group.name}`,
          body: isConfirm
            ? `${toName} confirmed your settlement request of ${formatInr(updated.amountPaise)} ${contextText}.`
            : `${toName} rejected your settlement request of ${formatInr(updated.amountPaise)} ${contextText}.${rejectionNote ? ` Reason: ${rejectionNote}` : ""}`,
          groupId: access.group._id,
          entityType: "settlement",
          entityId: updated._id,
          metadata,
          readAt: null,
          createdAt: now,
        });
      }

      await Promise.all([
        groupRepository.touchUpdatedAt(access.group._id, now, session),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: isConfirm ? "settlement_confirmed" : "settlement_rejected",
            entityType: "settlement",
            entityId: updated._id,
            summary: isConfirm
              ? `${fromName} paid ${formatInr(updated.amountPaise)} to ${toName} (Confirmed)`
              : `${toName} rejected ${fromName}'s ${formatInr(updated.amountPaise)} settlement request${rejectionNote ? ` · Reason: ${rejectionNote}` : ""}`,
            metadata,
            createdAt: now,
          },
          session,
        ),
        groupActivityRepository.markSettlementRequestNotificationsResponded(
          { settlementId: updated._id, nextStatus, now },
          session,
        ),
        groupActivityRepository.enqueueManyNotifications(notifications, session),
      ]);

      return toGroupSettlementDto(updated);
    });
  },

  async confirmSettlement(
    actor: AuthenticatedActor,
    rawGroupId: string,
    rawSettlementId: string,
  ): Promise<GroupSettlementDto> {
    return this._respondToSettlement({
      actor,
      rawGroupId,
      rawSettlementId,
      nextStatus: "completed",
    });
  },

  async rejectSettlement(
    actor: AuthenticatedActor,
    rawGroupId: string,
    rawSettlementId: string,
    note?: string,
  ): Promise<GroupSettlementDto> {
    return this._respondToSettlement({
      actor,
      rawGroupId,
      rawSettlementId,
      nextStatus: "rejected",
      note,
    });
  },

  async deleteSettlement(
    actor: AuthenticatedActor,
    rawGroupId: string,
    rawSettlementId: string,
  ): Promise<{ deleted: true; id: string }> {
    const settlementId = parseObjectId(rawSettlementId, "settlementId");

    return withFinancialTransaction(async (session) => {
      const access = await groupService.requireActiveAccess(
        rawGroupId,
        actor.userId,
        { requireNotArchived: true },
        session,
      );

      const existing = await settlementRepository.findActiveById(
        access.group._id,
        settlementId,
        session,
      );
      if (!existing) {
        throw AppError.notFound("Settlement not found.");
      }

      if (
        access.member.role === "member" &&
        !existing.createdById.equals(access.member._id)
      ) {
        throw AppError.forbidden(
          "You can only delete settlements you recorded.",
        );
      }

      const now = new Date();
      const deleted = await settlementRepository.softDelete(
        access.group._id,
        existing._id,
        now,
        session,
      );
      if (!deleted) {
        throw AppError.notFound("Settlement not found.");
      }

      await Promise.all([
        groupRepository.touchUpdatedAt(access.group._id, now, session),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: "settlement_deleted",
            entityType: "settlement",
            entityId: existing._id,
            summary: `${access.member.displayNameSnapshot} deleted a settlement of ${formatInr(existing.amountPaise)}`,
            createdAt: now,
          },
          session,
        ),
      ]);

      return { deleted: true, id: existing._id.toHexString() };
    });
  },
};
