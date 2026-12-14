import "./_env";
import { closeMongoClient, getDb } from "@/server/db/client";
import { ensureValidators } from "@/server/db/validators";

async function main() {
  const db = await getDb();
  await ensureValidators(db);
  console.info("MongoDB $jsonSchema validators applied successfully.");
}

main()
  .catch((err) => {
    console.error("Failed to apply validators:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeMongoClient();
  });
