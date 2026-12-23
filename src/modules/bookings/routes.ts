import { and, asc, desc, eq, gte, ilike, lt, or, type SQL } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { bookings, customers, invoices, organizations, services, users } from "../../db/schema.js";
import { audit } from "../../lib/audit.js";
import { conflict, notFound } from "../../lib/errors.js";
import { localDate } from "../availability/slots.js";
import { ErrorResponse, IdParams, Pagination, PageMeta, bearer } from "../common.js";
import { createDraft } from "../invoices/service.js";
import { cancelBooking, createBooking, findSlots, moveBooking } from "./service.js";

const Status = z.enum(["confirmed", "cancelled", "completed", "no_show"]);

export const BookingDto = z.object({
  id: z.uuid(),
  status: Status,
  startsAt: z.date(),
  endsAt: z.date(),
  priceCents: z.number(),
  notes: z.string().nullable(),
  source: z.string(),
  service: z.object({ id: z.uuid(), name: z.string() }),
  staff: z.object({ id: z.uuid(), name: z.string() }),
  customer: z.object({ id: z.uuid(), name: z.string(), email: z.string(), phone: z.string().nullable() }),
  createdAt: z.date(),
});

const select = { b: bookings, service: { id: services.id, name: services.name }, staff: { id: users.id, name: users.name }, customer: customers };
type Row = { b: typeof bookings.$inferSelect; service: { id: string; name: string }; staff: { id: string; name: string }; customer: typeof customers.$inferSelect };
const toDto = ({ b, service, staff, customer }: Row): z.infer<typeof BookingDto> => ({
  id: b.id,
  status: b.status,
  startsAt: b.startsAt,
  endsAt: b.endsAt,
  priceCents: b.priceCents,
  notes: b.notes,
  source: b.source,
  service,
  staff,
  customer: { id: customer.id, name: customer.name, email: customer.email, phone: customer.phone },
  createdAt: b.createdAt,
});

export async function bookingRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { db, config: cfg } = app.deps;
  app.addHook("onRequest", app.authenticate);

  const loadOrg = async (orgId: string) => (await db.select().from(organizations).where(eq(organizations.id, orgId)))[0]!;
  const base = () =>
    db
      .select(select)
      .from(bookings)
      .innerJoin(services, eq(services.id, bookings.serviceId))
      .innerJoin(users, eq(users.id, bookings.staffId))
      .innerJoin(customers, eq(customers.id, bookings.customerId));
  async function loadBooking(orgId: string, id: string) {
    const [row] = await base().where(and(eq(bookings.id, id), eq(bookings.orgId, orgId)));
    if (!row) throw notFound("Booking");
    return row;
  }

  r.get(
    "/bookings",
    {
      schema: {
        tags: ["bookings"],
        summary: "List bookings in a time range (calendar view)",
        security: bearer,
        querystring: z.object({ from: z.coerce.date(), to: z.coerce.date(), staffId: z.uuid().optional(), status: Status.optional() }).refine((q) => q.to.getTime() - q.from.getTime() <= 93 * 86_400_000, "Range is limited to 93 days"),
        response: { 200: z.object({ data: z.array(BookingDto) }) },
      },
    },
    async (req) => {
      const { from, to, staffId, status } = req.query;
      const where: SQL[] = [eq(bookings.orgId, req.auth.orgId), gte(bookings.startsAt, from), lt(bookings.startsAt, to)];
      if (staffId) where.push(eq(bookings.staffId, staffId));
      if (status) where.push(eq(bookings.status, status));
      const rows = await base().where(and(...where)).orderBy(asc(bookings.startsAt));
      return { data: rows.map(toDto) };
    },
  );

  r.get(
    "/slots",
    {
      schema: {
        tags: ["bookings"],
        summary: "Free start times for a service on a date (ignores online-booking notice limits)",
        security: bearer,
        querystring: z.object({ serviceId: z.uuid(), date: z.iso.date(), staffId: z.uuid().optional(), excludeBookingId: z.uuid().optional() }),
        response: { 200: z.object({ data: z.array(z.object({ start: z.date(), end: z.date(), staffIds: z.array(z.uuid()) })) }) },
      },
    },
    async (req) => {
      const org = await loadOrg(req.auth.orgId);
      const [service] = await db.select().from(services).where(and(eq(services.id, req.query.serviceId), eq(services.orgId, org.id)));
      if (!service) throw notFound("Service");
      return { data: await findSlots(db, org, service, req.query.date, { staffId: req.query.staffId, excludeBookingId: req.query.excludeBookingId, ignoreBookingRules: true }) };
    },
  );

  r.post(
    "/bookings",
    {
      schema: {
        tags: ["bookings"],
        summary: "Book an appointment for a customer (staff). Overlaps are always rejected; opening hours can be overridden.",
        security: bearer,
        body: z.object({
          serviceId: z.uuid(),
          staffId: z.uuid(),
          startsAt: z.coerce.date(),
          customer: z.object({ email: z.email().max(254), name: z.string().trim().min(1).max(120), phone: z.string().trim().max(30).optional() }),
          notes: z.string().trim().max(1000).optional(),
          outsideHours: z.boolean().default(false),
          notifyCustomer: z.boolean().default(true),
        }),
        response: { 201: BookingDto, 409: ErrorResponse },
      },
    },
    async (req, reply) => {
      const org = await loadOrg(req.auth.orgId);
      const [service] = await db.select().from(services).where(and(eq(services.id, req.body.serviceId), eq(services.orgId, org.id)));
      if (!service) throw notFound("Service");
      if (!req.body.outsideHours) {
        // Staff are bound by working hours but not by the online notice / advance limits.
        const slots = await findSlots(db, org, service, localDate(req.body.startsAt, org.timezone), { staffId: req.body.staffId, ignoreBookingRules: true });
        if (!slots.some((s) => s.start.getTime() === req.body.startsAt.getTime())) throw conflict("That time is outside working hours or already taken");
      }
      const { booking } = await createBooking(db, cfg, {
        org,
        service,
        staffId: req.body.staffId,
        startsAt: req.body.startsAt,
        customer: req.body.customer,
        notes: req.body.notes,
        source: "staff",
        actorUserId: req.auth.id,
        ip: req.ip,
        enforceAvailability: false,
        notifyCustomer: req.body.notifyCustomer,
      });
      return reply.code(201).send(toDto(await loadBooking(org.id, booking.id)));
    },
  );

  r.get("/bookings/:id", { schema: { tags: ["bookings"], summary: "Get a booking", security: bearer, params: IdParams, response: { 200: BookingDto, 404: ErrorResponse } } }, async (req) =>
    toDto(await loadBooking(req.auth.orgId, req.params.id)),
  );

  r.post(
    "/bookings/:id/cancel",
    {
      schema: {
        tags: ["bookings"],
        summary: "Cancel a booking and (optionally) email the customer a cancellation with a calendar update",
        security: bearer,
        params: IdParams,
        body: z.object({ reason: z.string().trim().max(300).optional(), notifyCustomer: z.boolean().default(true) }),
        response: { 200: BookingDto, 409: ErrorResponse },
      },
    },
    async (req) => {
      const org = await loadOrg(req.auth.orgId);
      await loadBooking(org.id, req.params.id);
      await cancelBooking(db, cfg, { org, bookingId: req.params.id, byCustomer: false, notify: req.body.notifyCustomer, actorUserId: req.auth.id, ip: req.ip, reason: req.body.reason });
      return toDto(await loadBooking(org.id, req.params.id));
    },
  );

  r.post(
    "/bookings/:id/move",
    {
      schema: {
        tags: ["bookings"],
        summary: "Move a booking to a new time or staff member and (optionally) email the customer an updated invite",
        security: bearer,
        params: IdParams,
        body: z.object({ startsAt: z.coerce.date(), staffId: z.uuid().optional(), outsideHours: z.boolean().default(false), notifyCustomer: z.boolean().default(true) }),
        response: { 200: BookingDto, 400: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse },
      },
    },
    async (req) => {
      const org = await loadOrg(req.auth.orgId);
      const { startsAt, staffId, outsideHours, notifyCustomer } = req.body;
      await moveBooking(db, cfg, { org, bookingId: req.params.id, startsAt, staffId, byCustomer: false, enforceAvailability: !outsideHours, notify: notifyCustomer, actorUserId: req.auth.id, ip: req.ip });
      return toDto(await loadBooking(org.id, req.params.id));
    },
  );

  r.patch(
    "/bookings/:id",
    {
      schema: {
        tags: ["bookings"],
        summary: "Mark a booking completed / no-show, or edit notes",
        security: bearer,
        params: IdParams,
        body: z.object({ status: z.enum(["completed", "no_show"]).optional(), notes: z.string().trim().max(1000).nullable().optional() }).refine((b) => Object.keys(b).length > 0, "Provide status or notes"),
        response: { 200: BookingDto, 409: ErrorResponse },
      },
    },
    async (req) => {
      const row = await loadBooking(req.auth.orgId, req.params.id);
      if (req.body.status && row.b.status === "cancelled") throw conflict("A cancelled booking cannot be completed");
      await db.update(bookings).set(req.body).where(eq(bookings.id, row.b.id));
      await audit(db, { orgId: req.auth.orgId, actorUserId: req.auth.id, action: "booking.updated", targetType: "booking", targetId: row.b.id, ip: req.ip, metadata: { status: req.body.status } });
      return toDto(await loadBooking(req.auth.orgId, row.b.id));
    },
  );

  r.post(
    "/bookings/:id/invoice",
    {
      schema: { tags: ["bookings"], summary: "Create a draft invoice from a booking", security: bearer, params: IdParams, response: { 201: z.object({ invoiceId: z.uuid() }), 409: ErrorResponse } },
    },
    async (req, reply) => {
      const org = await loadOrg(req.auth.orgId);
      const row = await loadBooking(org.id, req.params.id);
      if (row.b.status === "cancelled") throw conflict("Cannot invoice a cancelled booking");
      const [existing] = await db.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.bookingId, row.b.id), or(eq(invoices.status, "draft"), eq(invoices.status, "issued"), eq(invoices.status, "paid"))));
      if (existing) throw conflict("This booking already has an invoice");
      const inv = await createDraft(db, {
        org,
        customerId: row.customer.id,
        bookingId: row.b.id,
        lines: [{ description: `${row.service.name} (${row.b.startsAt.toISOString().slice(0, 10)}, ${row.staff.name})`, quantity: 1, unitPriceCents: row.b.priceCents, taxRateBps: org.taxRateBps }],
        actorUserId: req.auth.id,
        ip: req.ip,
      });
      return reply.code(201).send({ invoiceId: inv.id });
    },
  );

  // ───── customers ─────
  const CustomerDto = z.object({ id: z.uuid(), name: z.string(), email: z.string(), phone: z.string().nullable(), createdAt: z.date() });
  r.get(
    "/customers",
    {
      schema: {
        tags: ["customers"],
        summary: "Search customers",
        security: bearer,
        querystring: Pagination.extend({ q: z.string().trim().max(100).optional() }),
        response: { 200: z.object({ data: z.array(CustomerDto), meta: PageMeta }) },
      },
    },
    async (req) => {
      const { page, pageSize, q } = req.query;
      const where: SQL[] = [eq(customers.orgId, req.auth.orgId)];
      if (q) {
        const like = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
        where.push(or(ilike(customers.name, like), ilike(customers.email, like))!);
      }
      const rows = await db.select().from(customers).where(and(...where)).orderBy(desc(customers.createdAt)).limit(pageSize + 1).offset((page - 1) * pageSize);
      const total = (await db.$count(customers, and(...where))) as number;
      return { data: rows.slice(0, pageSize), meta: { page, pageSize, total } };
    },
  );
}
