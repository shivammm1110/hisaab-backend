import "./_env";
import { closeMongoClient, getDb } from "@/server/db/client";
import { ensureIndexes } from "@/server/db/indexes";

async function main() {
  const db = await getDb();
  await ensureIndexes(db);
  console.info("MongoDB indexes created/verified successfully.");
}

main()
  .catch((err) => {
    console.error("Failed to create indexes:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeMongoClient();
  });
