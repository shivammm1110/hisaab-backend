import { Router } from "express";
import { adaptRoute } from "@/server/api/express-adapter";
import { enforceRateLimit } from "@/server/api/rate-limit";
import {
  ok,
  parseJsonBody,
  parseOptionalJsonBody,
  parseSearchParams,
  requireIdempotencyKey,
  withApi,
} from "@/server/api/response";
import { requireUser } from "@/server/auth/require-user";
import { expenseService } from "@/server/services/expense.service";
import { groupService } from "@/server/services/group.service";
import { inviteService } from "@/server/services/invite.service";
import { notificationService } from "@/server/services/notification.service";
import { settlementService } from "@/server/services/settlement.service";
import {
  createGroupExpenseSchema,
  createSettlementSchema,
  listGroupExpensesQuerySchema,
  listSettlementsQuerySchema,
  rejectSettlementSchema,
  updateGroupExpenseSchema,
} from "@/validation/expense-settlement";
import {
  addGroupMemberSchema,
  archiveGroupSchema,
  changeMemberRoleSchema,
  createGroupSchema,
  listGroupsQuerySchema,
  transferOwnershipSchema,
  updateGroupSchema,
  updateMemberContactNameSchema,
} from "@/validation/group";
import { createInviteSchema } from "@/validation/invite";
import {
  listGroupActivityQuerySchema,
  sendPaymentReminderSchema,
} from "@/validation/notification";

export const groupsRouter = Router();

groupsRouter.get(
  "/sync",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const snapshots = await groupService.syncAllGroups(actor);
      return ok(snapshots);
    }),
  ),
);

groupsRouter.get(
  "/",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const query = parseSearchParams(req, listGroupsQuerySchema);
      const groups = await groupService.listGroups(actor, query);
      return ok(groups);
    }),
  ),
);

groupsRouter.post(
  "/",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, createGroupSchema);
      const detail = await groupService.createGroup(actor, body);
      return ok(detail, {}, 201);
    }),
  ),
);

groupsRouter.get(
  "/:groupId/sync",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const snapshot = await groupService.syncGroupDetail(
        actor,
        ctx.params.groupId,
      );
      return ok(snapshot);
    }),
  ),
);

groupsRouter.get(
  "/:groupId",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const detail = await groupService.getGroupDetail(actor, ctx.params.groupId);
      return ok(detail);
    }),
  ),
);

groupsRouter.patch(
  "/:groupId",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, updateGroupSchema);
      const updated = await groupService.updateGroup(
        actor,
        ctx.params.groupId,
        body,
      );
      return ok(updated);
    }),
  ),
);

groupsRouter.delete(
  "/:groupId",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const result = await groupService.deleteGroup(actor, ctx.params.groupId);
      return ok(result);
    }),
  ),
);

groupsRouter.post(
  "/:groupId/archive",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, archiveGroupSchema);
      const updated = await groupService.setGroupArchived(
        actor,
        ctx.params.groupId,
        body,
      );
      return ok(updated);
    }),
  ),
);

groupsRouter.post(
  "/:groupId/transfer-ownership",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, transferOwnershipSchema);
      const result = await groupService.transferOwnership(
        actor,
        ctx.params.groupId,
        body,
      );
      return ok(result);
    }),
  ),
);

groupsRouter.post(
  "/:groupId/leave",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const result = await groupService.leaveGroup(actor, ctx.params.groupId);
      return ok(result);
    }),
  ),
);

groupsRouter.get(
  "/:groupId/members",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const members = await groupService.listMembers(actor, ctx.params.groupId);
      return ok(members);
    }),
  ),
);

groupsRouter.post(
  "/:groupId/members",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, addGroupMemberSchema);
      const created = await groupService.addMember(actor, ctx.params.groupId, body);
      return ok(created, {}, 201);
    }),
  ),
);

groupsRouter.patch(
  "/:groupId/members/:memberId",
  adaptRoute<{ groupId: string; memberId: string }>(
    withApi<{ groupId: string; memberId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, changeMemberRoleSchema);
      const updated = await groupService.changeMemberRole(
        actor,
        ctx.params.groupId,
        ctx.params.memberId,
        body,
      );
      return ok(updated);
    }),
  ),
);

groupsRouter.delete(
  "/:groupId/members/:memberId",
  adaptRoute<{ groupId: string; memberId: string }>(
    withApi<{ groupId: string; memberId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const result = await groupService.removeMember(
        actor,
        ctx.params.groupId,
        ctx.params.memberId,
      );
      return ok(result);
    }),
  ),
);

groupsRouter.put(
  "/:groupId/members/:memberId/contact-name",
  adaptRoute<{ groupId: string; memberId: string }>(
    withApi<{ groupId: string; memberId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, updateMemberContactNameSchema);
      const updated = await groupService.updateMemberContactName(
        actor,
        ctx.params.groupId,
        ctx.params.memberId,
        body,
      );
      return ok(updated);
    }),
  ),
);

groupsRouter.get(
  "/:groupId/balances",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const balances = await settlementService.getGroupBalances(
        actor,
        ctx.params.groupId,
      );
      return ok(balances);
    }),
  ),
);

groupsRouter.get(
  "/:groupId/activity",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const query = parseSearchParams(req, listGroupActivityQuerySchema);
      const { page, nextCursor } = await notificationService.listGroupActivities(
        actor,
        ctx.params.groupId,
        query,
      );
      return ok(page, { nextCursor });
    }),
  ),
);

groupsRouter.get(
  "/:groupId/expenses",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const query = parseSearchParams(req, listGroupExpensesQuerySchema);
      const { page, nextCursor } = await expenseService.listExpenses(
        actor,
        ctx.params.groupId,
        query,
      );
      return ok(page, { nextCursor });
    }),
  ),
);

groupsRouter.post(
  "/:groupId/expenses",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const idempotencyKey = requireIdempotencyKey(req);
      const body = await parseJsonBody(req, createGroupExpenseSchema);
      const { expense, replayed } = await expenseService.createExpense(
        actor,
        ctx.params.groupId,
        body,
        idempotencyKey,
      );
      return ok(expense, {}, replayed ? 200 : 201);
    }),
  ),
);

groupsRouter.get(
  "/:groupId/expenses/:expenseId",
  adaptRoute<{ groupId: string; expenseId: string }>(
    withApi<{ groupId: string; expenseId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const expense = await expenseService.getExpenseDetail(
        actor,
        ctx.params.groupId,
        ctx.params.expenseId,
      );
      return ok(expense);
    }),
  ),
);

groupsRouter.patch(
  "/:groupId/expenses/:expenseId",
  adaptRoute<{ groupId: string; expenseId: string }>(
    withApi<{ groupId: string; expenseId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, updateGroupExpenseSchema);
      const updated = await expenseService.updateExpense(
        actor,
        ctx.params.groupId,
        ctx.params.expenseId,
        body,
      );
      return ok(updated);
    }),
  ),
);

groupsRouter.delete(
  "/:groupId/expenses/:expenseId",
  adaptRoute<{ groupId: string; expenseId: string }>(
    withApi<{ groupId: string; expenseId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const result = await expenseService.deleteExpense(
        actor,
        ctx.params.groupId,
        ctx.params.expenseId,
      );
      return ok(result);
    }),
  ),
);

groupsRouter.post(
  "/:groupId/expenses/:expenseId/restore",
  adaptRoute<{ groupId: string; expenseId: string }>(
    withApi<{ groupId: string; expenseId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const restored = await expenseService.restoreExpense(
        actor,
        ctx.params.groupId,
        ctx.params.expenseId,
      );
      return ok(restored);
    }),
  ),
);

groupsRouter.get(
  "/:groupId/settlements",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const query = parseSearchParams(req, listSettlementsQuerySchema);
      const { page, nextCursor } = await settlementService.listSettlements(
        actor,
        ctx.params.groupId,
        query,
      );
      return ok(page, { nextCursor });
    }),
  ),
);

groupsRouter.post(
  "/:groupId/settlements",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const idempotencyKey = requireIdempotencyKey(req);
      const body = await parseJsonBody(req, createSettlementSchema);
      const { settlement, replayed } = await settlementService.recordSettlement(
        actor,
        ctx.params.groupId,
        body,
        idempotencyKey,
      );
      return ok(settlement, {}, replayed ? 200 : 201);
    }),
  ),
);

groupsRouter.post(
  "/:groupId/settlements/:settlementId/confirm",
  adaptRoute<{ groupId: string; settlementId: string }>(
    withApi<{ groupId: string; settlementId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const confirmed = await settlementService.confirmSettlement(
        actor,
        ctx.params.groupId,
        ctx.params.settlementId,
      );
      return ok(confirmed);
    }),
  ),
);

groupsRouter.post(
  "/:groupId/settlements/:settlementId/reject",
  adaptRoute<{ groupId: string; settlementId: string }>(
    withApi<{ groupId: string; settlementId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const body = await parseOptionalJsonBody(req, rejectSettlementSchema);
      const rejected = await settlementService.rejectSettlement(
        actor,
        ctx.params.groupId,
        ctx.params.settlementId,
        body.reason ?? body.note,
      );
      return ok(rejected);
    }),
  ),
);

groupsRouter.delete(
  "/:groupId/settlements/:settlementId",
  adaptRoute<{ groupId: string; settlementId: string }>(
    withApi<{ groupId: string; settlementId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const result = await settlementService.deleteSettlement(
        actor,
        ctx.params.groupId,
        ctx.params.settlementId,
      );
      return ok(result);
    }),
  ),
);

groupsRouter.get(
  "/:groupId/invites",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const url = new URL(req.url);
      const includeInactive = url.searchParams.get("includeInactive") === "true";
      const invites = await inviteService.listGroupInvites(
        actor,
        ctx.params.groupId,
        { activeOnly: !includeInactive },
      );
      return ok(invites);
    }),
  ),
);

groupsRouter.post(
  "/:groupId/invites",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      enforceRateLimit(
        `invite_create:${actor.userId.toHexString()}`,
        30,
        60_000,
      );
      const body = await parseJsonBody(req, createInviteSchema);
      const created = await inviteService.createInvite(
        actor,
        ctx.params.groupId,
        body,
      );
      return ok(created, {}, 201);
    }),
  ),
);

groupsRouter.delete(
  "/:groupId/invites/:inviteId",
  adaptRoute<{ groupId: string; inviteId: string }>(
    withApi<{ groupId: string; inviteId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const result = await inviteService.revokeInvite(
        actor,
        ctx.params.groupId,
        ctx.params.inviteId,
      );
      return ok(result);
    }),
  ),
);

groupsRouter.post(
  "/:groupId/reminders",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, sendPaymentReminderSchema);
      const result = await notificationService.sendPaymentReminder(
        actor,
        ctx.params.groupId,
        body,
      );
      return ok(result, {}, 201);
    }),
  ),
);
