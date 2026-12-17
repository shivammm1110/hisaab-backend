import { Router, type Request as ExpressRequest, type Response as ExpressResponse } from "express";
import { adaptRoute, toWebRequest } from "@/server/api/express-adapter";
import { AppError } from "@/server/api/errors";
import {
  ok,
  parseOptionalJsonBody,
  parseSearchParams,
  withApi,
} from "@/server/api/response";
import { requireUser } from "@/server/auth/require-user";
import { notificationHub } from "@/server/realtime/notification-hub";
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

notificationsRouter.get(
  "/unread-count",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const status = await notificationService.getUnreadStatus(actor);
      return ok(status);
    }),
  ),
);

notificationsRouter.get(
  "/stream",
  async (req: ExpressRequest, res: ExpressResponse) => {
    let actor;
    try {
      actor = await requireUser(toWebRequest(req, { includeBody: false }));
    } catch (err) {
      if (err instanceof AppError) {
        res.status(err.status).json({
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        });
        return;
      }
      res.status(401).json({
        error: { code: "UNAUTHENTICATED", message: "Authentication required." },
      });
      return;
    }

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    let closed = false;
    let pushing = false;
    let pendingReason: string | null = null;

    const pushStatus = async (reason: string) => {
      if (closed) return;
      if (pushing) {
        pendingReason = reason;
        return;
      }
      pushing = true;
      try {
        const status = await notificationService.getUnreadStatus(actor);
        if (closed) return;
        res.write(
          `event: notifications\ndata: ${JSON.stringify({ ...status, reason })}\n\n`,
        );
      } catch {
        // Ignore transient read errors; periodic polling/heartbeat continues.
      } finally {
        pushing = false;
        if (!closed && pendingReason !== null) {
          const next = pendingReason;
          pendingReason = null;
          void pushStatus(next);
        }
      }
    };

    const unsubscribe = notificationHub.subscribe(
      actor.userId.toHexString(),
      (reason) => {
        void pushStatus(reason);
      },
    );

    const heartbeat = setInterval(() => {
      if (closed) return;
      res.write(": keep-alive\n\n");
    }, 25_000);
    heartbeat.unref?.();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.on("close", cleanup);
    res.on("close", cleanup);

    void pushStatus("connected");
  },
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

notificationsRouter.delete(
  "/:notificationId",
  adaptRoute<{ notificationId: string }>(
    withApi<{ notificationId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const result = await notificationService.deleteNotification(
        actor,
        ctx.params.notificationId,
      );
      return ok(result);
    }),
  ),
);
