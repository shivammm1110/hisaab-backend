import { ObjectId } from "mongodb";
import { AppError } from "@/server/api/errors";

export interface TimestampIdCursor {
  createdAt: Date;
  id: ObjectId;
}

export function encodeTimestampIdCursor(createdAt: Date, id: ObjectId): string {
  return Buffer.from(
    JSON.stringify({ t: createdAt.toISOString(), id: id.toHexString() }),
    "utf8",
  ).toString("base64url");
}

export function decodeTimestampIdCursor(cursor: string): TimestampIdCursor {
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(json) as { t?: unknown; id?: unknown };
    if (
      typeof parsed?.t !== "string" ||
      typeof parsed?.id !== "string" ||
      !/^[0-9a-fA-F]{24}$/.test(parsed.id)
    ) {
      throw new Error("Invalid cursor payload");
    }
    const createdAt = new Date(parsed.t);
    if (Number.isNaN(createdAt.getTime())) {
      throw new Error("Invalid cursor timestamp");
    }
    return {
      createdAt,
      id: new ObjectId(parsed.id),
    };
  } catch {
    throw AppError.badRequest("Invalid pagination cursor.", { param: "cursor" });
  }
}

export function buildTimestampCursorOrFilter(cursor: TimestampIdCursor) {
  return {
    $or: [
      { createdAt: { $lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, _id: { $lt: cursor.id } },
    ],
  };
}
