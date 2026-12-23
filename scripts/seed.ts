/**
 * Seeds a demo business so you can click around immediately.
 *   npm run seed   → owner: demo@slotwise.local / demo-password-123
 */
import { and, eq, gte, lt } from "drizzle-orm";
import { DateTime } from "luxon";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { availabilityRules, bookings, emailOutbox, organizations, services, users } from "../src/db/schema.js";
import { hashPassword } from "../src/lib/password.js";
import { createBooking, upsertCustomer } from "../src/modules/bookings/service.js";
import { createDraft, issueInvoice, markPaid } from "../src/modules/invoices/service.js";

const cfg = loadConfig({ JWT_SECRET: "seed-only-secret-seed-only-secret-0", ...process.env });
const database = createDatabase(cfg.DATABASE_URL);
await database.migrate();
const db = database.db;

const TZ = "Europe/Istanbul";
type Org = typeof organizations.$inferSelect;
type User = typeof users.$inferSelect;

/** Example appointments for this week and early next week, so the demo calendar is never empty. */
async function fillWeek(org: Org, owner: User, staff: User) {
  const monday = DateTime.now().setZone(TZ).startOf("week");
  const at = (day: number, hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    return monday.plus({ days: day }).set({ hour: h, minute: m }).toJSDate();
  };
  const people = [
    ["Ayşe Kaya", "ayse.kaya@example.com"],
    ["James Miller", "j.miller@example.com"],
    ["Selin Aksoy", "selin@example.com"],
    ["Mert Şahin", "mert@example.com"],
    ["Lena Fischer", "lena@example.com"],
    ["Emre Koç", "emre@example.com"],
    ["Zeynep Arslan", "zeynep@example.com"],
  ] as const;
  const plan: Array<[day: number, time: string, service: string, who: User, person: number, source: "online" | "staff", outcome?: "no_show" | "cancelled"]> = [
    [0, "09:00", "Physiotherapy session", owner, 0, "online"],
    [0, "11:00", "Sports massage", owner, 1, "staff"],
    [1, "10:00", "Sports massage", staff, 2, "online"],
    [1, "14:30", "Free consultation", owner, 3, "online", "no_show"],
    [2, "09:30", "Physiotherapy session", owner, 4, "online"],
    [2, "13:00", "Sports massage", staff, 5, "online"],
    [3, "10:00", "Physiotherapy session", owner, 6, "staff"],
    [3, "16:00", "Sports massage", staff, 0, "online", "cancelled"],
    [4, "09:00", "Sports massage", owner, 1, "online"],
    [4, "12:00", "Physiotherapy session", staff, 2, "online"],
    [5, "11:00", "Sports massage", staff, 3, "online"],
    [7, "10:00", "Physiotherapy session", owner, 4, "online"],
    [8, "15:00", "Sports massage", staff, 5, "online"],
  ];
  const available = await db.select().from(services).where(and(eq(services.orgId, org.id), eq(services.isActive, true)));
  const now = new Date();
  for (const [day, time, serviceName, who, person, source, outcome] of plan) {
    const service = available.find((s) => s.name === serviceName);
    if (!service || !who.isActive) continue; // a visitor retired it; leave their change alone
    const [name, mail] = people[person]!;
    try {
      const { booking } = await createBooking(db, cfg, {
        org,
        service,
        staffId: who.id,
        startsAt: at(day, time),
        customer: { name, email: mail, phone: "+90 555 000 00 00" },
        source,
        enforceAvailability: false,
        notifyCustomer: false,
      });
      if (outcome === "cancelled") await db.update(bookings).set({ status: "cancelled", cancelledAt: now }).where(eq(bookings.id, booking.id));
      else if (booking.startsAt < now) await db.update(bookings).set({ status: outcome ?? "completed" }).where(eq(bookings.id, booking.id));
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode !== 409) throw err; // a visitor already booked that time
    }
  }
  // These are examples: don't email the made-up staff about them.
  await db.delete(emailOutbox).where(and(eq(emailOutbox.orgId, org.id), eq(emailOutbox.template, "staff_new_booking"), gte(emailOutbox.createdAt, now)));
}

/** The demo is seeded once, but weeks pass: top the calendar up when this week has nothing in it. Nothing is removed. */
async function refreshDemo(owner: User) {
  const monday = DateTime.now().setZone(TZ).startOf("week");
  const [thisWeek] = await db.select({ id: bookings.id }).from(bookings).where(and(eq(bookings.orgId, owner.orgId), gte(bookings.startsAt, monday.toJSDate()), lt(bookings.startsAt, monday.plus({ days: 7 }).toJSDate()))).limit(1);
  if (thisWeek) return;
  const [org] = await db.select().from(organizations).where(eq(organizations.id, owner.orgId));
  const [staff] = await db.select().from(users).where(eq(users.email, "can@slotwise.local"));
  await fillWeek(org!, owner, staff ?? owner);
  console.log("Added example appointments for this week.");
}

const email = "demo@slotwise.local";
const [existing] = await db.select().from(users).where(eq(users.email, email));
if (existing) {
  await refreshDemo(existing);
  console.log("Demo data already present. Sign in as demo@slotwise.local / demo-password-123");
  await database.close();
  process.exit(0);
}

const passwordHash = await hashPassword("demo-password-123");
const [org] = await db
  .insert(organizations)
  .values({
    name: "Çankaya Physio & Massage",
    slug: "cankaya-physio",
    timezone: TZ,
    currency: "TRY",
    taxRateBps: 2000,
    legalName: "Çankaya Fizyoterapi Ltd. Şti.",
    taxId: "1234567890",
    address: "Tunalı Hilmi Cd. 12, Çankaya, Ankara",
    invoicePrefix: "CPM",
  })
  .returning();
const [owner] = await db.insert(users).values({ orgId: org!.id, email, name: "Elif Demir", role: "owner", passwordHash, emailVerifiedAt: new Date() }).returning();
const [staff] = await db
  .insert(users)
  .values({ orgId: org!.id, email: "can@slotwise.local", name: "Can Yılmaz", role: "staff", passwordHash, emailVerifiedAt: new Date() })
  .returning();

await db
  .insert(services)
  .values([
    { orgId: org!.id, name: "Sports massage", description: "Deep-tissue massage for recovery.", durationMinutes: 60, bufferMinutes: 15, priceCents: 120_000 },
    { orgId: org!.id, name: "Physiotherapy session", description: "Assessment and treatment plan.", durationMinutes: 45, bufferMinutes: 15, priceCents: 150_000 },
    { orgId: org!.id, name: "Free consultation", description: "A short call to find the right treatment.", durationMinutes: 30, bufferMinutes: 0, priceCents: 0 },
  ]);

for (const u of [owner!, staff!]) {
  const days = u.id === owner!.id ? [1, 2, 3, 4, 5] : [2, 3, 4, 5, 6];
  await db.insert(availabilityRules).values(days.map((weekday) => ({ orgId: org!.id, staffId: u.id, weekday, startMinute: 9 * 60, endMinute: 18 * 60 })));
}

await fillWeek(org!, owner!, staff!);

// Invoices: one paid, one issued, one draft.
const lines = (desc: string, cents: number, qty = 1) => [{ description: desc, quantity: qty, unitPriceCents: cents, taxRateBps: org!.taxRateBps }];
const c1 = await upsertCustomer(db, org!.id, { name: "Ayşe Kaya", email: "ayse.kaya@example.com" });
const c2 = await upsertCustomer(db, org!.id, { name: "James Miller", email: "j.miller@example.com" });
const c3 = await upsertCustomer(db, org!.id, { name: "Selin Aksoy", email: "selin@example.com" });
const i1 = await createDraft(db, { org: org!, customerId: c1.id, lines: lines("Physiotherapy session", 150_000, 3), notes: "Package of 3 sessions." });
await issueInvoice(db, { org: org!, invoiceId: i1.id });
await markPaid(db, { org: org!, invoiceId: i1.id, reference: "EFT-20391" });
const i2 = await createDraft(db, { org: org!, customerId: c2.id, lines: [...lines("Sports massage", 120_000), ...lines("Kinesio taping", 25_000)] });
await issueInvoice(db, { org: org!, invoiceId: i2.id });
await createDraft(db, { org: org!, customerId: c3.id, lines: lines("Sports massage", 120_000, 2) });

// Demo data must not email the example.com addresses above.
await db.delete(emailOutbox);
console.log(`Seeded "${org!.name}". Sign in as demo@slotwise.local / demo-password-123 — booking page: /book.html#cankaya-physio`);
await database.close();
