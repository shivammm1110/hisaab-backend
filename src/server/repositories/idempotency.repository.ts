import crypto from "node:crypto";
import { ClientSession, ObjectId } from "mongodb";
import { AppError } from "@/server/api/errors";
import { getCollections } from "@/server/db/collections";

const DEFAULT_IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof ObjectId) {
    return value.toHexString();
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }

  const out: Record<string, unknown> = {};
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) {
      out[key] = canonicalize(record[key]);
    }
  }
  return out;
}

export function hashRequestPayload(payload: unknown): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(canonicalize(payload)))
    .digest("hex");
}

export const idempotencyRepository = {
  /**
   * Executes a financial write idempotently inside an active MongoDB transaction.
   * Rejects key reuse with mismatched request payload (400 BAD_REQUEST).
   */
  async executeOnce<TResponse>(options: {
    scope: string;
    key: string;
    requestPayload: unknown;
    session: ClientSession;
    ttlMs?: number;
    run: () => Promise<{ resourceId: ObjectId; response: TResponse }>;
  }): Promise<{ response: TResponse; replayed: boolean }> {
    const trimmedKey = options.key.trim();
    if (!trimmedKey || trimmedKey.length > 128) {
      throw AppError.badRequest(
        "Idempotency-Key must be between 1 and 128 characters.",
        { header: "Idempotency-Key" },
      );
    }

    const { idempotencyRecords } = await getCollections();
    const requestHash = hashRequestPayload(options.requestPayload);
    const now = new Date();

    const existing = await idempotencyRecords.findOne(
      { scope: options.scope, key: trimmedKey },
      { session: options.session },
    );

    if (existing) {
      if (existing.expiresAt.getTime() > now.getTime()) {
        if (existing.requestHash !== requestHash) {
          throw AppError.badRequest(
            "Idempotency-Key reused with a different request payload.",
            { header: "Idempotency-Key" },
          );
        }
        return {
          response: existing.responseSnapshot as TResponse,
          replayed: true,
        };
      }
      await idempotencyRecords.deleteOne(
        { _id: existing._id },
        { session: options.session },
      );
    }

    const { resourceId, response } = await options.run();
    const expiresAt = new Date(
      now.getTime() + (options.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS),
    );

    await idempotencyRecords.insertOne(
      {
        _id: new ObjectId(),
        scope: options.scope,
        key: trimmedKey,
        requestHash,
        responseSnapshot: response,
        resourceId,
        createdAt: now,
        expiresAt,
      },
      { session: options.session },
    );

    return { response, replayed: false };
  },
};
