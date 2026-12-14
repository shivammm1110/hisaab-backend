import { Router } from "express";
import { adaptRoute } from "@/server/api/express-adapter";
import { ok, parseJsonBody, withApi } from "@/server/api/response";
import { requireUser } from "@/server/auth/require-user";
import { userService } from "@/server/services/user.service";
import { deleteAccountSchema, updateProfileSchema } from "@/validation/auth";

export const meRouter = Router();

meRouter.get(
  "/",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const me = await userService.getMe(actor);
      return ok(me);
    }),
  ),
);

meRouter.patch(
  "/",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, updateProfileSchema);
      const updated = await userService.updateMe(actor, body);
      return ok(updated);
    }),
  ),
);

meRouter.post(
  "/delete",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, deleteAccountSchema);
      const res = await userService.deleteMyAccount(actor, body);
      return ok(res);
    }),
  ),
);

meRouter.get(
  "/sessions",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const sessions = await userService.listMySessions(actor);
      return ok(sessions);
    }),
  ),
);

meRouter.delete(
  "/sessions",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const res = await userService.revokeOtherMySessions(actor);
      return ok(res);
    }),
  ),
);
