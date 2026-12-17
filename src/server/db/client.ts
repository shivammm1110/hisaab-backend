import {
  ClientSession,
  Db,
  MongoClient,
  ReadPreference,
  TransactionOptions,
} from "mongodb";
import { getEnv } from "@/lib/env";

const globalForMongo = globalThis as unknown as {
  __hisaabMongoClient?: MongoClient;
  __hisaabMongoDb?: Db;
  __hisaabConnectPromise?: Promise<MongoClient>;
};

const sessionAfterCommitCallbacks = new WeakMap<ClientSession, Array<() => void>>();

/**
 * Registers a side-effect (such as SSE real-time push) to run ONLY after the
 * surrounding MongoDB transaction commits, or immediately if no session is active.
 */
export function runAfterSessionCommit(
  session: ClientSession | undefined,
  callback: () => void,
): void {
  if (!session) {
    try {
      callback();
    } catch {
      // Best-effort post-commit hook.
    }
    return;
  }
  const existing = sessionAfterCommitCallbacks.get(session);
  if (existing) {
    existing.push(callback);
  } else {
    sessionAfterCommitCallbacks.set(session, [callback]);
  }
}

export const FINANCIAL_TXN_OPTIONS: TransactionOptions = {
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
  readPreference: ReadPreference.primary,
};

export async function getMongoClient(): Promise<MongoClient> {
  if (globalForMongo.__hisaabMongoClient) {
    return globalForMongo.__hisaabMongoClient;
  }
  if (!globalForMongo.__hisaabConnectPromise) {
    const env = getEnv();
    const client = new MongoClient(env.mongodbUri, {
      maxPoolSize: 20,
      minPoolSize: 1,
      connectTimeoutMS: 10000,
      maxIdleTimeMS: 60000,
      serverSelectionTimeoutMS: 10000,
    });
    globalForMongo.__hisaabConnectPromise = client
      .connect()
      .then((connected) => {
        globalForMongo.__hisaabMongoClient = connected;
        return connected;
      })
      .catch(async (err: unknown) => {
        globalForMongo.__hisaabConnectPromise = undefined;
        globalForMongo.__hisaabMongoClient = undefined;
        globalForMongo.__hisaabMongoDb = undefined;
        await client.close().catch(() => undefined);
        throw err;
      });
  }
  return globalForMongo.__hisaabConnectPromise;
}

export async function getDb(): Promise<Db> {
  if (globalForMongo.__hisaabMongoDb) {
    return globalForMongo.__hisaabMongoDb;
  }
  const client = await getMongoClient();
  const env = getEnv();
  const db = client.db(env.mongodbDbName);
  globalForMongo.__hisaabMongoDb = db;
  return db;
}

/**
 * Allows integration tests to inject a MongoMemoryReplSet client/db cleanly.
 */
export function setMongoForTests(client: MongoClient | null, db: Db | null): void {
  globalForMongo.__hisaabMongoClient = client ?? undefined;
  globalForMongo.__hisaabMongoDb = db ?? undefined;
  globalForMongo.__hisaabConnectPromise = client
    ? Promise.resolve(client)
    : undefined;
}

export async function closeMongoClient(): Promise<void> {
  const client = globalForMongo.__hisaabMongoClient;
  globalForMongo.__hisaabMongoClient = undefined;
  globalForMongo.__hisaabMongoDb = undefined;
  globalForMongo.__hisaabConnectPromise = undefined;
  if (client) {
    await client.close();
  }
}

/**
 * Runs a financial write inside a MongoDB replica-set transaction.
 * Callbacks must be retry-safe (no external emails/notifications inside).
 */
export async function withFinancialTransaction<T>(
  fn: (session: ClientSession) => Promise<T>,
  options: TransactionOptions = FINANCIAL_TXN_OPTIONS,
): Promise<T> {
  const client = await getMongoClient();
  const session = client.startSession();
  try {
    let result!: T;
    await session.withTransaction(async () => {
      sessionAfterCommitCallbacks.set(session, []);
      result = await fn(session);
    }, options);

    const callbacks = sessionAfterCommitCallbacks.get(session) ?? [];
    for (const cb of callbacks) {
      try {
        cb();
      } catch {
        // Post-commit hooks must never break committed writes.
      }
    }
    return result;
  } finally {
    sessionAfterCommitCallbacks.delete(session);
    await session.endSession();
  }
}
