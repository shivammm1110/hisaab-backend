import { Router } from "express";
import { adaptRoute } from "@/server/api/express-adapter";
import { enforceRateLimit, getClientIp } from "@/server/api/rate-limit";
import { ok, parseOptionalJsonBody, withApi } from "@/server/api/response";
import { optionalUser, requireUser } from "@/server/auth/require-user";
import { inviteService } from "@/server/services/invite.service";
import { acceptInviteSchema, inviteTokenSchema } from "@/validation/invite";

export const invitesRouter = Router();

invitesRouter.get(
  "/:token",
  adaptRoute<{ token: string }>(
    withApi<{ token: string }>(async (req, ctx) => {
      enforceRateLimit(`invite_preview:${getClientIp(req)}`, 60, 60_000);
      const token = inviteTokenSchema.parse(ctx.params.token);
      const actor = await optionalUser(req);
      const preview = await inviteService.previewInvite(token, actor);
      return ok(preview);
    }),
  ),
);

invitesRouter.post(
  "/:token/accept",
  adaptRoute<{ token: string }>(
    withApi<{ token: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      enforceRateLimit(
        `invite_accept:${actor.userId.toHexString()}`,
        20,
        60_000,
      );
      const token = inviteTokenSchema.parse(ctx.params.token);
      const body = await parseOptionalJsonBody(req, acceptInviteSchema);
      const accepted = await inviteService.acceptInvite(actor, token, body);
      return ok(accepted);
    }),
  ),
);
