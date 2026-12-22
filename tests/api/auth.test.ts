import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PASSWORD, auth, makeApp, signup, tokenFromEmail, type TestCtx } from "../helpers.js";

let ctx: TestCtx;
beforeAll(async () => {
  ctx = await makeApp();
});
afterAll(async () => {
  await ctx.app.close();
});

describe("signup & login", () => {
  it("creates an organisation, owner and sends a verification email via the outbox", async () => {
    const s = await signup(ctx.app, { orgName: "Bosphorus Barbers" });
    expect(s.slug).toBe("bosphorus-barbers");
    // Email is queued, not sent inline.
    expect(ctx.email.last(s.email)).toBeUndefined();
    const res = await ctx.app.deps.flushOutbox();
    expect(res.sent).toBeGreaterThan(0);
    const mail = ctx.email.last(s.email)!;
    expect(mail.subject).toBe("Confirm your email address");

    const verify = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/verify-email", payload: { token: tokenFromEmail(mail.text) } });
    expect(verify.statusCode).toBe(204);
    const me = await ctx.app.inject({ method: "GET", url: "/api/v1/me", headers: auth(s.accessToken) });
    expect(me.json()).toMatchObject({ email: s.email, role: "owner", emailVerified: true });
    // A verification token works only once.
    const again = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/verify-email", payload: { token: tokenFromEmail(mail.text) } });
    expect(again.statusCode).toBe(400);
  });

  it("rejects weak passwords and duplicate emails", async () => {
    const weak = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/signup", payload: { orgName: "X Co", name: "X", email: "x@x.test", password: "short" } });
    expect(weak.statusCode).toBe(400);
    expect(weak.json().error.code).toBe("validation_error");

    const s = await signup(ctx.app);
    const dup = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/signup", payload: { orgName: "Other", name: "Y", email: s.email.toUpperCase(), password: PASSWORD } });
    expect(dup.statusCode).toBe(409);
  });

  it("logs in with a generic error for wrong password or unknown user", async () => {
    const s = await signup(ctx.app);
    const ok = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: s.email, password: PASSWORD } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["set-cookie"]).toMatch(/sw_refresh=.*HttpOnly.*SameSite=Strict/i);

    const wrong = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: s.email, password: "nope-nope-nope-1" } });
    const unknown = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "ghost@nowhere.test", password: "nope-nope-nope-1" } });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json().error.message).toBe(unknown.json().error.message);
  });

  it("rate-limits repeated login attempts for the same account", async () => {
    const email = `brute-${Date.now()}@studio.test`;
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) {
      const r = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email, password: "guess-guess-guess-1" } });
      codes.push(r.statusCode);
    }
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });

  it("requires a valid token for protected routes", async () => {
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/me", headers: auth("garbage") })).statusCode).toBe(401);
  });
});

describe("refresh token rotation", () => {
  it("rotates tokens and revokes the whole family when an old token is replayed", async () => {
    const s = await signup(ctx.app);
    const r1 = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/refresh", payload: { refreshToken: s.refreshToken } });
    expect(r1.statusCode).toBe(200);
    const t2 = r1.json().refreshToken as string;
    expect(t2).not.toBe(s.refreshToken);

    // Replaying the first (already rotated) token = theft signal.
    const replay = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/refresh", payload: { refreshToken: s.refreshToken } });
    expect(replay.statusCode).toBe(401);
    // ...so the legitimate newest token is revoked too.
    const after = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/refresh", payload: { refreshToken: t2 } });
    expect(after.statusCode).toBe(401);

    const log = await ctx.app.inject({ method: "GET", url: "/api/v1/audit?action=auth.refresh_token_reuse_detected", headers: auth(s.accessToken) });
    expect(log.json().meta.total).toBeGreaterThanOrEqual(1);
  });

  it("accepts the refresh token from the httpOnly cookie", async () => {
    const s = await signup(ctx.app);
    const r = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/refresh", cookies: { sw_refresh: s.refreshToken } });
    expect(r.statusCode).toBe(200);
  });
});

describe("password reset", () => {
  it("always answers 202, emails a single-use link and signs out every session", async () => {
    const s = await signup(ctx.app);
    const unknown = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/forgot-password", payload: { email: "nobody@studio.test" } });
    expect(unknown.statusCode).toBe(202);

    const res = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/forgot-password", payload: { email: s.email } });
    expect(res.statusCode).toBe(202);
    await ctx.app.deps.flushOutbox();
    const mail = ctx.email.last(s.email)!;
    expect(mail.subject).toMatch(/Reset your Slotwise password/);
    const token = tokenFromEmail(mail.text);

    const newPassword = "brand-new-password-42";
    const reset = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/reset-password", payload: { token, password: newPassword } });
    expect(reset.statusCode).toBe(204);
    const reuse = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/reset-password", payload: { token, password: newPassword } });
    expect(reuse.statusCode).toBe(400);

    const oldRefresh = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/refresh", payload: { refreshToken: s.refreshToken } });
    expect(oldRefresh.statusCode).toBe(401);
    const oldLogin = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: s.email, password: PASSWORD } });
    expect(oldLogin.statusCode).toBe(401);
    const newLogin = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: s.email, password: newPassword } });
    expect(newLogin.statusCode).toBe(200);
  });
});
