import { createApp } from "./app";
import { loadConfig } from "./config";
import { createLogger } from "./logger";
import { createRedis, createShareRepository } from "./repository";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL);
  const redis = createRedis(config);
  const repository = createShareRepository(redis, config, logger);
  try {
    await redis.connect();
  } catch (error) {
    logger.log("error", "startup_failed", { reason: error instanceof Error ? error.message : "Redis connection failed" });
    await repository.close();
    process.exitCode = 1;
    return;
  }

  const app = createApp(repository, config, logger);
  const server = Bun.serve({ hostname: config.HOST, port: config.PORT, fetch: app.handler });
  logger.log("info", "server_started", { host: config.HOST, port: server.port });

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.log("info", "shutdown_started", { signal });
    app.beginShutdown();
    await server.stop(false);
    await repository.close();
    logger.log("info", "shutdown_complete");
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

await main();
