import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { migrate as migratePg } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import * as schema from "./schema.js";

export type Schema = typeof schema;
/** Driver-agnostic database handle (node-postgres in production, PGlite for dev/tests). */
export type Db = PgDatabase<PgQueryResultHKT, Schema>;

export interface Database {
  db: Db;
  migrate(): Promise<void>;
  close(): Promise<void>;
  driver: "postgres" | "pglite";
}

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(here, "../../drizzle");

export function createDatabase(url: string): Database {
  if (url.startsWith("pglite://")) {
    const location = url.slice("pglite://".length);
    const options = { extensions: { btree_gist } };
    let client: PGlite;
    if (location === "memory" || location === "") {
      client = new PGlite(options);
    } else {
      mkdirSync(location, { recursive: true });
      client = new PGlite(location, options);
    }
    const db = drizzlePglite(client, { schema }) as unknown as Db;
    return { db, driver: "pglite", migrate: () => migratePglite(db as never, { migrationsFolder }), close: () => client.close() };
  }
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const db = drizzlePg(pool, { schema }) as unknown as Db;
  return { db, driver: "postgres", migrate: () => migratePg(db as never, { migrationsFolder }), close: () => pool.end() };
}

/** True when a write was rejected by the no-overlap exclusion constraint. */
export function isOverlapViolation(err: unknown): boolean {
  let e: unknown = err;
  for (let i = 0; i < 4 && e; i++) {
    const code = (e as { code?: string }).code;
    if (code === "23P01") return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}
