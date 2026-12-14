import fs from "node:fs";
import path from "node:path";
import { Db, MongoClient } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { resetEnvCache } from "@/lib/env";
import { clearRateLimits } from "@/server/api/rate-limit";
import { resetAuthForTests } from "@/server/auth/auth";
import { setMongoForTests } from "@/server/db/client";
import { ensureIndexes } from "@/server/db/indexes";
import { ensureSystemCategories } from "@/server/db/seed-categories";
import { ensureValidators } from "@/server/db/validators";
import { clearOutboxEmails } from "@/server/email/mailer";
import {
  ExpressTestServer,
  startExpressTestServer,
} from "./express-test-client";

let activeTestServer: ExpressTestServer | null = null;

export function getTestServer(): ExpressTestServer {
  if (!activeTestServer) {
    throw new Error("Test Express server is not running. Call startTestMongoHarness() first.");
  }
  return activeTestServer;
}

function findSystemMongodBinary(): string | undefined {
  if (process.env.MONGOMS_SYSTEM_BINARY) {
    return process.env.MONGOMS_SYSTEM_BINARY;
  }
  if (process.platform === "win32") {
    const base = "C:\\Program Files\\MongoDB\\Server";
    if (fs.existsSync(base)) {
      const versions = fs.readdirSync(base).sort().reverse();
      for (const ver of versions) {
        const candidate = path.join(base, ver, "bin", "mongod.exe");
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }
  return undefined;
}

export interface TestMongoHarness {
  replSet: MongoMemoryReplSet;
  client: MongoClient;
  db: Db;
  server: ExpressTestServer;
  request: ExpressTestServer["request"];
  cleanup: () => Promise<void>;
  resetCollections: () => Promise<void>;
}

export async function startTestMongoHarness(): Promise<TestMongoHarness> {
  process.env.BETTER_AUTH_SECRET =
    "test-hisaab-secret-key-at-least-32-chars-long";
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.APP_ORIGIN = "http://localhost:3000";
  process.env.MONGODB_DB_NAME = "hisaab_test";
  resetEnvCache();

  const systemBinary = findSystemMongodBinary();
  const replSet = await MongoMemoryReplSet.create({
    ...(systemBinary ? { binary: { systemBinary } } : {}),
    replSet: {
      count: 1,
      storageEngine: "wiredTiger",
    },
  });

  const uri = replSet.getUri("hisaab_test");
  process.env.MONGODB_URI = uri;

  const client = await MongoClient.connect(uri);
  const db = client.db("hisaab_test");

  await ensureIndexes(db);
  await ensureValidators(db);
  await ensureSystemCategories(db);

  setMongoForTests(client, db);
  resetAuthForTests();

  const server = await startExpressTestServer();
  activeTestServer = server;

  return {
    replSet,
    client,
    db,
    server,
    request: server.request,
    async resetCollections() {
      const collections = await db.listCollections().toArray();
      for (const col of collections) {
        if (!col.name.startsWith("system.")) {
          await db.collection(col.name).deleteMany({});
        }
      }
      await ensureSystemCategories(db);
      clearOutboxEmails();
      clearRateLimits();
    },
    async cleanup() {
      activeTestServer = null;
      await server.close();
      setMongoForTests(null, null);
      resetAuthForTests();
      clearOutboxEmails();
      clearRateLimits();
      await client.close();
      await replSet.stop();
    },
  };
}

/**
 * Extracts Set-Cookie name=value pairs into a single Cookie header string.
 */
export function extractCookieHeader(
  res: Response,
  existingCookie = "",
): string {
  const cookieMap = new Map<string, string>();
  if (existingCookie) {
    for (const part of existingCookie.split(";")) {
      const trimmed = part.trim();
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx > 0) {
        cookieMap.set(trimmed.slice(0, eqIdx), trimmed.slice(eqIdx + 1));
      }
    }
  }

  const getSetCookie = (
    res.headers as unknown as { getSetCookie?: () => string[] }
  ).getSetCookie;
  const setCookies =
    typeof getSetCookie === "function"
      ? getSetCookie.call(res.headers)
      : res.headers.get("set-cookie")
        ? [res.headers.get("set-cookie")!]
        : [];

  for (const raw of setCookies) {
    const firstPart = raw.split(";")[0]?.trim() ?? "";
    const eqIdx = firstPart.indexOf("=");
    if (eqIdx > 0) {
      const name = firstPart.slice(0, eqIdx);
      const val = firstPart.slice(eqIdx + 1);
      if (val === "") {
        cookieMap.delete(name);
      } else {
        cookieMap.set(name, val);
      }
    }
  }

  return Array.from(cookieMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}
