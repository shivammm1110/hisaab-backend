import { Router } from "express";
import { getDb } from "@/server/db/client";
import { adaptRoute } from "@/server/api/express-adapter";
import { ok, withApi } from "@/server/api/response";

export const healthRouter = Router();

healthRouter.get(
  "/",
  adaptRoute(
    withApi(async () => {
      const db = await getDb();
      await db.command({ ping: 1 });
      return ok({ status: "ok", database: db.databaseName });
    }),
  ),
);
