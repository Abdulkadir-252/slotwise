import { writeFileSync } from "node:fs";
import { buildApp } from "../src/app.js";
import { testConfig } from "../src/config.js";

// Writes docs/openapi.json from the live route schemas (run in CI to keep it fresh).
const app = await buildApp(testConfig());
await app.ready();
writeFileSync("docs/openapi.json", JSON.stringify(app.swagger(), null, 2) + "\n");
await app.close();
console.log("wrote docs/openapi.json");
