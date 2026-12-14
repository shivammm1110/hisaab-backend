import { Router } from "express";
import { categoriesRouter } from "./categories.routes";
import { exportsRouter } from "./exports.routes";
import { groupsRouter } from "./groups.routes";
import { healthRouter } from "./health.routes";
import { invitesRouter } from "./invites.routes";
import { meRouter } from "./me.routes";
import { notificationsRouter } from "./notifications.routes";
import { personalTransactionsRouter } from "./personal.routes";
import { reportsRouter } from "./reports.routes";
import { usersRouter } from "./users.routes";

export const v1Router = Router();

v1Router.use("/health", healthRouter);
v1Router.use("/me", meRouter);
v1Router.use("/users", usersRouter);
v1Router.use("/categories", categoriesRouter);
v1Router.use("/personal/transactions", personalTransactionsRouter);
v1Router.use("/groups", groupsRouter);
v1Router.use("/invites", invitesRouter);
v1Router.use("/notifications", notificationsRouter);
v1Router.use("/reports", reportsRouter);
v1Router.use("/exports", exportsRouter);
