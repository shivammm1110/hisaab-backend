import crypto from "node:crypto";
import { ClientSession, ObjectId } from "mongodb";
import { getEnv } from "@/lib/env";
import {
  getCollections,
  RefreshTokenDoc,
  UserDoc,
} from "@/server/db/collections";
import { userRepository } from "@/server/repositories/user.repository";

export const REFRESH_COOKIE_BASE_NAME = "hisaab.refresh_token";
export const SECURE_REFRESH_COOKIE_NAME = `__Secure-${REFRESH_COOKIE_BASE_NAME}`;

export function getRefreshCookieName(isProd: boolean): string {
  return isProd ? SECURE_REFRESH_COOKIE_NAME : REFRESH_COOKIE_BASE_NAME;
}

export function getRefreshCookieAttributes(
  isProd: boolean,
  maxAgeSeconds: number,
): {
  httpOnly: true;
  sameSite: "lax";
  secure: boolean;
  path: string;
  maxAge: number;
} {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: isProd,
    path: "/",
    maxAge: maxAgeSeconds,
  };
}

export function extractRefreshTokenFromHeaders(
  headers?: Headers | null,
  bodyToken?: string | null,
): string | null {
  const explicit = bodyToken?.trim();
  if (explicit) return explicit;
  if (!headers) return null;

  const cookieHeader = headers.get("cookie");
  if (!cookieHeader) return null;

  const candidates = new Map<string, string>();
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = decodeURIComponent(trimmed.slice(eq + 1).trim());
    if (value) candidates.set(name, value);
  }

  return (
    candidates.get(SECURE_REFRESH_COOKIE_NAME) ??
    candidates.get(REFRESH_COOKIE_BASE_NAME) ??
    null
  );
}

function hashRefreshToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

function generateRawRefreshToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

async function revokeFamilyAndSessions(familyId: ObjectId): Promise<void> {
  const { refreshTokens, sessions } = await getCollections();
  const now = new Date();
  const familyDocs = await refreshTokens
    .find({ familyId }, { projection: { sessionId: 1 } })
    .toArray();
  const sessionIds = familyDocs.map((d) => d.sessionId);

  await Promise.all([
    refreshTokens.updateMany(
      { familyId, revokedAt: null },
      { $set: { revokedAt: now, updatedAt: now } },
    ),
    ...(sessionIds.length > 0
      ? [
          sessions.deleteMany({
            _id: { $in: sessionIds },
          }),
        ]
      : []),
  ]);
}

export type ConsumeRefreshResult =
  | { status: "ok"; doc: RefreshTokenDoc; user: UserDoc }
  | { status: "invalid" | "expired" | "reused" };

export const refreshTokenService = {
  async issueForSession(params: {
    userId: ObjectId;
    sessionId: ObjectId;
    familyId?: ObjectId;
    ipAddress?: string | null;
    userAgent?: string | null;
    session?: ClientSession;
  }): Promise<{ rawToken: string; doc: RefreshTokenDoc }> {
    const { refreshTokens } = await getCollections();
    const env = getEnv();
    const now = new Date();
    const rawToken = generateRawRefreshToken();
    const doc: RefreshTokenDoc = {
      _id: new ObjectId(),
      userId: params.userId,
      sessionId: params.sessionId,
      familyId: params.familyId ?? new ObjectId(),
      tokenHash: hashRefreshToken(rawToken),
      expiresAt: new Date(now.getTime() + env.refreshTokenTtlSeconds * 1000),
      rotatedAt: null,
      revokedAt: null,
      replacedById: null,
      lastUsedAt: null,
      ipAddress: params.ipAddress ?? null,
      userAgent: params.userAgent ?? null,
      createdAt: now,
      updatedAt: now,
    };

    await refreshTokens.insertOne(doc, { session: params.session });
    return { rawToken, doc };
  },

  async consumeForRotation(rawToken: string): Promise<ConsumeRefreshResult> {
    const { refreshTokens } = await getCollections();
    const tokenHash = hashRefreshToken(rawToken);
    const now = new Date();

    const existing = await refreshTokens.findOne({ tokenHash });
    if (!existing) {
      return { status: "invalid" };
    }

    if (existing.revokedAt != null || existing.rotatedAt != null) {
      await revokeFamilyAndSessions(existing.familyId);
      return { status: "reused" };
    }

    if (existing.expiresAt <= now) {
      await refreshTokens.updateOne(
        { _id: existing._id, revokedAt: null },
        { $set: { revokedAt: now, updatedAt: now } },
      );
      return { status: "expired" };
    }

    const user = await userRepository.findActiveById(existing.userId);
    if (!user || (!getEnv().devSkipEmailVerification && !user.emailVerified)) {
      await revokeFamilyAndSessions(existing.familyId);
      return { status: "invalid" };
    }

    const claimed = await refreshTokens.findOneAndUpdate(
      { _id: existing._id, rotatedAt: null, revokedAt: null },
      { $set: { rotatedAt: now, lastUsedAt: now, updatedAt: now } },
      { returnDocument: "after" },
    );

    if (!claimed) {
      await revokeFamilyAndSessions(existing.familyId);
      return { status: "reused" };
    }

    return { status: "ok", doc: claimed, user };
  },

  async finalizeRotation(params: {
    oldTokenDoc: RefreshTokenDoc;
    newSessionId: ObjectId;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{ rawToken: string; doc: RefreshTokenDoc }> {
    const { refreshTokens, sessions } = await getCollections();
    const issued = await this.issueForSession({
      userId: params.oldTokenDoc.userId,
      sessionId: params.newSessionId,
      familyId: params.oldTokenDoc.familyId,
      ipAddress: params.ipAddress ?? params.oldTokenDoc.ipAddress,
      userAgent: params.userAgent ?? params.oldTokenDoc.userAgent,
    });

    await Promise.all([
      refreshTokens.updateOne(
        { _id: params.oldTokenDoc._id },
        { $set: { replacedById: issued.doc._id, updatedAt: new Date() } },
      ),
      sessions.deleteOne({ _id: params.oldTokenDoc.sessionId }),
    ]);

    return issued;
  },

  async revokeByRawToken(rawToken: string): Promise<void> {
    const { refreshTokens } = await getCollections();
    const existing = await refreshTokens.findOne(
      { tokenHash: hashRefreshToken(rawToken) },
      { projection: { familyId: 1 } },
    );
    if (existing) {
      await revokeFamilyAndSessions(existing.familyId);
    }
  },

  async revokeAllForUser(
    userId: ObjectId,
    options: { clearSessions?: boolean; session?: ClientSession } = {},
  ): Promise<void> {
    const { refreshTokens, sessions } = await getCollections();
    const now = new Date();
    await Promise.all([
      refreshTokens.updateMany(
        { userId, revokedAt: null },
        { $set: { revokedAt: now, updatedAt: now } },
        { session: options.session },
      ),
      ...(options.clearSessions
        ? [
            sessions.deleteMany(
              { userId: { $in: [userId, userId.toHexString()] } as never },
              { session: options.session },
            ),
          ]
        : []),
    ]);
  },
};
