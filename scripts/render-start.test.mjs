import assert from "node:assert/strict";
import { test } from "node:test";
import { directUrl, withDatabase } from "./render-start.mjs";

test("Neon's pooled link becomes a direct link to this app's own database", () => {
  const base = directUrl("postgresql://u:p@ep-x-1-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require");
  assert.equal(base.hostname, "ep-x-1.eu-central-1.aws.neon.tech");
  assert.equal(base.searchParams.get("channel_binding"), null);
  const own = new URL(withDatabase(base, "myapp"));
  assert.equal(own.pathname, "/myapp");
  assert.equal(own.searchParams.get("sslmode"), "require");
  assert.equal(own.username, "u");
});

test("a link pasted with a psql prefix or quotes still works; anything else is refused", () => {
  assert.equal(directUrl(`psql 'postgresql://u:p@db.example.com/x'`).hostname, "db.example.com");
  assert.throws(() => directUrl("not-a-link"), /postgresql:\/\//);
});
