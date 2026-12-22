import { and, asc, eq, gt } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { availabilityRules, timeOff, users } from "../../db/schema.js";
import { audit } from "../../lib/audit.js";
import { badRequest, forbidden, notFound } from "../../lib/errors.js";
import { ErrorResponse, IdParams, bearer } from "../common.js";

const Rule = z
  .object({ weekday: z.number().int().min(1).max(7), startMinute: z.number().int().min(0).max(1439), endMinute: z.number().int().min(1).max(1440) })
  .refine((r) => r.startMinute < r.endMinute, "startMinute must be before endMinute");

export async function availabilityRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { db } = app.deps;
  app.addHook("onRequest", app.authenticate);

  /** Staff manage their own hours; admins manage everyone's. */
  async function assertCanManage(req: FastifyRequest, staffId: string) {
    const [u] = await db.select({ id: users.id }).from(users).where(and(eq(users.id, staffId), eq(users.orgId, req.auth.orgId)));
    if (!u) throw notFound("Staff member");
    if (req.auth.role === "staff" && req.auth.id !== staffId) throw forbidden("You can only manage your own availability");
  }

  r.get(
    "/staff/:id/hours",
    { schema: { tags: ["availability"], summary: "Weekly working hours of a staff member", security: bearer, params: IdParams, response: { 200: z.object({ data: z.array(Rule.and(z.object({ id: z.uuid() }))) }) } } },
    async (req) => {
      const rows = await db
        .select({ id: availabilityRules.id, weekday: availabilityRules.weekday, startMinute: availabilityRules.startMinute, endMinute: availabilityRules.endMinute })
        .from(availabilityRules)
        .where(and(eq(availabilityRules.staffId, req.params.id), eq(availabilityRules.orgId, req.auth.orgId)))
        .orderBy(asc(availabilityRules.weekday), asc(availabilityRules.startMinute));
      return { data: rows };
    },
  );

  r.put(
    "/staff/:id/hours",
    {
      schema: {
        tags: ["availability"],
        summary: "Replace the weekly working hours of a staff member (minutes from midnight, org time zone)",
        security: bearer,
        params: IdParams,
        body: z.object({ rules: z.array(Rule).max(50) }),
        response: { 204: z.null(), 400: ErrorResponse, 403: ErrorResponse },
      },
    },
    async (req, reply) => {
      await assertCanManage(req, req.params.id);
      const sorted = [...req.body.rules].sort((a, b) => a.weekday - b.weekday || a.startMinute - b.startMinute);
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i]!.weekday === sorted[i - 1]!.weekday && sorted[i]!.startMinute < sorted[i - 1]!.endMinute) throw badRequest("Working-hour ranges on the same day overlap");
      }
      await db.transaction(async (tx) => {
        await tx.delete(availabilityRules).where(eq(availabilityRules.staffId, req.params.id));
        if (sorted.length) await tx.insert(availabilityRules).values(sorted.map((x) => ({ ...x, staffId: req.params.id, orgId: req.auth.orgId })));
        await audit(tx, { orgId: req.auth.orgId, actorUserId: req.auth.id, action: "availability.updated", targetType: "user", targetId: req.params.id, ip: req.ip });
      });
      return reply.code(204).send(null);
    },
  );

  const TimeOffDto = z.object({ id: z.uuid(), staffId: z.uuid(), startsAt: z.date(), endsAt: z.date(), reason: z.string().nullable() });

  r.get(
    "/time-off",
    { schema: { tags: ["availability"], summary: "Upcoming time off for the team", security: bearer, response: { 200: z.object({ data: z.array(TimeOffDto) }) } } },
    async (req) => ({ data: await db.select().from(timeOff).where(and(eq(timeOff.orgId, req.auth.orgId), gt(timeOff.endsAt, new Date()))).orderBy(asc(timeOff.startsAt)) }),
  );

  r.post(
    "/time-off",
    {
      schema: {
        tags: ["availability"],
        summary: "Block time (holiday, sick day). Existing bookings are not cancelled automatically.",
        security: bearer,
        body: z.object({ staffId: z.uuid(), startsAt: z.coerce.date(), endsAt: z.coerce.date(), reason: z.string().trim().max(200).optional() }).refine((b) => b.startsAt < b.endsAt, "startsAt must be before endsAt"),
        response: { 201: TimeOffDto, 403: ErrorResponse },
      },
    },
    async (req, reply) => {
      await assertCanManage(req, req.body.staffId);
      const [row] = await db.insert(timeOff).values({ ...req.body, orgId: req.auth.orgId }).returning();
      return reply.code(201).send(row!);
    },
  );

  r.delete("/time-off/:id", { schema: { tags: ["availability"], summary: "Remove time off", security: bearer, params: IdParams, response: { 204: z.null(), 404: ErrorResponse } } }, async (req, reply) => {
    const [row] = await db.select().from(timeOff).where(and(eq(timeOff.id, req.params.id), eq(timeOff.orgId, req.auth.orgId)));
    if (!row) throw notFound("Time off");
    await assertCanManage(req, row.staffId);
    await db.delete(timeOff).where(eq(timeOff.id, row.id));
    return reply.code(204).send(null);
  });
}
