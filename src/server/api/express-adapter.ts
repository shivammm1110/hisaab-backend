import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { fromNodeHeaders } from "better-auth/node";
import type {
  NextFunction,
  Request as ExpressRequest,
  RequestHandler,
  Response as ExpressResponse,
} from "express";
import type { ApiContext } from "@/server/api/response";

const gzipAsync = promisify(gzip);

export type WebRouteHandler<
  TParams extends Record<string, string> = Record<string, string>,
> = (
  req: Request,
  routeContext: { params: Promise<TParams> },
) => Promise<Response>;

/**
 * Builds a standard Fetch Request from an incoming Express request.
 */
export function toWebRequest(
  req: ExpressRequest,
  options: { includeBody?: boolean } = {},
): Request {
  const host = req.get("host") || "localhost:3000";
  const fullUrl = `${req.protocol}://${host}${req.originalUrl}`;
  const headers = fromNodeHeaders(req.headers);

  if (!headers.has("x-forwarded-for") && req.ip) {
    headers.set("x-forwarded-for", req.ip);
  }

  const method = req.method.toUpperCase();
  const hasBody =
    options.includeBody !== false &&
    method !== "GET" &&
    method !== "HEAD" &&
    Buffer.isBuffer(req.body) &&
    req.body.length > 0;

  return new Request(fullUrl, {
    method,
    headers,
    ...(hasBody ? { body: new Uint8Array(req.body as Buffer) } : {}),
  });
}

/**
 * Pipes a standard Fetch Response (including multi-value Set-Cookie headers) back via Express.
 */
export async function sendWebResponse(
  res: ExpressResponse,
  webRes: Response,
): Promise<void> {
  res.status(webRes.status);

  const setCookies =
    typeof webRes.headers.getSetCookie === "function"
      ? webRes.headers.getSetCookie()
      : [];

  webRes.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") return;
    res.setHeader(key, value);
  });

  for (const cookie of setCookies) {
    res.append("Set-Cookie", cookie);
  }

  const bodyBytes = Buffer.from(await webRes.arrayBuffer());
  if (bodyBytes.length === 0) {
    res.end();
    return;
  }

  const rawAcceptEncoding = res.req?.headers?.["accept-encoding"];
  const acceptEncoding = Array.isArray(rawAcceptEncoding)
    ? rawAcceptEncoding.join(",")
    : (rawAcceptEncoding ?? "");
  const contentType = (webRes.headers.get("content-type") ?? "").toLowerCase();
  const canCompress =
    bodyBytes.length >= 1024 &&
    !webRes.headers.has("content-encoding") &&
    acceptEncoding.toLowerCase().includes("gzip") &&
    (contentType.includes("application/json") || contentType.startsWith("text/"));

  if (canCompress) {
    const compressed = await gzipAsync(bodyBytes);
    res.setHeader("Content-Encoding", "gzip");
    res.append("Vary", "Accept-Encoding");
    res.removeHeader("Content-Length");
    res.send(compressed);
    return;
  }

  res.send(bodyBytes);
}

function normalizeExpressParams<TParams extends Record<string, string>>(
  rawParams: ExpressRequest["params"],
): TParams {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawParams)) {
    normalized[key] = Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
  }
  return normalized as TParams;
}

/**
 * Adapts a framework-agnostic `withApi` handler to an Express RequestHandler.
 */
export function adaptRoute<
  TParams extends Record<string, string> = Record<string, string>,
>(
  handler: (
    req: Request,
    routeContext: { params: Promise<TParams> },
  ) => Promise<Response>,
): RequestHandler {
  return async (
    req: ExpressRequest,
    res: ExpressResponse,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const webReq = toWebRequest(req);
      const params = normalizeExpressParams<TParams>(req.params);
      const webRes = await handler(webReq, { params: Promise.resolve(params) });
      await sendWebResponse(res, webRes);
    } catch (err) {
      next(err);
    }
  };
}

export type { ApiContext };
