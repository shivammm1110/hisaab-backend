export type ErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "VERSION_CONFLICT"
  | "MEMBER_HAS_BALANCE"
  | "GROUP_ARCHIVED"
  | "GROUP_DELETED"
  | "INVITE_UNUSABLE"
  | "VALIDATION_FAILED"
  | "SPLIT_MISMATCH"
  | "OVERPAYMENT"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "INTERNAL";

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
  }

  static badRequest(message: string, details?: Record<string, unknown>): AppError {
    return new AppError(400, "BAD_REQUEST", message, details);
  }

  static unauthenticated(message = "Authentication required."): AppError {
    return new AppError(401, "UNAUTHENTICATED", message);
  }

  static forbidden(message = "You do not have permission for this action."): AppError {
    return new AppError(403, "FORBIDDEN", message);
  }

  static notFound(message = "Resource not found."): AppError {
    return new AppError(404, "NOT_FOUND", message);
  }

  static versionConflict(
    message = "Expense was updated by someone else. Reload the latest version.",
  ): AppError {
    return new AppError(409, "VERSION_CONFLICT", message);
  }

  static memberHasBalance(message: string): AppError {
    return new AppError(409, "MEMBER_HAS_BALANCE", message);
  }

  static groupArchived(
    message = "This group is archived and read-only.",
  ): AppError {
    return new AppError(409, "GROUP_ARCHIVED", message);
  }

  static groupDeleted(
    message = "This group has been deleted by its owner and is permanently read-only.",
  ): AppError {
    return new AppError(410, "GROUP_DELETED", message);
  }

  static inviteUnusable(message: string): AppError {
    return new AppError(409, "INVITE_UNUSABLE", message);
  }

  static validation(
    message: string,
    details?: Record<string, unknown>,
  ): AppError {
    return new AppError(422, "VALIDATION_FAILED", message, details);
  }

  static splitMismatch(message: string): AppError {
    return new AppError(422, "SPLIT_MISMATCH", message);
  }

  static overpayment(message: string): AppError {
    return new AppError(422, "OVERPAYMENT", message);
  }

  static conflict(
    message: string,
    details?: Record<string, unknown>,
  ): AppError {
    return new AppError(409, "CONFLICT", message, details);
  }

  static rateLimited(message = "Too many requests. Please wait a moment."): AppError {
    return new AppError(429, "RATE_LIMITED", message);
  }
}

export function isMongoDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === 11000
  );
}
