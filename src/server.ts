import { createApp } from "@/app";
import { getEnv, loadEnvFiles } from "@/lib/env";
import { closeMongoClient } from "@/server/db/client";

loadEnvFiles();

const env = getEnv();
const app = createApp();

const server = app.listen(env.port, env.host, () => {
  console.info(
    JSON.stringify({
      level: "info",
      event: "server_started",
      host: env.host,
      port: env.port,
      nodeEnv: env.nodeEnv,
    }),
  );
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(JSON.stringify({ level: "info", event: "server_stopping", signal }));
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  await closeMongoClient();
  process.exit(0);
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
