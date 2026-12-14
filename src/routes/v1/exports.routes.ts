import { Router } from "express";
import { adaptRoute } from "@/server/api/express-adapter";
import { parseSearchParams, withApi } from "@/server/api/response";
import { requireUser } from "@/server/auth/require-user";
import { reportService } from "@/server/services/report.service";
import { reportPeriodQuerySchema } from "@/validation/report";

export const exportsRouter = Router();

exportsRouter.get(
  "/personal.csv",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const query = parseSearchParams(req, reportPeriodQuerySchema);
      const { filename, csv } = await reportService.exportPersonalCsv(
        actor,
        query,
      );
      return new Response(csv, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Cache-Control": "no-store",
        },
      });
    }),
  ),
);

exportsRouter.get(
  "/groups/:groupId/csv",
  adaptRoute<{ groupId: string }>(
    withApi<{ groupId: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const { filename, csv } = await reportService.exportGroupCsv(
        actor,
        ctx.params.groupId,
      );
      return new Response(csv, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Cache-Control": "no-store",
        },
      });
    }),
  ),
);

exportsRouter.get(
  "/account.json",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const { filename, payload } = await reportService.exportAccountJson(actor);
      return new Response(JSON.stringify(payload, null, 2), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Cache-Control": "no-store",
        },
      });
    }),
  ),
);
