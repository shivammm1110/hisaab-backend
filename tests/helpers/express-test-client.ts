import http from "node:http";
import type { AddressInfo } from "node:net";
import { createApp } from "@/app";

export interface TestRequestOptions {
  body?: unknown;
  rawBody?: string;
  cookie?: string;
  headers?: Record<string, string>;
}

export interface ExpressTestServer {
  server: http.Server;
  port: number;
  baseUrl: string;
  request: (
    path: string,
    method: string,
    options?: TestRequestOptions,
  ) => Promise<Response>;
  close: () => Promise<void>;
}

export async function startExpressTestServer(): Promise<ExpressTestServer> {
  const app = createApp();
  const server = http.createServer(app);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function request(
    path: string,
    method: string,
    options: TestRequestOptions = {},
  ): Promise<Response> {
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    const hasRawBody = options.rawBody !== undefined;
    const hasJsonBody = !hasRawBody && options.body !== undefined;
    const payload = hasRawBody
      ? options.rawBody
      : hasJsonBody
        ? JSON.stringify(options.body)
        : undefined;

    const headers: Record<string, string> = {
      origin: "http://localhost:3000",
      ...(hasJsonBody ? { "content-type": "application/json" } : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(payload !== undefined
        ? { "content-length": String(Buffer.byteLength(payload, "utf8")) }
        : {}),
      ...(options.headers ?? {}),
    };

    return await new Promise<Response>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: normalizedPath,
          method: method.toUpperCase(),
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const webHeaders = new Headers();
            for (const [key, value] of Object.entries(res.headers)) {
              if (value === undefined) continue;
              if (Array.isArray(value)) {
                for (const item of value) {
                  webHeaders.append(key, item);
                }
              } else {
                webHeaders.set(key, value);
              }
            }

            const status = res.statusCode ?? 500;
            const buf = Buffer.concat(chunks);
            const body =
              buf.length > 0 && status !== 204 && status !== 304 ? buf : null;

            resolve(new Response(body, { status, headers: webHeaders }));
          });
        },
      );

      req.on("error", reject);
      if (payload !== undefined) {
        req.write(payload);
      }
      req.end();
    });
  }

  async function close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  return { server, port, baseUrl, request, close };
}
