import { ObjectId } from "mongodb";
import { isValidCalendarDate } from "@/lib/dates";
import { AppError } from "@/server/api/errors";

export interface DateIdCursor {
  date: string;
  id: ObjectId;
}

export function encodeDateIdCursor(date: string, id: ObjectId): string {
  return Buffer.from(
    JSON.stringify({ d: date, id: id.toHexString() }),
    "utf8",
  ).toString("base64url");
}

export function decodeDateIdCursor(cursor: string): DateIdCursor {
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(json) as { d?: unknown; id?: unknown };
    if (
      typeof parsed?.d !== "string" ||
      !isValidCalendarDate(parsed.d) ||
      typeof parsed?.id !== "string" ||
      !/^[0-9a-fA-F]{24}$/.test(parsed.id)
    ) {
      throw new Error("Invalid cursor payload");
    }
    return {
      date: parsed.d,
      id: new ObjectId(parsed.id),
    };
  } catch {
    throw AppError.badRequest("Invalid pagination cursor.", { param: "cursor" });
  }
}

export function buildDateCursorOrFilter(
  dateField: string,
  cursor: DateIdCursor,
) {
  return {
    $or: [
      { [dateField]: { $lt: cursor.date } },
      { [dateField]: cursor.date, _id: { $lt: cursor.id } },
    ],
  };
}
