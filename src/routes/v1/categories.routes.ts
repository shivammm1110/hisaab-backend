import { Router } from "express";
import { adaptRoute } from "@/server/api/express-adapter";
import {
  ok,
  parseJsonBody,
  parseSearchParams,
  withApi,
} from "@/server/api/response";
import { requireUser } from "@/server/auth/require-user";
import { categoryService } from "@/server/services/category.service";
import {
  archiveCategorySchema,
  createCategorySchema,
  listCategoriesQuerySchema,
  updateCategorySchema,
} from "@/validation/personal";

export const categoriesRouter = Router();

categoriesRouter.get(
  "/",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const query = parseSearchParams(req, listCategoriesQuerySchema);
      const categories = await categoryService.listCategories(actor, query);
      return ok(categories);
    }),
  ),
);

categoriesRouter.post(
  "/",
  adaptRoute(
    withApi(async (req) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, createCategorySchema);
      const created = await categoryService.createCustomCategory(actor, body);
      return ok(created, {}, 201);
    }),
  ),
);

categoriesRouter.patch(
  "/:id",
  adaptRoute<{ id: string }>(
    withApi<{ id: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, updateCategorySchema);
      const updated = await categoryService.updateCustomCategory(
        actor,
        ctx.params.id,
        body,
      );
      return ok(updated);
    }),
  ),
);

categoriesRouter.post(
  "/:id/archive",
  adaptRoute<{ id: string }>(
    withApi<{ id: string }>(async (req, ctx) => {
      const actor = await requireUser(req);
      const body = await parseJsonBody(req, archiveCategorySchema);
      const updated = await categoryService.setCategoryArchived(
        actor,
        ctx.params.id,
        body,
      );
      return ok(updated);
    }),
  ),
);
