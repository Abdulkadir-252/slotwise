import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { organizations, users } from "../../src/db/schema.js";
import { DEMO_LOGIN } from "../../src/lib/demo.js";
import { PASSWORD, auth, makeApp, signup, type TestCtx } from "../helpers.js";

let ctx: TestCtx;
afterEach(async () => {
  await ctx.app.close();
});

describe("shared demo account", () => {
  it("is offered only when the server is set up as a demo", async () => {
    ctx = await makeApp();
    expect((await ctx.app.inject({ method: "GET", url: "/demo-account" })).json()).toEqual({ demo: null });
    await ctx.app.close();
    ctx = await makeApp({ env: { DEMO_ACCOUNT: "true" } });
    expect((await ctx.app.inject({ method: "GET", url: "/demo-account" })).json()).toEqual({ demo: DEMO_LOGIN });
  });

  it("cannot be deleted by a visitor, while other owners still can delete their own", async () => {
    ctx = await makeApp({ env: { DEMO_ACCOUNT: "true" } });
    const remove = (o: { accessToken: string; slug: string }) => ctx.app.inject({ method: "DELETE", url: "/api/v1/org", headers: auth(o.accessToken), payload: { password: PASSWORD, confirmSlug: o.slug } });
    const demo = await signup(ctx.app, { email: DEMO_LOGIN.email });
    const own = await signup(ctx.app);
    expect((await remove(demo)).statusCode).toBe(403);
    expect((await remove(own)).statusCode).toBe(204);
    expect(await ctx.app.deps.db.select().from(users).where(eq(users.email, DEMO_LOGIN.email))).toHaveLength(1);
    expect(await ctx.app.deps.db.select().from(organizations)).toHaveLength(1);
  });
});
