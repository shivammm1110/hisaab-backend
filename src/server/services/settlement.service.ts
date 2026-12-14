import { ObjectId } from "mongodb";
import {
  computeGroupBalances,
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

      if (
        access.member.role === "member" &&
        !fromMemberId.equals(access.member._id) &&
        !toMemberId.equals(access.member._id)
      ) {
        throw AppError.forbidden(
          "Members can only record settlements involving themselves.",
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
          if (!fromMember.userId) {
            throw AppError.validation(
              "The payer must join with a registered account before requesting settlement confirmation.",
              { field: "fromMemberId" },
            );
          }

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
            fromName: fromMember.displayNameSnapshot,
            payerName: fromMember.displayNameSnapshot,
            toMemberId: toMember._id.toHexString(),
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

          // Notify Person A (the payer who owes money) so they can confirm or reject.
          if (!fromMember.userId.equals(actor.userId)) {
            const relatedPart =
              relatedExpenses.length > 0
                ? ` · Expenses: ${relatedExpenses.slice(0, 2).join(", ")}`
                : "";
            const notePart = normalizedNote ? ` · Note: ${normalizedNote}` : "";
            notifications.push({
              userId: fromMember.userId,
              type: "settlement_request",
              title: `Settlement request in ${access.group.name}`,
              body: `Requested by ${access.member.displayNameSnapshot} · Payer: ${fromMember.displayNameSnapshot} owes ${formatInr(input.amountPaise)} to ${toMember.displayNameSnapshot} · Group: ${access.group.name}${relatedPart}${notePart}`,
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
                summary: `${access.member.displayNameSnapshot} requested ${formatInr(input.amountPaise)} (${fromMember.displayNameSnapshot} → ${toMember.displayNameSnapshot})`,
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

  async confirmSettlement(
    actor: AuthenticatedActor,
    rawGroupId: string,
    rawSettlementId: string,
  ): Promise<GroupSettlementDto> {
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

      if (!fromMember?.userId || !fromMember.userId.equals(actor.userId)) {
        throw AppError.forbidden(
          "Only the payer responsible for paying can confirm this settlement.",
        );
      }

      const currentStatus = existing.status ?? "completed";
      if (currentStatus === "completed") {
        throw AppError.conflict("This settlement has already been confirmed.");
      }
      if (currentStatus === "rejected") {
        throw AppError.validation(
          "Rejected settlement requests cannot be confirmed.",
        );
      }

      const now = new Date();
      const updated = await settlementRepository.transitionPendingStatus(
        {
          groupId: access.group._id,
          settlementId: existing._id,
          nextStatus: "completed",
          respondedByMemberId: access.member._id,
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
      const fromName = fromMember.displayNameSnapshot;
      const metadata: Record<string, unknown> = {
        settlementId: updated._id.toHexString(),
        groupId: access.group._id.toHexString(),
        groupName: access.group.name,
        type: "settlement",
        status: "completed",
        amountPaise: updated.amountPaise,
        requestedByMemberId: (
          updated.requestedByMemberId ?? updated.createdById
        ).toHexString(),
        requestedByName: requestedByMember?.displayNameSnapshot ?? toName,
        fromMemberId: updated.fromMemberId.toHexString(),
        fromName,
        payerName: fromName,
        toMemberId: updated.toMemberId.toHexString(),
        toName,
        receiverName: toName,
        respondedByMemberId: access.member._id.toHexString(),
        respondedByName: access.member.displayNameSnapshot,
        settledOn: updated.settledOn,
        note: updated.note,
      };

      const recipientIds = new Map<string, ObjectId>();
      for (const m of [toMember, requestedByMember]) {
        if (m?.userId && !m.userId.equals(actor.userId)) {
          recipientIds.set(m.userId.toHexString(), m.userId);
        }
      }
      const notifications = Array.from(recipientIds.values()).map((userId) => ({
        userId,
        type: "settlement_confirmed",
        title: `Settlement confirmed in ${access.group.name}`,
        body: `${fromName} confirmed paying ${formatInr(updated.amountPaise)} to ${toName}`,
        groupId: access.group._id,
        entityType: "settlement",
        entityId: updated._id,
        metadata,
        readAt: null,
        createdAt: now,
      }));

      await Promise.all([
        groupRepository.touchUpdatedAt(access.group._id, now, session),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: "settlement_confirmed",
            entityType: "settlement",
            entityId: updated._id,
            summary: `${fromName} paid ${formatInr(updated.amountPaise)} to ${toName} (Completed)`,
            metadata,
            createdAt: now,
          },
          session,
        ),
        groupActivityRepository.markSettlementRequestNotificationsResponded(
          { settlementId: updated._id, nextStatus: "completed", now },
          session,
        ),
        groupActivityRepository.enqueueManyNotifications(notifications, session),
      ]);

      return toGroupSettlementDto(updated);
    });
  },

  async rejectSettlement(
    actor: AuthenticatedActor,
    rawGroupId: string,
    rawSettlementId: string,
    note?: string,
  ): Promise<GroupSettlementDto> {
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

      if (!fromMember?.userId || !fromMember.userId.equals(actor.userId)) {
        throw AppError.forbidden(
          "Only the payer responsible for paying can reject this settlement.",
        );
      }

      const currentStatus = existing.status ?? "completed";
      if (currentStatus === "completed") {
        throw AppError.conflict(
          "Completed settlements cannot be rejected.",
        );
      }
      if (currentStatus === "rejected") {
        throw AppError.validation(
          "This settlement request was already rejected.",
        );
      }

      const now = new Date();
      const updated = await settlementRepository.transitionPendingStatus(
        {
          groupId: access.group._id,
          settlementId: existing._id,
          nextStatus: "rejected",
          respondedByMemberId: access.member._id,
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
      const fromName = fromMember.displayNameSnapshot;
      const rejectionNote = note?.trim() ?? "";
      const metadata: Record<string, unknown> = {
        settlementId: updated._id.toHexString(),
        groupId: access.group._id.toHexString(),
        groupName: access.group.name,
        type: "settlement",
        status: "rejected",
        amountPaise: updated.amountPaise,
        requestedByMemberId: (
          updated.requestedByMemberId ?? updated.createdById
        ).toHexString(),
        requestedByName: requestedByMember?.displayNameSnapshot ?? toName,
        fromMemberId: updated.fromMemberId.toHexString(),
        fromName,
        payerName: fromName,
        toMemberId: updated.toMemberId.toHexString(),
        toName,
        receiverName: toName,
        respondedByMemberId: access.member._id.toHexString(),
        respondedByName: access.member.displayNameSnapshot,
        settledOn: updated.settledOn,
        note: rejectionNote || updated.note,
      };

      const recipientIds = new Map<string, ObjectId>();
      for (const m of [toMember, requestedByMember]) {
        if (m?.userId && !m.userId.equals(actor.userId)) {
          recipientIds.set(m.userId.toHexString(), m.userId);
        }
      }
      const notifications = Array.from(recipientIds.values()).map((userId) => ({
        userId,
        type: "settlement_rejected",
        title: `Settlement rejected in ${access.group.name}`,
        body: `${fromName} rejected the ${formatInr(updated.amountPaise)} settlement request (${toName})`,
        groupId: access.group._id,
        entityType: "settlement",
        entityId: updated._id,
        metadata,
        readAt: null,
        createdAt: now,
      }));

      await Promise.all([
        groupRepository.touchUpdatedAt(access.group._id, now, session),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: "settlement_rejected",
            entityType: "settlement",
            entityId: updated._id,
            summary: `${fromName} rejected ${formatInr(updated.amountPaise)} settlement request to ${toName}`,
            metadata,
            createdAt: now,
          },
          session,
        ),
        groupActivityRepository.markSettlementRequestNotificationsResponded(
          { settlementId: updated._id, nextStatus: "rejected", now },
          session,
        ),
        groupActivityRepository.enqueueManyNotifications(notifications, session),
      ]);

      return toGroupSettlementDto(updated);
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
