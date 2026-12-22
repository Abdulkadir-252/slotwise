import { loadConfig } from "../config.js";
import { createDatabase } from "../db/client.js";
import { runScheduledJobs } from "./scheduler.js";

// The server also runs these on an interval; this CLI is for cron-only deployments.
const cfg = loadConfig();
const database = createDatabase(cfg.DATABASE_URL);
await database.migrate();
console.log(await runScheduledJobs(database.db, cfg));
await database.close();
