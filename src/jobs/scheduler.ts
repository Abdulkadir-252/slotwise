import { and, eq, gt, isNull, lt, lte, or } from "drizzle-orm";
import { DateTime } from "luxon";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { bookings, customers, emailOutbox, invoices, organizations, services, users } from "../db/schema.js";
import { audit } from "../lib/audit.js";
import { enqueueEmail } from "../email/outbox.js";
import { bookingReminderTemplate } from "../email/templates.js";
import { emailData } from "../modules/bookings/service.js";
import { sendOverdueReminder } from "../modules/invoices/service.js";

/**
 * Periodic work, safe to run from several instances or a cron job:
 *  - appointment reminders ~24 h ahead (claimed atomically, so each is sent once)
 *  - weekly reminders for overdue invoices
 *  - retention: delete customers with no bookings/invoices activity past the org's retention period
 */
export async function runScheduledJobs(db: Db, cfg: Config, now = new Date()) {
  const result = { reminders: 0, overdueReminders: 0, customersPurged: 0, emailsPurged: 0 };

  // ── appointment reminders ──
  const horizon = new Date(now.getTime() + 24 * 3_600_000);
  const claimed = await db
    .update(bookings)
    .set({ reminderSentAt: now })
    .where(and(eq(bookings.status, "confirmed"), isNull(bookings.reminderSentAt), gt(bookings.startsAt, now), lte(bookings.startsAt, horizon)))
    .returning({ id: bookings.id });
  for (const { id } of claimed) {
    const [row] = await db
      .select({ b: bookings, org: organizations, service: services.name, staff: users.name, customer: customers })
      .from(bookings)
      .innerJoin(organizations, eq(organizations.id, bookings.orgId))
      .innerJoin(services, eq(services.id, bookings.serviceId))
      .innerJoin(users, eq(users.id, bookings.staffId))
      .innerJoin(customers, eq(customers.id, bookings.customerId))
      .where(eq(bookings.id, id));
    if (!row || row.customer.erasedAt) continue;
    await enqueueEmail(db, {
      orgId: row.org.id,
      to: row.customer.email,
      template: "booking_reminder",
      email: bookingReminderTemplate(emailData(cfg, row.org, row.service, row.staff, row.customer.name, row.b, null)),
    });
    result.reminders++;
  }

  // ── overdue invoices (at most one reminder per 7 days) ──
  const orgs = await db.select().from(organizations);
  for (const org of orgs) {
    const today = DateTime.fromJSDate(now, { zone: org.timezone }).toISODate()!;
    const overdue = await db
      .select({ id: invoices.id })
      .from(invoices)
      .where(
        and(
          eq(invoices.orgId, org.id),
          eq(invoices.status, "issued"),
          lt(invoices.dueDate, today),
          or(isNull(invoices.lastReminderAt), lt(invoices.lastReminderAt, new Date(now.getTime() - 7 * 86_400_000))),
        ),
      );
    for (const inv of overdue) {
      await sendOverdueReminder(db, org, inv.id, now);
      result.overdueReminders++;
    }

    // ── retention ──
    const days = org.settings.retentionDays;
    if (days > 0) {
      const cutoff = new Date(now.getTime() - days * 86_400_000);
      let purged = 0;
      const stale = await db.select({ id: customers.id }).from(customers).where(and(eq(customers.orgId, org.id), lt(customers.createdAt, cutoff)));
      for (const c of stale) {
        const recent = await db.$count(bookings, and(eq(bookings.customerId, c.id), gt(bookings.startsAt, cutoff)));
        const hasInvoices = await db.$count(invoices, eq(invoices.customerId, c.id));
        // Customers with invoices are legal records: never purged automatically.
        if (recent === 0 && hasInvoices === 0) {
          await db.delete(customers).where(eq(customers.id, c.id));
          purged++;
        }
      }
      result.customersPurged += purged;
      if (purged) await audit(db, { orgId: org.id, action: "retention.customers_purged", metadata: { count: purged, retentionDays: days } });
    }
  }

  const purged = await db
    .delete(emailOutbox)
    .where(and(eq(emailOutbox.status, "sent"), lt(emailOutbox.createdAt, new Date(now.getTime() - 30 * 86_400_000))))
    .returning({ id: emailOutbox.id });
  result.emailsPurged = purged.length;
  return result;
}
