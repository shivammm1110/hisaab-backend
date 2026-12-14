import { Router } from "express";
import { adaptRoute } from "@/server/api/express-adapter";
import { ok, parseSearchParams, withApi } from "@/server/api/response";
import { requireUser } from "@/server/auth/require-user";
import { reportService } from "@/server/services/report.service";
import { dashboardQuerySchema, reportPeriodQuerySchema } from "@/validation/report";

export const reportsRouter = Router();

reportsRouter.get(
  "/dashboard",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const query = parseSearchParams(req, dashboardQuerySchema);
      const data = await reportService.getDashboard(actor, query);
      return ok(data);
    }),
  ),
);

reportsRouter.get(
  "/personal",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const query = parseSearchParams(req, reportPeriodQuerySchema);
      const data = await reportService.getPersonalReport(actor, query);
      return ok(data);
    }),
  ),
);

reportsRouter.get(
  "/groups/:groupId",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const query = parseSearchParams(req, reportPeriodQuerySchema);
      const data = await reportService.getGroupReport(
        actor,
        ctx.params.groupId,
        query,
      );
      return ok(data);
    }),
  ),
);
