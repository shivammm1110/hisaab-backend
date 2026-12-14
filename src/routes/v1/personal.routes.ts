import { Router } from "express";
import { adaptRoute } from "@/server/api/express-adapter";
import {
  ok,
  parseJsonBody,
  parseSearchParams,
  requireIdempotencyKey,
  withApi,
} from "@/server/api/response";
import { requireUser } from "@/server/auth/require-user";
import { personalTransactionService } from "@/server/services/personal-transaction.service";
import {
  createPersonalTransactionSchema,
  listPersonalTransactionsQuerySchema,
  personalSummaryQuerySchema,
  updatePersonalTransactionSchema,
} from "@/validation/personal";

export const personalTransactionsRouter = Router();

personalTransactionsRouter.get(
  "/",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const query = parseSearchParams(req, listPersonalTransactionsQuerySchema);
      const { page, nextCursor } =
        await personalTransactionService.listTransactions(actor, query);
      return ok(page, { nextCursor });
    }),
  ),
);

personalTransactionsRouter.post(
  "/",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const idempotencyKey = requireIdempotencyKey(req);
      const body = await parseJsonBody(req, createPersonalTransactionSchema);
      const { transaction, replayed } =
        await personalTransactionService.createTransaction(
          actor,
          body,
          idempotencyKey,
        );
      return ok(transaction, {}, replayed ? 200 : 201);
    }),
  ),
);

personalTransactionsRouter.get(
  "/summary",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const query = parseSearchParams(req, personalSummaryQuerySchema);
      const report = await personalTransactionService.getSummaryReport(
        actor,
        query,
      );
      return ok(report);
    }),
  ),
);

personalTransactionsRouter.get(
  "/:id",
  adaptRoute<{ id: string }>(
    withApi<{ id: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const tx = await personalTransactionService.getTransaction(
        actor,
        ctx.params.id,
      );
      return ok(tx);
    }),
  ),
);

personalTransactionsRouter.patch(
  "/:id",
  adaptRoute<{ id: string }>(
    withApi<{ id: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, updatePersonalTransactionSchema);
      const updated = await personalTransactionService.updateTransaction(
        actor,
        ctx.params.id,
        body,
      );
      return ok(updated);
    }),
  ),
);

personalTransactionsRouter.delete(
  "/:id",
  adaptRoute<{ id: string }>(
    withApi<{ id: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const result = await personalTransactionService.deleteTransaction(
        actor,
        ctx.params.id,
      );
      return ok(result);
    }),
  ),
);

personalTransactionsRouter.post(
  "/:id/restore",
  adaptRoute<{ id: string }>(
    withApi<{ id: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const restored = await personalTransactionService.restoreTransaction(
        actor,
        ctx.params.id,
      );
      return ok(restored);
    }),
  ),
);
