import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { buildCorsHeaders, isAllowedOrigin } from "@/lib/cors";
import { authExpressHandler } from "@/routes/auth.routes";
import { v1Router } from "@/routes/v1";
import { AppError } from "@/server/api/errors";

/**
 * Builds the Express application with security headers, CORS policy, Better Auth,
 * and versioned `/api/v1` REST routers.
 */
export function createApp(): Express {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=()",
    );
    next();
  });

  app.use("/api", (req: Request, res: Response, next: NextFunction) => {
    const host = req.get("host") || "localhost:3000";
    const reqUrl = `${req.protocol}://${host}${req.originalUrl}`;
    const origin = req.headers.origin;
    const corsHeaders = buildCorsHeaders(origin, reqUrl);

    for (const [key, value] of Object.entries(corsHeaders)) {
      res.setHeader(key, value);
    }

    if (req.method === "OPTIONS") {
      if (origin && !isAllowedOrigin(origin, reqUrl)) {
        res.status(403).end();
        return;
      }
      res.status(204).end();
      return;
    }

    next();
  });

  // Mounted before body-reading middleware so Better Auth's Node handler consumes the raw stream.
  app.all("/api/auth/*splat", authExpressHandler);

  app.use(
    "/api/v1",
    express.raw({ type: "*/*", limit: "2mb" }),
    v1Router,
  );

  app.use((_req: Request, res: Response) => {
    res.status(404).json({
      error: {
        code: "NOT_FOUND",
        message: "Route not found.",
      },
    });
  });

  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof AppError) {
      res.status(err.status).json({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        },
      });
      return;
    }
    const status =
      typeof (err as { status?: unknown })?.status === "number"
        ? ((err as { status: number }).status)
        : 500;
    const message =
      status >= 500
        ? "An unexpected error occurred."
        : ((err as { message?: string })?.message ?? "Request failed.");
    res.status(status).json({
      error: {
        code: status === 413 ? "BAD_REQUEST" : status >= 500 ? "INTERNAL" : "BAD_REQUEST",
        message,
      },
    });
  });

  return app;
}
