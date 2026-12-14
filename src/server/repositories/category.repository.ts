import { ClientSession, Filter, ObjectId } from "mongodb";
import { AppError, isMongoDuplicateKeyError } from "@/server/api/errors";
import { CategoryDoc, getCollections, TransactionKind } from "@/server/db/collections";

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const categoryRepository = {
  async listVisibleForUser(
    userId: ObjectId,
    options: { kind?: TransactionKind; includeArchived?: boolean } = {},
  ): Promise<CategoryDoc[]> {
    const { categories } = await getCollections();
    const andConditions: Filter<CategoryDoc>[] = [
      { $or: [{ userId: null }, { userId }] },
    ];

    if (options.kind) {
      andConditions.push({ kind: options.kind });
    }
    if (!options.includeArchived) {
      andConditions.push({
        $or: [{ archivedAt: null }, { archivedAt: { $exists: false } }],
      });
    }

    return categories
      .find({ $and: andConditions })
      .sort({ sortOrder: 1, name: 1, _id: 1 })
      .toArray();
  },

  async findVisibleById(
    categoryId: ObjectId,
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<CategoryDoc | null> {
    const { categories } = await getCollections();
    return categories.findOne(
      {
        _id: categoryId,
        $or: [{ userId: null }, { userId }],
      },
      { session },
    );
  },

  async findManyVisibleByIds(
    categoryIds: ObjectId[],
    userId: ObjectId,
    session?: ClientSession,
  ): Promise<Map<string, CategoryDoc>> {
    const map = new Map<string, CategoryDoc>();
    if (categoryIds.length === 0) return map;

    const { categories } = await getCollections();
    const docs = await categories
      .find(
        {
          _id: { $in: categoryIds },
          $or: [{ userId: null }, { userId }],
        },
        { session },
      )
      .toArray();

    for (const doc of docs) {
      map.set(doc._id.toHexString(), doc);
    }
    return map;
  },

  async findByIds(
    categoryIds: ObjectId[],
    session?: ClientSession,
  ): Promise<Map<string, CategoryDoc>> {
    const map = new Map<string, CategoryDoc>();
    if (categoryIds.length === 0) return map;

    const { categories } = await getCollections();
    const docs = await categories
      .find({ _id: { $in: categoryIds } }, { session })
      .toArray();

    for (const doc of docs) {
      map.set(doc._id.toHexString(), doc);
    }
    return map;
  },

  async findDuplicateNameVisible(
    options: {
      userId: ObjectId;
      kind: TransactionKind;
      name: string;
      excludeCategoryId?: ObjectId;
    },
    session?: ClientSession,
  ): Promise<CategoryDoc | null> {
    const { categories } = await getCollections();
    return categories.findOne(
      {
        kind: options.kind,
        $or: [{ userId: null }, { userId: options.userId }],
        name: { $regex: `^${escapeRegex(options.name)}$`, $options: "i" },
        ...(options.excludeCategoryId
          ? { _id: { $ne: options.excludeCategoryId } }
          : {}),
      },
      { session },
    );
  },

  async findVisibleIdsMatchingName(
    userId: ObjectId,
    query: string,
  ): Promise<ObjectId[]> {
    const { categories } = await getCollections();
    const docs = await categories
      .find(
        {
          $or: [{ userId: null }, { userId }],
          name: { $regex: escapeRegex(query), $options: "i" },
        },
        { projection: { _id: 1 } },
      )
      .toArray();
    return docs.map((d) => d._id);
  },

  async createCustom(
    data: Omit<CategoryDoc, "_id">,
    session?: ClientSession,
  ): Promise<CategoryDoc> {
    const { categories } = await getCollections();
    const doc: CategoryDoc = {
      _id: new ObjectId(),
      ...data,
    };

    try {
      await categories.insertOne(doc, { session });
    } catch (err) {
      if (isMongoDuplicateKeyError(err)) {
        throw new AppError(409, "BAD_REQUEST", "A category with this name already exists.", {
          field: "name",
        });
      }
      throw err;
    }

    return doc;
  },

  async updateCustom(
    categoryId: ObjectId,
    userId: ObjectId,
    patch: Partial<Pick<CategoryDoc, "name" | "icon" | "color" | "sortOrder">>,
    session?: ClientSession,
  ): Promise<CategoryDoc | null> {
    const { categories } = await getCollections();
    try {
      return await categories.findOneAndUpdate(
        { _id: categoryId, userId },
        { $set: patch },
        { returnDocument: "after", session },
      );
    } catch (err) {
      if (isMongoDuplicateKeyError(err)) {
        throw new AppError(409, "BAD_REQUEST", "A category with this name already exists.", {
          field: "name",
        });
      }
      throw err;
    }
  },

  async setArchivedCustom(
    categoryId: ObjectId,
    userId: ObjectId,
    archived: boolean,
    session?: ClientSession,
  ): Promise<CategoryDoc | null> {
    const { categories } = await getCollections();
    return categories.findOneAndUpdate(
      { _id: categoryId, userId },
      { $set: { archivedAt: archived ? new Date() : null } },
      { returnDocument: "after", session },
    );
  },
};
