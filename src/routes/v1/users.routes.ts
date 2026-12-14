import { Router } from "express";
import { adaptRoute } from "@/server/api/express-adapter";
import { enforceRateLimit } from "@/server/api/rate-limit";
import { ok, parseSearchParams, withApi } from "@/server/api/response";
import { requireUser } from "@/server/auth/require-user";
import { userService } from "@/server/services/user.service";
import { searchUserByPhoneQuerySchema } from "@/validation/auth";

export const usersRouter = Router();

usersRouter.get(
  "/search",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      enforceRateLimit(
        `user_phone_search:${actor.userId.toHexString()}`,
        30,
        60_000,
      );
      const query = parseSearchParams(req, searchUserByPhoneQuerySchema);
      const result = await userService.searchByPhone(actor, query.phone);
      return ok(result);
    }),
  ),
);
