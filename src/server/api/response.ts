import crypto from "node:crypto";
import { ZodError, ZodType, ZodTypeDef } from "zod";
import { isAllowedOrigin } from "@/lib/cors";
import { getEnv } from "@/lib/env";
import { AppError, isMongoDuplicateKeyError } from "./errors";

export interface ResponseMeta {
  nextCursor?: string | null;
  requestId?: string;
}

export function ok<T>(
  data: T,
  meta: ResponseMeta = {},
  status = 200,
): Response {
  return Response.json({ data, meta }, { status });
}

export function fail(err: AppError, requestId?: string): Response {
  return Response.json(
    {
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
        ...(requestId ? { requestId } : {}),
      },
    },
    { status: err.status },
  );
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function assertCsrfOrigin(req: Request): void {
  if (!MUTATING_METHODS.has(req.method.toUpperCase())) return;
  const origin = req.headers.get("origin");
  // Non-browser API clients (or same-origin requests without Origin header) are allowed
  // only when Origin is absent; when Origin is sent by a browser, it must match allowed origins.
  if (!origin) return;

  const { allowedOrigins, betterAuthUrl } = getEnv();
  if (!isAllowedOrigin(origin, req.url, [...allowedOrigins, betterAuthUrl])) {
    throw AppError.forbidden("Cross-origin request rejected.");
  }
}

export async function parseJsonBody<T>(
  req: Request,
  schema: ZodType<T, ZodTypeDef, unknown>,
): Promise<T> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw AppError.badRequest("Request body must be valid JSON.");
  }
  return schema.parse(raw);
}

export async function parseOptionalJsonBody<T>(
  req: Request,
  schema: ZodType<T, ZodTypeDef, unknown>,
): Promise<T> {
  const rawText = await req.text();
  if (rawText.trim().length === 0) {
    return schema.parse({});
  }
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    throw AppError.badRequest("Request body must be valid JSON.");
  }
  return schema.parse(raw);
}

export function parseSearchParams<T>(
  req: Request,
  schema: ZodType<T, ZodTypeDef, unknown>,
): T {
  const url = new URL(req.url);
  const raw: Record<string, string> = {};
  for (const [key, value] of url.searchParams.entries()) {
    raw[key] = value;
  }
  return schema.parse(raw);
}

const IDEMPOTENCY_KEY_REGEX = /^[\x21-\x7E]{1,128}$/;

export function requireIdempotencyKey(req: Request): string {
  const raw = req.headers.get("idempotency-key")?.trim() ?? "";
  if (!IDEMPOTENCY_KEY_REGEX.test(raw)) {
    throw AppError.badRequest(
      "Idempotency-Key header is required (1-128 printable non-whitespace ASCII characters).",
      { header: "Idempotency-Key" },
    );
  }
  return raw;
}

export type ApiContext<TParams = Record<string, string>> = {
  requestId: string;
  params: TParams;
};

export function withApi<TParams extends Record<string, string> = Record<string, string>>(
  handler: (req: Request, ctx: ApiContext<TParams>) => Promise<Response>,
  options: { checkOrigin?: boolean } = {},
) {
  return async (
    req: Request,
    routeContext: { params: Promise<TParams> } = { params: Promise.resolve({} as TParams) },
  ): Promise<Response> => {
    const requestId = crypto.randomUUID();
    const start = Date.now();
    const urlPath = new URL(req.url).pathname;

    try {
      if (options.checkOrigin !== false) {
        assertCsrfOrigin(req);
      }

      const resolvedParams = await routeContext.params;

      const response = await handler(req, {
        requestId,
        params: resolvedParams,
      });

      response.headers.set("X-Request-Id", requestId);
      logStructured(requestId, req.method, urlPath, response.status, start);
      return response;
    } catch (err) {
      let appErr: AppError;
      if (err instanceof AppError) {
        appErr = err;
      } else if (err instanceof ZodError) {
        const firstIssue = err.issues[0];
        appErr = AppError.validation(
          firstIssue?.message ?? "Validation failed.",
          {
            issues: err.issues.map((i) => ({
              path: i.path.join("."),
              message: i.message,
            })),
          },
        );
      } else if (isMongoDuplicateKeyError(err)) {
        appErr = new AppError(
          409,
          "BAD_REQUEST",
          "A record with these unique fields already exists.",
        );
      } else {
        appErr = new AppError(500, "INTERNAL", "An unexpected error occurred.");
        if (process.env.NODE_ENV !== "test") {
          const rawMessage = err instanceof Error ? err.message : undefined;
          const safeMessage = rawMessage?.replace(
            /(mongodb(?:\+srv)?:\/\/)([^@\s/]+)@/gi,
            "$1***@",
          );
          console.error(
            JSON.stringify({
              level: "error",
              requestId,
              method: req.method,
              path: urlPath,
              errorName: err instanceof Error ? err.name : "UnknownError",
              ...(safeMessage ? { errorMessage: safeMessage } : {}),
            }),
          );
        }
      }

      const res = fail(appErr, requestId);
      res.headers.set("X-Request-Id", requestId);
      logStructured(requestId, req.method, urlPath, appErr.status, start);
      return res;
    }
  };
}

function logStructured(
  requestId: string,
  method: string,
  path: string,
  status: number,
  startMs: number,
): void {
  if (process.env.NODE_ENV === "test") return;
  console.info(
    JSON.stringify({
      level: "info",
      requestId,
      method,
      path,
      status,
      durationMs: Date.now() - startMs,
    }),
  );
}
