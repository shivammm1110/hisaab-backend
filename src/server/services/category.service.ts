import { AppError } from "@/server/api/errors";
import { AuthenticatedActor } from "@/server/auth/require-user";
import { parseObjectId } from "@/server/db/collections";
import { categoryRepository } from "@/server/repositories/category.repository";
import {
  ArchiveCategoryInput,
  CategoryDto,
  CreateCategoryInput,
  ListCategoriesQuery,
  toCategoryDto,
  UpdateCategoryInput,
} from "@/validation/personal";

export const categoryService = {
  async listCategories(
    actor: AuthenticatedActor,
    query: ListCategoriesQuery,
  ): Promise<CategoryDto[]> {
    const docs = await categoryRepository.listVisibleForUser(actor.userId, {
      kind: query.kind,
      includeArchived: query.includeArchived,
    });
    return docs.map(toCategoryDto);
  },

  async createCustomCategory(
    actor: AuthenticatedActor,
    input: CreateCategoryInput,
  ): Promise<CategoryDto> {
    const existing = await categoryRepository.findDuplicateNameVisible({
      userId: actor.userId,
      kind: input.kind,
      name: input.name,
    });

    if (existing) {
      if (existing.archivedAt) {
        throw new AppError(
          409,
          "BAD_REQUEST",
          "An archived category with this name already exists. Unarchive it instead.",
          { field: "name", existingCategoryId: existing._id.toHexString() },
        );
      }
      throw new AppError(
        409,
        "BAD_REQUEST",
        "A category with this name already exists.",
        { field: "name" },
      );
    }

    const created = await categoryRepository.createCustom({
      userId: actor.userId,
      kind: input.kind,
      name: input.name,
      icon: input.icon,
      color: input.color,
      sortOrder: input.sortOrder ?? 1000,
      archivedAt: null,
      createdAt: new Date(),
    });

    return toCategoryDto(created);
  },

  async updateCustomCategory(
    actor: AuthenticatedActor,
    rawCategoryId: string,
    input: UpdateCategoryInput,
  ): Promise<CategoryDto> {
    const categoryId = parseObjectId(rawCategoryId, "categoryId");
    const existing = await categoryRepository.findVisibleById(
      categoryId,
      actor.userId,
    );

    if (!existing) {
      throw AppError.notFound("Category not found.");
    }
    if (existing.userId === null) {
      throw AppError.forbidden("System categories cannot be modified.");
    }

    if (input.name !== undefined) {
      const duplicate = await categoryRepository.findDuplicateNameVisible({
        userId: actor.userId,
        kind: existing.kind,
        name: input.name,
        excludeCategoryId: existing._id,
      });
      if (duplicate) {
        throw new AppError(
          409,
          "BAD_REQUEST",
          "A category with this name already exists.",
          { field: "name" },
        );
      }
    }

    const updated = await categoryRepository.updateCustom(
      existing._id,
      actor.userId,
      {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.icon !== undefined ? { icon: input.icon } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
        ...(input.sortOrder !== undefined
          ? { sortOrder: input.sortOrder }
          : {}),
      },
    );

    if (!updated) {
      throw AppError.notFound("Category not found.");
    }

    return toCategoryDto(updated);
  },

  async setCategoryArchived(
    actor: AuthenticatedActor,
    rawCategoryId: string,
    input: ArchiveCategoryInput,
  ): Promise<CategoryDto> {
    const categoryId = parseObjectId(rawCategoryId, "categoryId");
    const existing = await categoryRepository.findVisibleById(
      categoryId,
      actor.userId,
    );

    if (!existing) {
      throw AppError.notFound("Category not found.");
    }
    if (existing.userId === null) {
      throw AppError.forbidden(
        "System categories cannot be archived or deleted.",
      );
    }

    const updated = await categoryRepository.setArchivedCustom(
      existing._id,
      actor.userId,
      input.archived,
    );

    if (!updated) {
      throw AppError.notFound("Category not found.");
    }

    return toCategoryDto(updated);
  },
};
