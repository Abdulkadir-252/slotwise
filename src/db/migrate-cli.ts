import { loadConfig } from "../config.js";
import { createDatabase } from "./client.js";

const cfg = loadConfig();
const database = createDatabase(cfg.DATABASE_URL);
await database.migrate();
await database.close();
console.log("migrations applied");
