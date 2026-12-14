import "./_env";
import { closeMongoClient, getDb } from "@/server/db/client";
import { ensureIndexes } from "@/server/db/indexes";
import { ensureSystemCategories } from "@/server/db/seed-categories";
import { ensureValidators } from "@/server/db/validators";

async function main() {
  const db = await getDb();
  await ensureIndexes(db);
  await ensureValidators(db);
  const res = await ensureSystemCategories(db);
  console.info(
    `Database seeded successfully (inserted=${res.insertedCount}, existing=${res.matchedCount}).`,
  );
}

main()
  .catch((err) => {
    console.error("Failed to seed database:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeMongoClient();
  });
