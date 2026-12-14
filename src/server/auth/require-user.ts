import { ObjectId } from "mongodb";
import { getEnv } from "@/lib/env";
import { AppError } from "@/server/api/errors";
import { getAuth } from "@/server/auth/auth";
import { parseObjectId, UserDoc } from "@/server/db/collections";
import { userRepository } from "@/server/repositories/user.repository";

export interface AuthenticatedActor {
  userId: ObjectId;
  sessionId: ObjectId;
  sessionToken: string;
  user: UserDoc;
}

/**
 * Resolves and verifies the active database-backed Better Auth session
 * if present and valid; returns null for anonymous/unverified callers.
 */
export async function optionalUser(
  req: Request,
): Promise<AuthenticatedActor | null> {
  const auth = await getAuth();
  const result = await auth.api.getSession({ headers: req.headers });

  if (!result?.session || !result?.user) {
    return null;
  }

  const userId = parseObjectId(result.user.id, "userId");
  const sessionId = parseObjectId(result.session.id, "sessionId");

  const user = await userRepository.findActiveById(userId);
  if (!user || (!getEnv().devSkipEmailVerification && !user.emailVerified)) {
    return null;
  }

  return {
    userId,
    sessionId,
    sessionToken: result.session.token,
    user,
  };
}

/**
 * Resolves and verifies the active database-backed Better Auth session
 * and checks that the user exists, is verified, and has not been deleted.
 */
export async function requireUser(req: Request): Promise<AuthenticatedActor> {
  const actor = await optionalUser(req);
  if (!actor) {
    throw AppError.unauthenticated("Authentication required.");
  }
  return actor;
}
