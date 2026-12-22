import { eq, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { organizations, users, type User } from "../../db/schema.js";
import { audit } from "../../lib/audit.js";
import { badRequest, conflict, unauthorized } from "../../lib/errors.js";
import { fakeVerify, hashPassword, passwordSchema, verifyPassword } from "../../lib/password.js";
import { normalizeEmail, slugify } from "../../lib/strings.js";
import { randomToken } from "../../lib/crypto.js";
import { enqueueEmail } from "../../email/outbox.js";
import { passwordResetTemplate, verifyEmailTemplate } from "../../email/templates.js";
import { consumeOneTimeToken, createOneTimeToken } from "./one-time-tokens.js";
import { issueSession, revokeAllSessions, rotateSession, type SessionTokens } from "./sessions.js";
import { ErrorResponse } from "../common.js";

export const REFRESH_COOKIE = "sw_refresh";
const MAX_FAILED_LOGINS = 10;
const LOCK_MINUTES = 15;

const SessionResponse = z.object({
  accessToken: z.string(),
  refreshToken: z.string().describe("Also set as an httpOnly cookie for browser clients."),
  expiresIn: z.number().describe("Access-token lifetime in seconds."),
  tokenType: z.literal("Bearer"),
});
const Email = z.email().max(254);

export async function authRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { db } = app.deps;
  const cfg = app.deps.config;

  const sendSession = (reply: FastifyReply, s: SessionTokens) => {
    reply.setCookie(REFRESH_COOKIE, s.refreshToken, {
      httpOnly: true,
      secure: cfg.NODE_ENV === "production",
      sameSite: "strict",
      path: "/api/v1/auth",
      maxAge: cfg.REFRESH_TOKEN_TTL_DAYS * 86_400,
    });
    return { ...s, tokenType: "Bearer" as const };
  };
  const ctx = (req: FastifyRequest) => ({ ip: req.ip, userAgent: req.headers["user-agent"] });

  r.post(
    "/signup",
    {
      config: { rateLimit: { max: 5, timeWindow: "1 hour" } },
      schema: {
        tags: ["auth"],
        summary: "Create an organisation and its owner account",
        body: z.object({
          orgName: z.string().trim().min(2).max(80),
          name: z.string().trim().min(1).max(80),
          email: Email,
          password: passwordSchema,
        }),
        response: { 201: SessionResponse, 409: ErrorResponse },
      },
    },
    async (req, reply) => {
      const email = normalizeEmail(req.body.email);
      const passwordHash = await hashPassword(req.body.password);
      const base = slugify(req.body.orgName) || "org";

      const user = await db.transaction(async (tx) => {
        const [taken] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email));
        if (taken) throw conflict("An account with this email already exists");
        const [{ n }] = (await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(organizations)
          .where(sql`${organizations.slug} = ${base} or ${organizations.slug} like ${base + "-%"}`)) as [{ n: number }];
        const slug = n === 0 ? base : `${base}-${randomToken(3).toLowerCase().replace(/[^a-z0-9]/g, "x")}`;
        const [org] = await tx.insert(organizations).values({ name: req.body.orgName, slug }).returning();
        const [u] = await tx
          .insert(users)
          .values({ orgId: org!.id, email, name: req.body.name, passwordHash, role: "owner" })
          .returning();
        const token = await createOneTimeToken(tx, u!.id, "email_verify");
        await enqueueEmail(tx, {
          orgId: org!.id,
          to: email,
          template: "verify_email",
          email: verifyEmailTemplate({ name: u!.name, link: `${cfg.APP_URL}/#/verify-email?token=${token}` }),
        });
        await audit(tx, { orgId: org!.id, actorUserId: u!.id, action: "org.created", targetType: "organization", targetId: org!.id, ip: req.ip });
        return u!;
      });

      reply.code(201);
      return sendSession(reply, await issueSession(app, db, user, ctx(req)));
    },
  );

  r.post(
    "/login",
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: "15 minutes",
          // Runs after body parsing so the key can include the target email.
          hook: "preHandler",
          keyGenerator: (req) => `${req.ip}:${normalizeEmail(String((req.body as { email?: unknown })?.email ?? ""))}`,
        },
      },
      schema: {
        tags: ["auth"],
        summary: "Exchange email and password for tokens",
        body: z.object({ email: Email, password: z.string().min(1).max(128) }),
        response: { 200: SessionResponse, 401: ErrorResponse },
      },
    },
    async (req, reply) => {
      const email = normalizeEmail(req.body.email);
      const [user] = await db.select().from(users).where(eq(users.email, email));
      const genericFailure = unauthorized("Invalid email or password");

      if (!user || !user.passwordHash) {
        await fakeVerify(req.body.password);
        throw genericFailure;
      }
      if (user.lockedUntil && user.lockedUntil > new Date()) {
        await fakeVerify(req.body.password);
        throw unauthorized("Too many failed attempts. Try again later or reset your password.");
      }
      const ok = await verifyPassword(user.passwordHash, req.body.password);
      if (!ok || !user.isActive) {
        const failed = user.failedLogins + 1;
        const lock = failed >= MAX_FAILED_LOGINS;
        await db
          .update(users)
          .set({ failedLogins: lock ? 0 : failed, lockedUntil: lock ? new Date(Date.now() + LOCK_MINUTES * 60_000) : user.lockedUntil })
          .where(eq(users.id, user.id));
        await audit(db, { orgId: user.orgId, actorUserId: user.id, action: lock ? "auth.account_locked" : "auth.login_failed", ip: req.ip });
        throw genericFailure;
      }
      await db.update(users).set({ failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() }).where(eq(users.id, user.id));
      await audit(db, { orgId: user.orgId, actorUserId: user.id, action: "auth.login", ip: req.ip });
      return sendSession(reply, await issueSession(app, db, user, ctx(req)));
    },
  );

  r.post(
    "/refresh",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Rotate a refresh token (cookie or body) for a new token pair",
        body: z.object({ refreshToken: z.string().min(10).max(200).optional() }).nullish(),
        response: { 200: SessionResponse, 401: ErrorResponse },
      },
    },
    async (req, reply) => {
      const presented = req.body?.refreshToken ?? req.cookies[REFRESH_COOKIE];
      if (!presented) throw unauthorized("Missing refresh token");
      return sendSession(reply, await rotateSession(app, db, presented, ctx(req)));
    },
  );

  r.post(
    "/logout",
    {
      onRequest: [app.authenticate],
      schema: { tags: ["auth"], summary: "Revoke all refresh tokens of the current user", security: [{ bearerAuth: [] }], response: { 204: z.null() } },
    },
    async (req, reply) => {
      await revokeAllSessions(db, req.auth.id);
      await audit(db, { orgId: req.auth.orgId, actorUserId: req.auth.id, action: "auth.logout", ip: req.ip });
      reply.clearCookie(REFRESH_COOKIE, { path: "/api/v1/auth" });
      return reply.code(204).send(null);
    },
  );

  r.post(
    "/forgot-password",
    {
      config: { rateLimit: { max: 5, timeWindow: "1 hour" } },
      schema: {
        tags: ["auth"],
        summary: "Email a password-reset link (always returns 202 to prevent account enumeration)",
        body: z.object({ email: Email }),
        response: { 202: z.object({ message: z.string() }) },
      },
    },
    async (req, reply) => {
      const [user] = await db.select().from(users).where(eq(users.email, normalizeEmail(req.body.email)));
      if (user?.isActive) {
        await db.transaction(async (tx) => {
          const token = await createOneTimeToken(tx, user.id, "password_reset");
          await enqueueEmail(tx, {
            orgId: user.orgId,
            to: user.email,
            template: "password_reset",
            email: passwordResetTemplate({ name: user.name, link: `${cfg.APP_URL}/#/reset-password?token=${token}` }),
          });
          await audit(tx, { orgId: user.orgId, actorUserId: user.id, action: "auth.password_reset_requested", ip: req.ip });
        });
      }
      return reply.code(202).send({ message: "If an account exists for this email, a reset link has been sent." });
    },
  );

  r.post(
    "/reset-password",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 hour" } },
      schema: {
        tags: ["auth"],
        summary: "Set a new password using a reset token; signs out every session",
        body: z.object({ token: z.string().min(20).max(200), password: passwordSchema }),
        response: { 204: z.null(), 400: ErrorResponse },
      },
    },
    async (req, reply) => {
      const passwordHash = await hashPassword(req.body.password);
      await db.transaction(async (tx) => {
        const user = await consumeOneTimeToken(tx, req.body.token, "password_reset");
        await tx.update(users).set({ passwordHash, failedLogins: 0, lockedUntil: null }).where(eq(users.id, user.id));
        await revokeAllSessions(tx, user.id);
        await audit(tx, { orgId: user.orgId, actorUserId: user.id, action: "auth.password_reset", ip: req.ip });
      });
      return reply.code(204).send(null);
    },
  );

  r.post(
    "/verify-email",
    {
      schema: { tags: ["auth"], summary: "Confirm an email address", body: z.object({ token: z.string().min(20).max(200) }), response: { 204: z.null(), 400: ErrorResponse } },
    },
    async (req, reply) => {
      const user = await consumeOneTimeToken(db, req.body.token, "email_verify");
      await db.update(users).set({ emailVerifiedAt: new Date() }).where(eq(users.id, user.id));
      await audit(db, { orgId: user.orgId, actorUserId: user.id, action: "auth.email_verified", ip: req.ip });
      return reply.code(204).send(null);
    },
  );

  r.post(
    "/accept-invite",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 hour" } },
      schema: {
        tags: ["auth"],
        summary: "Accept an invitation and set a password",
        body: z.object({ token: z.string().min(20).max(200), name: z.string().trim().min(1).max(80), password: passwordSchema }),
        response: { 200: SessionResponse, 400: ErrorResponse },
      },
    },
    async (req, reply) => {
      const passwordHash = await hashPassword(req.body.password);
      const user = await db.transaction(async (tx) => {
        const invited = await consumeOneTimeToken(tx, req.body.token, "invite");
        if (invited.passwordHash) throw badRequest("This invitation was already accepted");
        const [u] = await tx
          .update(users)
          .set({ passwordHash, name: req.body.name, emailVerifiedAt: new Date(), isActive: true })
          .where(eq(users.id, invited.id))
          .returning();
        await audit(tx, { orgId: u!.orgId, actorUserId: u!.id, action: "user.invite_accepted", ip: req.ip });
        return u as User;
      });
      return sendSession(reply, await issueSession(app, db, user, ctx(req)));
    },
  );
}
