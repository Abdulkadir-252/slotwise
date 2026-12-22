import { and, eq, isNotNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { organizations, users } from "../../db/schema.js";
import { audit } from "../../lib/audit.js";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.js";
import { normalizeEmail } from "../../lib/strings.js";
import { enqueueEmail } from "../../email/outbox.js";
import { inviteTemplate } from "../../email/templates.js";
import { createOneTimeToken } from "../auth/one-time-tokens.js";
import { revokeAllSessions } from "../auth/sessions.js";
import { ErrorResponse, IdParams, bearer } from "../common.js";

export const UserDto = z.object({
  id: z.uuid(),
  email: z.string(),
  name: z.string(),
  role: z.enum(["owner", "admin", "staff"]),
  isActive: z.boolean(),
  isBookable: z.boolean(),
  emailVerified: z.boolean(),
  invitePending: z.boolean(),
  lastLoginAt: z.date().nullable(),
  createdAt: z.date(),
});

export const toUserDto = (u: typeof users.$inferSelect): z.infer<typeof UserDto> => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  isActive: u.isActive,
  isBookable: u.isBookable,
  emailVerified: u.emailVerifiedAt !== null,
  invitePending: u.passwordHash === null,
  lastLoginAt: u.lastLoginAt,
  createdAt: u.createdAt,
});

export async function userRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { db, config: cfg } = app.deps;
  app.addHook("onRequest", app.authenticate);

  r.get(
    "",
    { schema: { tags: ["users"], summary: "List members of the organisation", security: bearer, response: { 200: z.object({ data: z.array(UserDto) }) } } },
    async (req) => {
      const rows = await db.select().from(users).where(eq(users.orgId, req.auth.orgId)).orderBy(users.createdAt);
      return { data: rows.map(toUserDto) };
    },
  );

  r.post(
    "/invite",
    {
      onRequest: [app.requireRole("owner", "admin")],
      config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
      schema: {
        tags: ["users"],
        summary: "Invite a teammate by email (admin)",
        security: bearer,
        body: z.object({ email: z.email().max(254), role: z.enum(["admin", "staff"]).default("staff") }),
        response: { 201: UserDto, 403: ErrorResponse, 409: ErrorResponse },
      },
    },
    async (req, reply) => {
      const email = normalizeEmail(req.body.email);
      if (req.body.role === "admin" && req.auth.role !== "owner") throw forbidden("Only the owner can invite admins");
      const user = await db.transaction(async (tx) => {
        const [exists] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email));
        if (exists) throw conflict("A user with this email already exists");
        const [org] = await tx.select().from(organizations).where(eq(organizations.id, req.auth.orgId));
        const [u] = await tx
          .insert(users)
          .values({ orgId: req.auth.orgId, email, name: email.split("@")[0]!, role: req.body.role })
          .returning();
        const token = await createOneTimeToken(tx, u!.id, "invite");
        await enqueueEmail(tx, {
          orgId: req.auth.orgId,
          to: email,
          template: "invite",
          email: inviteTemplate({
            orgName: org!.name,
            inviterName: req.auth.name,
            role: req.body.role,
            link: `${cfg.APP_URL}/#/accept-invite?token=${token}`,
          }),
        });
        await audit(tx, {
          orgId: req.auth.orgId,
          actorUserId: req.auth.id,
          action: "user.invited",
          targetType: "user",
          targetId: u!.id,
          ip: req.ip,
          metadata: { role: req.body.role },
        });
        return u!;
      });
      reply.code(201);
      return toUserDto(user);
    },
  );

  r.patch(
    "/:id",
    {
      onRequest: [app.requireRole("owner", "admin")],
      schema: {
        tags: ["users"],
        summary: "Change a member's role or deactivate them (admin)",
        security: bearer,
        params: IdParams,
        body: z
          .object({ role: z.enum(["admin", "staff"]).optional(), isActive: z.boolean().optional(), isBookable: z.boolean().optional() })
          .refine((b) => Object.keys(b).length > 0, "Provide role, isActive or isBookable"),
        response: { 200: UserDto, 400: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse },
      },
    },
    async (req) => {
      const [target] = await db.select().from(users).where(and(eq(users.id, req.params.id), eq(users.orgId, req.auth.orgId)));
      if (!target) throw notFound("User");
      if (target.id === req.auth.id && (req.body.role || req.body.isActive !== undefined)) throw badRequest("You cannot change your own role or status");
      if (target.role === "owner" && (req.body.role || req.body.isActive !== undefined)) throw forbidden("The owner account cannot be modified here");
      if (req.auth.role !== "owner" && (target.role === "admin" || req.body.role === "admin")) {
        throw forbidden("Only the owner can manage admins");
      }
      const [updated] = await db.update(users).set(req.body).where(eq(users.id, target.id)).returning();
      if (req.body.isActive === false || req.body.role) await revokeAllSessions(db, target.id);
      await audit(db, {
        orgId: req.auth.orgId,
        actorUserId: req.auth.id,
        action: "user.updated",
        targetType: "user",
        targetId: target.id,
        ip: req.ip,
        metadata: { before: { role: target.role, isActive: target.isActive }, after: req.body },
      });
      return toUserDto(updated!);
    },
  );

  r.get(
    "/assignable",
    { schema: { tags: ["users"], summary: "Active members that tickets can be assigned to", security: bearer, response: { 200: z.object({ data: z.array(z.object({ id: z.uuid(), name: z.string() })) }) } } },
    async (req) => {
      const rows = await db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(and(eq(users.orgId, req.auth.orgId), eq(users.isActive, true), isNotNull(users.passwordHash)));
      return { data: rows };
    },
  );
}
