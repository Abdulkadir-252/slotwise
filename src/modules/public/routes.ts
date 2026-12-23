import { and, asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { bookings, customers, organizations, services, users } from "../../db/schema.js";
import { hashToken } from "../../lib/crypto.js";
import { conflict, notFound } from "../../lib/errors.js";
import { ErrorResponse } from "../common.js";
import { formatWhen } from "../availability/slots.js";
import { cancelBooking, createBooking, findSlots, moveBooking } from "../bookings/service.js";

const Slug = z.object({ slug: z.string().regex(/^[a-z0-9-]{1,60}$/) });
const Token = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{20,100}$/) });

/** Unauthenticated customer-facing booking API, used by /book.html or any website widget. */
export async function publicRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { db, config: cfg } = app.deps;

  async function loadOrg(slug: string) {
    const [org] = await db.select().from(organizations).where(eq(organizations.slug, slug));
    if (!org) throw notFound("Business");
    return org;
  }

  r.get(
    "/:slug",
    {
      schema: {
        tags: ["public"],
        summary: "Business profile, bookable services and staff",
        params: Slug,
        response: {
          200: z.object({
            name: z.string(),
            timezone: z.string(),
            currency: z.string(),
            address: z.string().nullable(),
            cancellationHours: z.number(),
            services: z.array(z.object({ id: z.uuid(), name: z.string(), description: z.string().nullable(), durationMinutes: z.number(), priceCents: z.number() })),
            staff: z.array(z.object({ id: z.uuid(), name: z.string() })),
          }),
          404: ErrorResponse,
        },
      },
    },
    async (req) => {
      const org = await loadOrg(req.params.slug);
      const [svc, staff] = await Promise.all([
        db
          .select({ id: services.id, name: services.name, description: services.description, durationMinutes: services.durationMinutes, priceCents: services.priceCents })
          .from(services)
          .where(and(eq(services.orgId, org.id), eq(services.isActive, true)))
          .orderBy(asc(services.name)),
        db.select({ id: users.id, name: users.name }).from(users).where(and(eq(users.orgId, org.id), eq(users.isActive, true), eq(users.isBookable, true))).orderBy(asc(users.name)),
      ]);
      return { name: org.name, timezone: org.timezone, currency: org.currency, address: org.address, cancellationHours: org.settings.cancellationHours, services: svc, staff };
    },
  );

  r.get(
    "/:slug/availability",
    {
      config: { rateLimit: { max: 120, timeWindow: "1 minute" } },
      schema: {
        tags: ["public"],
        summary: "Free start times for a service on a date (organisation's local date)",
        params: Slug,
        querystring: z.object({ serviceId: z.uuid(), date: z.iso.date(), staffId: z.uuid().optional() }),
        response: { 200: z.object({ timezone: z.string(), slots: z.array(z.object({ start: z.date(), end: z.date(), staffIds: z.array(z.uuid()) })) }), 404: ErrorResponse },
      },
    },
    async (req) => {
      const org = await loadOrg(req.params.slug);
      const [service] = await db.select().from(services).where(and(eq(services.id, req.query.serviceId), eq(services.orgId, org.id), eq(services.isActive, true)));
      if (!service) throw notFound("Service");
      return { timezone: org.timezone, slots: await findSlots(db, org, service, req.query.date, { staffId: req.query.staffId }) };
    },
  );

  r.post(
    "/:slug/bookings",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 hour" } },
      schema: {
        tags: ["public"],
        summary: "Book an appointment. Emails a confirmation with a calendar invite and a private manage link.",
        params: Slug,
        body: z.object({
          serviceId: z.uuid(),
          staffId: z.uuid().optional(),
          startsAt: z.coerce.date(),
          name: z.string().trim().min(1).max(120),
          email: z.email().max(254),
          phone: z.string().trim().max(30).optional(),
          notes: z.string().trim().max(500).optional(),
          /** Honeypot: real users never fill this hidden field. */
          website: z.string().max(0, "spam").optional(),
          consent: z.literal(true, { error: "Consent to processing is required" }),
        }),
        response: { 201: z.object({ bookingId: z.uuid(), startsAt: z.date(), when: z.string(), message: z.string() }), 409: ErrorResponse },
      },
    },
    async (req, reply) => {
      const org = await loadOrg(req.params.slug);
      const [service] = await db.select().from(services).where(and(eq(services.id, req.body.serviceId), eq(services.orgId, org.id)));
      if (!service) throw notFound("Service");
      const { booking } = await createBooking(db, cfg, {
        org,
        service,
        staffId: req.body.staffId,
        startsAt: req.body.startsAt,
        customer: { email: req.body.email, name: req.body.name, phone: req.body.phone },
        notes: req.body.notes,
        source: "online",
        ip: req.ip,
        enforceAvailability: true,
        notifyCustomer: true,
      });
      return reply.code(201).send({
        bookingId: booking.id,
        startsAt: booking.startsAt,
        when: formatWhen(booking.startsAt, org.timezone),
        message: "You're booked! We've emailed you a confirmation and a calendar invite.",
      });
    },
  );

  const ManageDto = z.object({
    business: z.string(),
    service: z.string(),
    staff: z.string(),
    when: z.string(),
    status: z.string(),
    timezone: z.string(),
    startsAt: z.date(),
    endsAt: z.date(),
    /** Customers may move or cancel online until the cancellation deadline. */
    canCancel: z.boolean(),
    cancelDeadline: z.date(),
  });

  async function loadByToken(token: string) {
    const [row] = await db
      .select({ b: bookings, org: organizations, fullService: services, service: services.name, staff: users.name, erased: customers.erasedAt })
      .from(bookings)
      .innerJoin(organizations, eq(organizations.id, bookings.orgId))
      .innerJoin(services, eq(services.id, bookings.serviceId))
      .innerJoin(users, eq(users.id, bookings.staffId))
      .innerJoin(customers, eq(customers.id, bookings.customerId))
      .where(eq(bookings.manageTokenHash, hashToken(token)));
    if (!row || row.erased) throw notFound("Booking");
    const deadline = new Date(row.b.startsAt.getTime() - row.org.settings.cancellationHours * 3_600_000);
    return { ...row, deadline, canCancel: row.b.status === "confirmed" && Date.now() < deadline.getTime() };
  }

  type Managed = Awaited<ReturnType<typeof loadByToken>>;
  const toManageDto = (x: Managed): z.infer<typeof ManageDto> => ({
    business: x.org.name,
    service: x.service,
    staff: x.staff,
    when: formatWhen(x.b.startsAt, x.org.timezone),
    status: x.b.status,
    timezone: x.org.timezone,
    startsAt: x.b.startsAt,
    endsAt: x.b.endsAt,
    canCancel: x.canCancel,
    cancelDeadline: x.deadline,
  });
  function assertCanChange(x: Managed) {
    if (x.canCancel) return;
    throw conflict(x.b.status !== "confirmed" ? `This booking is ${x.b.status}` : `Online changes close ${x.org.settings.cancellationHours} hours before the appointment. Please contact ${x.org.name}.`);
  }

  r.get(
    "/bookings/:token",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, schema: { tags: ["public"], summary: "View a booking from the private link in the confirmation email", params: Token, response: { 200: ManageDto, 404: ErrorResponse } } },
    async (req) => {
      return toManageDto(await loadByToken(req.params.token));
    },
  );

  r.post(
    "/bookings/:token/cancel",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } }, schema: { tags: ["public"], summary: "Cancel a booking from the private link (until the cancellation deadline)", params: Token, response: { 200: ManageDto, 404: ErrorResponse, 409: ErrorResponse } } },
    async (req) => {
      const x = await loadByToken(req.params.token);
      assertCanChange(x);
      await cancelBooking(db, cfg, { org: x.org, bookingId: x.b.id, byCustomer: true, notify: true, ip: req.ip });
      return toManageDto(await loadByToken(req.params.token));
    },
  );

  r.get(
    "/bookings/:token/availability",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: { tags: ["public"], summary: "Free times to move a booking to, with the same staff member", params: Token, querystring: z.object({ date: z.iso.date() }), response: { 200: z.object({ slots: z.array(z.object({ start: z.date() })) }), 404: ErrorResponse } },
    },
    async (req) => {
      const x = await loadByToken(req.params.token);
      const asBooked = { ...x.fullService, durationMinutes: (x.b.endsAt.getTime() - x.b.startsAt.getTime()) / 60_000, bufferMinutes: (x.b.blockedUntil.getTime() - x.b.endsAt.getTime()) / 60_000 };
      const slots = await findSlots(db, x.org, asBooked, req.query.date, { staffId: x.b.staffId, excludeBookingId: x.b.id });
      return { slots: slots.filter((s) => s.start.getTime() !== x.b.startsAt.getTime()).map((s) => ({ start: s.start })) };
    },
  );

  r.post(
    "/bookings/:token/move",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: { tags: ["public"], summary: "Move a booking from the private link (until the cancellation deadline)", params: Token, body: z.object({ startsAt: z.coerce.date() }), response: { 200: ManageDto, 400: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse } },
    },
    async (req) => {
      const x = await loadByToken(req.params.token);
      assertCanChange(x);
      await moveBooking(db, cfg, { org: x.org, bookingId: x.b.id, startsAt: req.body.startsAt, byCustomer: true, enforceAvailability: true, notify: true, manageToken: req.params.token, ip: req.ip });
      return toManageDto(await loadByToken(req.params.token));
    },
  );
}
