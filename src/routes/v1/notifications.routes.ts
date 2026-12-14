import { Router } from "express";
import { adaptRoute } from "@/server/api/express-adapter";
import {
  ok,
  parseOptionalJsonBody,
  parseSearchParams,
  withApi,
} from "@/server/api/response";
import { requireUser } from "@/server/auth/require-user";
import { notificationService } from "@/server/services/notification.service";
import {
  listNotificationsQuerySchema,
  markAllReadBodySchema,
} from "@/validation/notification";

export const notificationsRouter = Router();

notificationsRouter.get(
  "/",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const query = parseSearchParams(req, listNotificationsQuerySchema);
      const { page, nextCursor } =
        await notificationService.listUserNotifications(actor, query);
      return ok(page, { nextCursor });
    }),
  ),
);

notificationsRouter.post(
  "/read-all",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const body = await parseOptionalJsonBody(req, markAllReadBodySchema);
      const result = await notificationService.markAllNotificationsRead(
        actor,
        body,
      );
      return ok(result);
    }),
  ),
);

notificationsRouter.post(
  "/:notificationId/read",
  adaptRoute<{ notificationId: string }>(
    withApi<{ notificationId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const result = await notificationService.markNotificationRead(
        actor,
        ctx.params.notificationId,
      );
      return ok(result);
    }),
  ),
);
