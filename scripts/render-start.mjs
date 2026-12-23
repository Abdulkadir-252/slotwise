// Production start for Render (see render.yaml): own database, migrations, demo data, then the server.
//
// DATABASE_URL may be any PostgreSQL link to the account, including Neon's default (pooled) link that
// another app already uses. This script:
//   1. switches Neon's pooled "-pooler" host to the direct one and drops channel_binding;
//   2. creates this app's own database (named below) if it doesn't exist yet, so it never shares
//      tables with another app;
//   3. runs the migrations, loads the demo account (the seed skips it if it exists) and starts the server.
import { execFileSync, spawn } from "node:child_process";
import pg from "pg";

const APP_DATABASE = process.env.APP_DATABASE ?? "slotwise";

export function directUrl(raw) {
  const found = String(raw ?? "").match(/postgres(?:ql)?:\/\/[^\s'"`]+/)?.[0];
  if (!found) throw new Error("DATABASE_URL must contain a PostgreSQL link that starts with postgresql://");
  const url = new URL(found);
  if (url.hostname.includes("-pooler.")) url.hostname = url.hostname.replace("-pooler.", ".");
  url.searchParams.delete("channel_binding");
  return url;
}

export function withDatabase(url, name) {
  const copy = new URL(url);
  copy.pathname = `/${name}`;
  return copy.toString();
}

async function ensureDatabase(url, name) {
  if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) throw new Error(`bad database name: ${name}`);
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (!rowCount) {
      await client.query(`CREATE DATABASE "${name}"`);
      console.log(`created database ${name}`);
    }
  } finally {
    await client.end();
  }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/render-start.mjs")) {
  const base = directUrl(process.env.DATABASE_URL);
  await ensureDatabase(base, APP_DATABASE);
  const env = { DEMO_ACCOUNT: "true", ...process.env, DATABASE_URL: withDatabase(base, APP_DATABASE) };
  const run = (script) => execFileSync("npm", ["run", script], { stdio: "inherit", env, shell: process.platform === "win32" });
  run("migrate");
  run("seed");
  const server = spawn("node", ["dist/server.js"], { stdio: "inherit", env });
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.kill(sig));
  server.on("exit", (code) => process.exit(code ?? 0));
}
