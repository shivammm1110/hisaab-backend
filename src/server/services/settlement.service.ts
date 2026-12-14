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

          const now = new Date();
          const created = await settlementRepository.create(
            {
              groupId: access.group._id,
              fromMemberId: fromMember._id,
              toMemberId: toMember._id,
              amountPaise: input.amountPaise,
              note: normalizedNote,
              settledOn: input.settledOn,
              createdById: access.member._id,
              idempotencyKey,
              createdAt: now,
              deletedAt: null,
            },
            session,
          );

          const recipientUserIds = new Map<string, ObjectId>();
          for (const target of [fromMember, toMember]) {
            if (target.userId && !target.userId.equals(actor.userId)) {
              recipientUserIds.set(target.userId.toHexString(), target.userId);
            }
          }

          const notifications = Array.from(recipientUserIds.values()).map(
            (userId) => ({
              userId,
              type: "settlement_recorded",
              title: `Settlement recorded in ${access.group.name}`,
              body: `${fromMember.displayNameSnapshot} → ${toMember.displayNameSnapshot}: ${formatInr(input.amountPaise)}`,
              groupId: access.group._id,
              entityType: "balances",
              entityId: created._id,
              readAt: null,
              createdAt: now,
            }),
          );

          await Promise.all([
            groupRepository.touchUpdatedAt(access.group._id, now, session),
            groupActivityRepository.append(
              {
                groupId: access.group._id,
                actorMemberId: access.member._id,
                action: "settlement_recorded",
                entityType: "settlement",
                entityId: created._id,
                summary: `${fromMember.displayNameSnapshot} settled ${formatInr(input.amountPaise)} with ${toMember.displayNameSnapshot}`,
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
