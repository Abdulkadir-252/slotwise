import { and, asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { services } from "../../db/schema.js";
import { audit } from "../../lib/audit.js";
import { notFound } from "../../lib/errors.js";
import { ErrorResponse, IdParams, bearer } from "../common.js";

export const ServiceDto = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  durationMinutes: z.number(),
  bufferMinutes: z.number(),
  priceCents: z.number(),
  isActive: z.boolean(),
});

const ServiceBody = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(500).nullable().optional(),
  durationMinutes: z.number().int().min(5).max(720),
  bufferMinutes: z.number().int().min(0).max(240).default(0),
  priceCents: z.number().int().min(0).max(100_000_000),
  isActive: z.boolean().default(true),
});

export async function serviceRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { db } = app.deps;
  app.addHook("onRequest", app.authenticate);
  const admin = { onRequest: [app.requireRole("owner", "admin")] };

  r.get("", { schema: { tags: ["services"], summary: "List services", security: bearer, response: { 200: z.object({ data: z.array(ServiceDto) }) } } }, async (req) => ({
    data: await db.select().from(services).where(eq(services.orgId, req.auth.orgId)).orderBy(asc(services.name)),
  }));

  r.post("", { ...admin, schema: { tags: ["services"], summary: "Create a service (admin)", security: bearer, body: ServiceBody, response: { 201: ServiceDto } } }, async (req, reply) => {
    const [s] = await db.insert(services).values({ ...req.body, orgId: req.auth.orgId }).returning();
    await audit(db, { orgId: req.auth.orgId, actorUserId: req.auth.id, action: "service.created", targetType: "service", targetId: s!.id, ip: req.ip });
    return reply.code(201).send(s!);
  });

  r.patch(
    "/:id",
    { ...admin, schema: { tags: ["services"], summary: "Update a service (admin). Set isActive=false to retire it.", security: bearer, params: IdParams, body: ServiceBody.partial(), response: { 200: ServiceDto, 404: ErrorResponse } } },
    async (req) => {
      const [s] = await db.update(services).set(req.body).where(and(eq(services.id, req.params.id), eq(services.orgId, req.auth.orgId))).returning();
      if (!s) throw notFound("Service");
      await audit(db, { orgId: req.auth.orgId, actorUserId: req.auth.id, action: "service.updated", targetType: "service", targetId: s.id, ip: req.ip, metadata: { changes: req.body } });
      return s;
    },
  );
}
