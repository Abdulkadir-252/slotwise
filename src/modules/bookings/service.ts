import { and, eq, gt, inArray, lt, ne, sql } from "drizzle-orm";
import { DateTime } from "luxon";
import type { Config } from "../../config.js";
import { isOverlapViolation, type Db } from "../../db/client.js";
import {
  availabilityRules,
  bookings,
  customers,
  services,
  timeOff,
  users,
  type Booking,
  type Organization,
  type Service,
} from "../../db/schema.js";
import { audit } from "../../lib/audit.js";
import { hashToken, randomToken } from "../../lib/crypto.js";
import { badRequest, conflict, notFound } from "../../lib/errors.js";
import { buildIcs } from "../../lib/ics.js";
import { formatMoney } from "../../lib/money.js";
import { normalizeEmail } from "../../lib/strings.js";
import { enqueueEmail } from "../../email/outbox.js";
import { bookingCancelledTemplate, bookingConfirmedTemplate, bookingMovedTemplate, staffBookingMovedTemplate, staffNewBookingTemplate, type BookingEmailData } from "../../email/templates.js";
import { computeSlots, formatWhen, localDate, type Slot } from "../availability/slots.js";

const ACTIVE = ["confirmed", "completed", "no_show"] as const;

export async function upsertCustomer(db: Db, orgId: string, c: { email: string; name: string; phone?: string | null }) {
  const [row] = await db
    .insert(customers)
    .values({ orgId, email: normalizeEmail(c.email), name: c.name, phone: c.phone ?? null })
    .onConflictDoUpdate({
      target: [customers.orgId, customers.email],
      set: { name: c.name, phone: sql`coalesce(excluded.phone, ${customers.phone})`, erasedAt: null },
    })
    .returning();
  return row!;
}

/** Available start times for a service on one org-local day. */
export async function findSlots(
  db: Db,
  org: Organization,
  service: Service,
  date: string,
  opts: { staffId?: string; now?: Date; ignoreBookingRules?: boolean; /** When moving a booking, its own current time must not block the new one. */ excludeBookingId?: string } = {},
): Promise<Slot[]> {
  const staff = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.orgId, org.id), eq(users.isActive, true), eq(users.isBookable, true), opts.staffId ? eq(users.id, opts.staffId) : undefined));
  const staffIds = staff.map((s) => s.id);
  if (!staffIds.length) return [];

  const day = DateTime.fromISO(date, { zone: org.timezone });
  if (!day.isValid) throw badRequest("date must be YYYY-MM-DD");
  // Widen the window by a day on both sides to catch long bookings and buffers.
  const from = day.minus({ days: 1 }).toJSDate();
  const to = day.plus({ days: 2 }).toJSDate();

  const [rules, booked, off] = await Promise.all([
    db.select().from(availabilityRules).where(and(eq(availabilityRules.orgId, org.id), inArray(availabilityRules.staffId, staffIds))),
    db
      .select({ staffId: bookings.staffId, start: bookings.startsAt, end: bookings.blockedUntil })
      .from(bookings)
      .where(and(eq(bookings.orgId, org.id), inArray(bookings.staffId, staffIds), inArray(bookings.status, [...ACTIVE]), lt(bookings.startsAt, to), gt(bookings.blockedUntil, from), opts.excludeBookingId ? ne(bookings.id, opts.excludeBookingId) : undefined)),
    db
      .select({ staffId: timeOff.staffId, start: timeOff.startsAt, end: timeOff.endsAt })
      .from(timeOff)
      .where(and(eq(timeOff.orgId, org.id), inArray(timeOff.staffId, staffIds), lt(timeOff.startsAt, to), gt(timeOff.endsAt, from))),
  ]);

  const s = org.settings;
  return computeSlots({
    date,
    timezone: org.timezone,
    durationMinutes: service.durationMinutes,
    bufferMinutes: service.bufferMinutes,
    rules,
    busy: [...booked, ...off],
    now: opts.now ?? new Date(),
    minNoticeMinutes: opts.ignoreBookingRules ? -1e7 : s.minNoticeMinutes,
    maxAdvanceDays: opts.ignoreBookingRules ? 3650 : s.maxAdvanceDays,
  });
}

export interface CreateBookingInput {
  org: Organization;
  service: Service;
  startsAt: Date;
  staffId?: string;
  customer: { email: string; name: string; phone?: string | null };
  notes?: string;
  source: "online" | "staff";
  actorUserId?: string;
  ip?: string;
  /** Staff may book outside opening hours / notice rules; customers may not. */
  enforceAvailability: boolean;
  notifyCustomer: boolean;
}

export async function createBooking(db: Db, cfg: Config, input: CreateBookingInput): Promise<{ booking: Booking; manageToken: string }> {
  const { org, service } = input;
  if (!service.isActive) throw badRequest("This service is not available for booking");
  let staffId = input.staffId;

  if (input.enforceAvailability) {
    const slots = await findSlots(db, org, service, localDate(input.startsAt, org.timezone), { staffId });
    const slot = slots.find((x) => x.start.getTime() === input.startsAt.getTime());
    if (!slot) throw conflict("That time is no longer available. Please pick another slot.");
    staffId = staffId ?? slot.staffIds[0];
  }
  if (!staffId) throw badRequest("staffId is required");
  const [staff] = await db.select().from(users).where(and(eq(users.id, staffId), eq(users.orgId, org.id), eq(users.isActive, true)));
  if (!staff) throw badRequest("Unknown staff member");

  const endsAt = new Date(input.startsAt.getTime() + service.durationMinutes * 60_000);
  const blockedUntil = new Date(endsAt.getTime() + service.bufferMinutes * 60_000);
  const manageToken = randomToken();

  try {
    const booking = await db.transaction(async (tx) => {
      const customer = await upsertCustomer(tx, org.id, input.customer);
      const [b] = await tx
        .insert(bookings)
        .values({
          orgId: org.id,
          serviceId: service.id,
          staffId: staff.id,
          customerId: customer.id,
          startsAt: input.startsAt,
          endsAt,
          blockedUntil,
          priceCents: service.priceCents,
          notes: input.notes,
          source: input.source,
          manageTokenHash: hashToken(manageToken),
        })
        .returning();

      const data = emailData(cfg, org, service.name, staff.name, customer.name, b!, manageToken);
      if (input.notifyCustomer) {
        await enqueueEmail(tx, {
          orgId: org.id,
          to: customer.email,
          template: "booking_confirmed",
          email: bookingConfirmedTemplate(data),
          attachments: [icsAttachment(org, service.name, staff.name, b!, "REQUEST")],
        });
      }
      if (input.source === "online") {
        await enqueueEmail(tx, { orgId: org.id, to: staff.email, template: "staff_new_booking", email: staffNewBookingTemplate({ ...data, customerEmail: customer.email }) });
      }
      await audit(tx, {
        orgId: org.id,
        actorUserId: input.actorUserId,
        action: "booking.created",
        targetType: "booking",
        targetId: b!.id,
        ip: input.ip,
        metadata: { source: input.source, staffId: staff.id, serviceId: service.id },
      });
      return b!;
    });
    return { booking, manageToken };
  } catch (err) {
    // The exclusion constraint is the final word, even if two requests passed the slot check at once.
    if (isOverlapViolation(err)) throw conflict("That time is no longer available. Please pick another slot.");
    throw err;
  }
}

export interface MoveBookingInput {
  org: Organization;
  bookingId: string;
  startsAt: Date;
  /** Leave out to keep the same staff member. */
  staffId?: string;
  byCustomer: boolean;
  /** Staff may move a booking outside working hours; customers may not. */
  enforceAvailability: boolean;
  notify: boolean;
  /** Only known when the customer used their private link (we store a hash). */
  manageToken?: string;
  actorUserId?: string;
  ip?: string;
}

/** Move a confirmed booking to a new time (and optionally another staff member). Price and duration stay as booked. */
export async function moveBooking(db: Db, cfg: Config, p: MoveBookingInput): Promise<Booking> {
  const { org } = p;
  const [row] = await db
    .select({ b: bookings, service: services, customer: customers })
    .from(bookings)
    .innerJoin(services, eq(services.id, bookings.serviceId))
    .innerJoin(customers, eq(customers.id, bookings.customerId))
    .where(and(eq(bookings.id, p.bookingId), eq(bookings.orgId, org.id)));
  if (!row) throw notFound("Booking");
  if (row.b.status !== "confirmed") throw conflict(`Booking is already ${row.b.status}`);
  if (p.startsAt.getTime() <= Date.now()) throw badRequest("Pick a time in the future");

  const staffId = p.staffId ?? row.b.staffId;
  if (staffId === row.b.staffId && p.startsAt.getTime() === row.b.startsAt.getTime()) throw badRequest("The booking is already at that time");
  const [staff] = await db.select().from(users).where(and(eq(users.id, staffId), eq(users.orgId, org.id), eq(users.isActive, true)));
  if (!staff) throw badRequest("Unknown staff member");

  // Keep the length and buffer the customer booked, even if the service was edited since.
  const length = row.b.endsAt.getTime() - row.b.startsAt.getTime();
  const buffer = row.b.blockedUntil.getTime() - row.b.endsAt.getTime();
  if (p.enforceAvailability) {
    const asBooked = { ...row.service, durationMinutes: length / 60_000, bufferMinutes: buffer / 60_000 };
    const slots = await findSlots(db, org, asBooked, localDate(p.startsAt, org.timezone), { staffId, excludeBookingId: row.b.id, ignoreBookingRules: !p.byCustomer });
    if (!slots.some((s) => s.start.getTime() === p.startsAt.getTime())) throw conflict("That time is not available. Please pick another slot.");
  }

  const endsAt = new Date(p.startsAt.getTime() + length);
  try {
    return await db.transaction(async (tx) => {
      const [moved] = await tx
        .update(bookings)
        .set({ startsAt: p.startsAt, endsAt, blockedUntil: new Date(endsAt.getTime() + buffer), staffId, reminderSentAt: null })
        // Re-check the status: the booking may have been cancelled since it was read.
        .where(and(eq(bookings.id, row.b.id), eq(bookings.status, "confirmed")))
        .returning();
      if (!moved) throw conflict("Booking is no longer confirmed");
      const data = { ...emailData(cfg, org, row.service.name, staff.name, row.customer.name, moved, p.manageToken ?? null), previousWhen: formatWhen(row.b.startsAt, org.timezone) };
      if (p.notify && !row.customer.erasedAt) {
        await enqueueEmail(tx, {
          orgId: org.id,
          to: row.customer.email,
          template: "booking_moved",
          email: bookingMovedTemplate({ ...data, byCustomer: p.byCustomer }),
          attachments: [icsAttachment(org, row.service.name, staff.name, moved, "REQUEST")],
        });
      }
      if (p.byCustomer) await enqueueEmail(tx, { orgId: org.id, to: staff.email, template: "staff_booking_moved", email: staffBookingMovedTemplate(data) });
      await audit(tx, {
        orgId: org.id,
        actorUserId: p.actorUserId,
        action: p.byCustomer ? "booking.moved_by_customer" : "booking.moved",
        targetType: "booking",
        targetId: moved.id,
        ip: p.ip,
        metadata: { from: row.b.startsAt.toISOString(), to: moved.startsAt.toISOString(), staffId },
      });
      return moved;
    });
  } catch (err) {
    if (isOverlapViolation(err)) throw conflict("That time is not available. Please pick another slot.");
    throw err;
  }
}

export async function cancelBooking(
  db: Db,
  cfg: Config,
  p: { org: Organization; bookingId: string; byCustomer: boolean; notify: boolean; actorUserId?: string; ip?: string; reason?: string },
): Promise<Booking> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ b: bookings, service: services, staff: users, customer: customers })
      .from(bookings)
      .innerJoin(services, eq(services.id, bookings.serviceId))
      .innerJoin(users, eq(users.id, bookings.staffId))
      .innerJoin(customers, eq(customers.id, bookings.customerId))
      .where(and(eq(bookings.id, p.bookingId), eq(bookings.orgId, p.org.id)));
    if (!row) throw badRequest("Booking not found");
    if (row.b.status !== "confirmed") throw conflict(`Booking is already ${row.b.status}`);
    const [updated] = await tx.update(bookings).set({ status: "cancelled", cancelledAt: new Date() }).where(eq(bookings.id, row.b.id)).returning();
    if (p.notify && !row.customer.erasedAt) {
      await enqueueEmail(tx, {
        orgId: p.org.id,
        to: row.customer.email,
        template: "booking_cancelled",
        email: bookingCancelledTemplate({ ...emailData(cfg, p.org, row.service.name, row.staff.name, row.customer.name, row.b, null), byCustomer: p.byCustomer }),
        attachments: [icsAttachment(p.org, row.service.name, row.staff.name, row.b, "CANCEL")],
      });
    }
    await audit(tx, {
      orgId: p.org.id,
      actorUserId: p.actorUserId,
      action: p.byCustomer ? "booking.cancelled_by_customer" : "booking.cancelled",
      targetType: "booking",
      targetId: row.b.id,
      ip: p.ip,
      metadata: p.reason ? { reason: p.reason } : {},
    });
    return updated!;
  });
}

export function emailData(
  cfg: Config,
  org: Organization,
  serviceName: string,
  staffName: string,
  customerName: string,
  b: Booking,
  manageToken: string | null,
): BookingEmailData {
  return {
    orgName: org.name,
    customerName,
    serviceName,
    staffName,
    when: formatWhen(b.startsAt, org.timezone),
    price: formatMoney(b.priceCents, org.currency),
    manageLink: manageToken ? `${cfg.APP_URL}/book.html#manage=${manageToken}` : `${cfg.APP_URL}/book.html`,
    address: org.address,
  };
}

export function icsAttachment(org: Organization, serviceName: string, staffName: string, b: Booking, method: "REQUEST" | "CANCEL") {
  const ics = buildIcs({
    uid: `${b.id}@slotwise`,
    start: b.startsAt,
    end: b.endsAt,
    summary: `${serviceName} — ${org.name}`,
    description: `With ${staffName}`,
    location: org.address ?? undefined,
    organizerName: org.name,
    organizerEmail: "no-reply@slotwise.local",
    method,
    // Calendars ignore an update unless its sequence went up. Seconds since booking always does, however often it moves.
    sequence: Math.max(method === "CANCEL" ? 1 : 0, Math.floor((Date.now() - b.createdAt.getTime()) / 1000)),
  });
  return { filename: "appointment.ics", contentType: `text/calendar; charset=utf-8; method=${method}`, content: Buffer.from(ics).toString("base64") };
}
