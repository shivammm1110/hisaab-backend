import { afterEach, describe, expect, it, vi } from "vitest";
import { MongoClient } from "mongodb";
import {
  closeMongoClient,
  getMongoClient,
  setMongoForTests,
} from "@/server/db/client";

describe("Mongo client connection retry recovery", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeMongoClient();
    setMongoForTests(null, null);
  });

  it("clears cached connect promise when initial connection fails so subsequent calls retry", async () => {
    const closeSpy = vi
      .spyOn(MongoClient.prototype, "close")
      .mockResolvedValue(undefined);
    const connectSpy = vi
      .spyOn(MongoClient.prototype, "connect")
      .mockRejectedValueOnce(new Error("Transient server selection failure"))
      .mockImplementationOnce(async function mockSuccess(this: MongoClient) {
        return this;
      });

    await expect(getMongoClient()).rejects.toThrow(
      "Transient server selection failure",
    );
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const recoveredClient = await getMongoClient();
    expect(recoveredClient).toBeInstanceOf(MongoClient);
    expect(connectSpy).toHaveBeenCalledTimes(2);
  });
});
