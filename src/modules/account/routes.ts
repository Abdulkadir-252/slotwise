import { and, desc, eq, gte, gt, inArray, lte, type SQL } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { IANAZone } from "luxon";
import { z } from "zod";
import { auditEvents, bookings, customers, emailOutbox, invoices, organizations, refreshTokens, services, users } from "../../db/schema.js";
import { DEMO_LOGIN } from "../../lib/demo.js";
import { audit } from "../../lib/audit.js";
import { badRequest, notFound, forbidden } from "../../lib/errors.js";
import { verifyPassword } from "../../lib/password.js";
import { normalizeEmail } from "../../lib/strings.js";
import { ErrorResponse, PageMeta, Pagination, bearer } from "../common.js";
import { UserDto, toUserDto } from "../users/routes.js";

/** /me, /org, /audit and /privacy: account, organisation settings and GDPR/KVKK tooling. */
export async function accountRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { db, config: cfg } = app.deps;
  app.addHook("onRequest", app.authenticate);

  // ───────────── me ─────────────
  r.get("/me", { schema: { tags: ["account"], summary: "Current user", security: bearer, response: { 200: UserDto.extend({ orgId: z.uuid() }) } } }, async (req) => {
    const [u] = await db.select().from(users).where(eq(users.id, req.auth.id));
    return { ...toUserDto(u!), orgId: u!.orgId };
  });

  r.get(
    "/me/export",
    { config: { rateLimit: { max: 5, timeWindow: "1 hour" } }, schema: { tags: ["privacy"], summary: "Download the personal data held about you (GDPR Art. 15/20, KVKK Art. 11)", security: bearer } },
    async (req, reply) => {
      const [u] = await db.select().from(users).where(eq(users.id, req.auth.id));
      const [sessions, events] = await Promise.all([
        db.select({ createdAt: refreshTokens.createdAt, expiresAt: refreshTokens.expiresAt, revokedAt: refreshTokens.revokedAt, ip: refreshTokens.ip, userAgent: refreshTokens.userAgent }).from(refreshTokens).where(eq(refreshTokens.userId, req.auth.id)),
        db.select({ action: auditEvents.action, ip: auditEvents.ip, createdAt: auditEvents.createdAt }).from(auditEvents).where(eq(auditEvents.actorUserId, req.auth.id)),
      ]);
      await audit(db, { orgId: req.auth.orgId, actorUserId: req.auth.id, action: "privacy.self_export", ip: req.ip });
      reply.header("Content-Disposition", `attachment; filename="slotwise-export-${u!.id}.json"`);
      return { exportedAt: new Date().toISOString(), profile: toUserDto(u!), sessions, activity: events };
    },
  );

  r.delete(
    "/me",
    {
      schema: {
        tags: ["privacy"],
        summary: "Delete your account (right to erasure). Staff with upcoming appointments must hand them over first.",
        security: bearer,
        body: z.object({ password: z.string().min(1).max(128) }),
        response: { 204: z.null(), 400: ErrorResponse },
      },
    },
    async (req, reply) => {
      const [u] = await db.select().from(users).where(eq(users.id, req.auth.id));
      if (!u!.passwordHash || !(await verifyPassword(u!.passwordHash, req.body.password))) throw badRequest("Password is incorrect");
      if (u!.role === "owner") throw badRequest("The owner cannot delete their account; delete the organisation instead");
      const upcoming = await db.$count(bookings, and(eq(bookings.staffId, u!.id), eq(bookings.status, "confirmed"), gt(bookings.startsAt, new Date())));
      if (upcoming > 0) throw badRequest(`You have ${upcoming} upcoming appointment(s); reassign or cancel them first`);
      // Past bookings reference the staff member (restrict), so the account is anonymised rather than deleted.
      await db.transaction(async (tx) => {
        await tx
          .update(users)
          .set({ email: `deleted-${u!.id}@invalid`, name: "Former staff member", passwordHash: null, isActive: false, isBookable: false, emailVerifiedAt: null })
          .where(eq(users.id, u!.id));
        await tx.delete(refreshTokens).where(eq(refreshTokens.userId, u!.id));
        await audit(tx, { orgId: u!.orgId, actorUserId: null, action: "privacy.account_deleted", targetType: "user", targetId: u!.id, ip: req.ip });
      });
      return reply.code(204).send(null);
    },
  );

  // ───────────── organisation ─────────────
  const Settings = z.object({
    minNoticeMinutes: z.number().int().min(0).max(10_080),
    maxAdvanceDays: z.number().int().min(1).max(365),
    cancellationHours: z.number().int().min(0).max(720),
    paymentTermsDays: z.number().int().min(0).max(365),
    retentionDays: z.number().int().min(0).max(3650),
  });
  const OrgDto = z.object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    timezone: z.string(),
    currency: z.string(),
    taxRateBps: z.number(),
    legalName: z.string().nullable(),
    taxId: z.string().nullable(),
    address: z.string().nullable(),
    invoicePrefix: z.string(),
    settings: Settings,
    bookingPageUrl: z.string(),
    createdAt: z.date(),
  });
  const toOrgDto = (o: typeof organizations.$inferSelect): z.infer<typeof OrgDto> => ({
    id: o.id,
    name: o.name,
    slug: o.slug,
    timezone: o.timezone,
    currency: o.currency,
    taxRateBps: o.taxRateBps,
    legalName: o.legalName,
    taxId: o.taxId,
    address: o.address,
    invoicePrefix: o.invoicePrefix,
    settings: o.settings,
    bookingPageUrl: `${app.deps.config.APP_URL}/book.html#${o.slug}`,
    createdAt: o.createdAt,
  });

  r.get("/org", { schema: { tags: ["organization"], summary: "Organisation details", security: bearer, response: { 200: OrgDto } } }, async (req) => {
    const [o] = await db.select().from(organizations).where(eq(organizations.id, req.auth.orgId));
    return toOrgDto(o!);
  });

  r.patch(
    "/org",
    {
      onRequest: [app.requireRole("owner", "admin")],
      schema: {
        tags: ["organization"],
        summary: "Update business details, booking rules, VAT and invoicing settings (admin)",
        security: bearer,
        body: z.object({
          name: z.string().trim().min(2).max(80).optional(),
          timezone: z.string().refine((tz) => IANAZone.isValidZone(tz), "Unknown IANA time zone").optional(),
          currency: z.string().regex(/^[A-Z]{3}$/).optional(),
          taxRateBps: z.number().int().min(0).max(10_000).optional(),
          legalName: z.string().trim().max(160).nullable().optional(),
          taxId: z.string().trim().max(40).nullable().optional(),
          address: z.string().trim().max(300).nullable().optional(),
          invoicePrefix: z.string().regex(/^[A-Z0-9]{1,8}$/).optional(),
          settings: Settings.partial().optional(),
        }),
        response: { 200: OrgDto },
      },
    },
    async (req) => {
      const [o] = await db.select().from(organizations).where(eq(organizations.id, req.auth.orgId));
      const { settings, ...rest } = req.body;
      const [updated] = await db
        .update(organizations)
        .set({ ...rest, settings: { ...o!.settings, ...settings } })
        .where(eq(organizations.id, o!.id))
        .returning();
      await audit(db, { orgId: o!.id, actorUserId: req.auth.id, action: "org.updated", ip: req.ip, metadata: { changes: req.body } });
      return toOrgDto(updated!);
    },
  );

  r.delete(
    "/org",
    {
      onRequest: [app.requireRole("owner")],
      schema: {
        tags: ["organization"],
        summary: "Permanently delete the organisation and all of its data (owner). Export invoices first if you must retain them.",
        security: bearer,
        body: z.object({ password: z.string().min(1).max(128), confirmSlug: z.string() }),
        response: { 204: z.null(), 400: ErrorResponse, 403: ErrorResponse },
      },
    },
    async (req, reply) => {
      const [u] = await db.select().from(users).where(eq(users.id, req.auth.id));
      if (cfg.DEMO_ACCOUNT && req.auth.email === DEMO_LOGIN.email) throw forbidden("The shared demo cannot be deleted");
      const [o] = await db.select().from(organizations).where(eq(organizations.id, req.auth.orgId));
      if (req.body.confirmSlug !== o!.slug) throw badRequest("confirmSlug does not match the organisation slug");
      if (!u!.passwordHash || !(await verifyPassword(u!.passwordHash, req.body.password))) throw badRequest("Password is incorrect");
      await db.transaction(async (tx) => {
        // bookings → services/users are ON DELETE RESTRICT, so remove bookings first.
        await tx.delete(bookings).where(eq(bookings.orgId, o!.id));
        await tx.delete(organizations).where(eq(organizations.id, o!.id));
      });
      app.log.info({ orgId: o!.id }, "organisation deleted");
      return reply.code(204).send(null);
    },
  );

  // ───────────── audit log ─────────────
  r.get(
    "/audit",
    {
      onRequest: [app.requireRole("owner", "admin")],
      schema: {
        tags: ["audit"],
        summary: "Security and activity audit log (admin)",
        security: bearer,
        querystring: Pagination.extend({ action: z.string().max(60).optional(), from: z.coerce.date().optional(), to: z.coerce.date().optional() }),
        response: {
          200: z.object({
            data: z.array(z.object({ id: z.uuid(), action: z.string(), actorUserId: z.uuid().nullable(), targetType: z.string().nullable(), targetId: z.string().nullable(), ip: z.string().nullable(), metadata: z.record(z.string(), z.unknown()), createdAt: z.date() })),
            meta: PageMeta,
          }),
        },
      },
    },
    async (req) => {
      const { page, pageSize, action, from, to } = req.query;
      const where: SQL[] = [eq(auditEvents.orgId, req.auth.orgId)];
      if (action) where.push(eq(auditEvents.action, action));
      if (from) where.push(gte(auditEvents.createdAt, from));
      if (to) where.push(lte(auditEvents.createdAt, to));
      const [rows, total] = await Promise.all([
        db.select().from(auditEvents).where(and(...where)).orderBy(desc(auditEvents.createdAt)).limit(pageSize).offset((page - 1) * pageSize),
        db.$count(auditEvents, and(...where)),
      ]);
      return { data: rows, meta: { page, pageSize, total } };
    },
  );

  // ───────────── data-subject requests for customers ─────────────
  const SubjectBody = z.object({ email: z.email().max(254) });
  const findCustomer = async (orgId: string, email: string) => {
    const [c] = await db.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, normalizeEmail(email))));
    if (!c) throw notFound("Customer");
    return c;
  };

  r.post(
    "/privacy/customers/export",
    {
      onRequest: [app.requireRole("owner", "admin")],
      schema: { tags: ["privacy"], summary: "Export everything held about a customer (data-subject access request)", security: bearer, body: SubjectBody, response: { 200: z.record(z.string(), z.unknown()), 404: ErrorResponse } },
    },
    async (req) => {
      const c = await findCustomer(req.auth.orgId, req.body.email);
      const [bs, invs] = await Promise.all([
        db
          .select({ service: services.name, startsAt: bookings.startsAt, status: bookings.status, notes: bookings.notes, priceCents: bookings.priceCents })
          .from(bookings)
          .innerJoin(services, eq(services.id, bookings.serviceId))
          .where(eq(bookings.customerId, c.id)),
        db.select({ number: invoices.number, status: invoices.status, issueDate: invoices.issueDate, totalCents: invoices.totalCents, currency: invoices.currency }).from(invoices).where(eq(invoices.customerId, c.id)),
      ]);
      await audit(db, { orgId: req.auth.orgId, actorUserId: req.auth.id, action: "privacy.customer_export", targetType: "customer", targetId: c.id, ip: req.ip });
      return { exportedAt: new Date().toISOString(), customer: { name: c.name, email: c.email, phone: c.phone, marketingConsent: c.marketingConsent, createdAt: c.createdAt }, bookings: bs, invoices: invs };
    },
  );

  r.post(
    "/privacy/customers/erase",
    {
      onRequest: [app.requireRole("owner", "admin")],
      schema: {
        tags: ["privacy"],
        summary:
          "Erase a customer's personal data. Future bookings are cancelled and drafts deleted. Issued invoices keep their billing snapshot, which tax law requires you to retain (GDPR Art. 17(3)(b)).",
        security: bearer,
        body: SubjectBody,
        response: { 200: z.object({ futureBookingsCancelled: z.number(), draftInvoicesDeleted: z.number(), invoicesRetained: z.number() }), 404: ErrorResponse },
      },
    },
    async (req) => {
      const c = await findCustomer(req.auth.orgId, req.body.email);
      return db.transaction(async (tx) => {
        const cancelled = await tx
          .update(bookings)
          .set({ status: "cancelled", cancelledAt: new Date() })
          .where(and(eq(bookings.customerId, c.id), eq(bookings.status, "confirmed"), gt(bookings.startsAt, new Date())))
          .returning({ id: bookings.id });
        await tx.update(bookings).set({ notes: null }).where(eq(bookings.customerId, c.id));
        const drafts = await tx.delete(invoices).where(and(eq(invoices.customerId, c.id), eq(invoices.status, "draft"))).returning({ id: invoices.id });
        const retained = await tx.$count(invoices, and(eq(invoices.customerId, c.id), inArray(invoices.status, ["issued", "paid", "void"])));
        await tx
          .update(customers)
          .set({ email: `erased-${c.id}@invalid`, name: "Erased customer", phone: null, marketingConsent: false, erasedAt: new Date() })
          .where(eq(customers.id, c.id));
        await tx.delete(emailOutbox).where(and(eq(emailOutbox.orgId, req.auth.orgId), eq(emailOutbox.to, c.email), eq(emailOutbox.status, "pending")));
        await audit(tx, {
          orgId: req.auth.orgId,
          actorUserId: req.auth.id,
          action: "privacy.customer_erased",
          targetType: "customer",
          targetId: c.id,
          ip: req.ip,
          metadata: { futureBookingsCancelled: cancelled.length, invoicesRetained: retained },
        });
        return { futureBookingsCancelled: cancelled.length, draftInvoicesDeleted: drafts.length, invoicesRetained: retained };
      });
    },
  );

}
