/**
 * Seeds a demo business so you can click around immediately.
 *   npm run seed   → owner: demo@slotwise.local / demo-password-123
 */
import { eq } from "drizzle-orm";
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

const email = "demo@slotwise.local";
const [existing] = await db.select().from(users).where(eq(users.email, email));
if (existing) {
  console.log("Demo data already present. Sign in as demo@slotwise.local / demo-password-123");
  await database.close();
  process.exit(0);
}

const TZ = "Europe/Istanbul";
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

const svc = await db
  .insert(services)
  .values([
    { orgId: org!.id, name: "Sports massage", description: "Deep-tissue massage for recovery.", durationMinutes: 60, bufferMinutes: 15, priceCents: 120_000 },
    { orgId: org!.id, name: "Physiotherapy session", description: "Assessment and treatment plan.", durationMinutes: 45, bufferMinutes: 15, priceCents: 150_000 },
    { orgId: org!.id, name: "Free consultation", description: "A short call to find the right treatment.", durationMinutes: 30, bufferMinutes: 0, priceCents: 0 },
  ])
  .returning();
const [massage, physio, consult] = svc as [typeof svc[0], typeof svc[0], typeof svc[0]];

for (const u of [owner!, staff!]) {
  const days = u.id === owner!.id ? [1, 2, 3, 4, 5] : [2, 3, 4, 5, 6];
  await db.insert(availabilityRules).values(days.map((weekday) => ({ orgId: org!.id, staffId: u.id, weekday, startMinute: 9 * 60, endMinute: 18 * 60 })));
}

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
const plan: Array<[number, string, typeof massage, "owner" | "staff", number, "online" | "staff"]> = [
  [0, "09:00", physio, "owner", 0, "online"],
  [0, "11:00", massage, "owner", 1, "staff"],
  [1, "10:00", massage, "staff", 2, "online"],
  [1, "14:30", consult, "owner", 3, "online"],
  [2, "09:30", physio, "owner", 4, "online"],
  [2, "13:00", massage, "staff", 5, "online"],
  [3, "10:00", physio, "owner", 6, "staff"],
  [3, "16:00", massage, "staff", 0, "online"],
  [4, "09:00", massage, "owner", 1, "online"],
  [4, "12:00", physio, "staff", 2, "online"],
  [5, "11:00", massage, "staff", 3, "online"],
  [7, "10:00", physio, "owner", 4, "online"],
  [8, "15:00", massage, "staff", 5, "online"],
];
const created = [];
for (const [day, time, service, who, person, source] of plan) {
  const [name, mail] = people[person]!;
  const { booking } = await createBooking(db, cfg, {
    org: org!,
    service,
    staffId: who === "owner" ? owner!.id : staff!.id,
    startsAt: at(day, time),
    customer: { name, email: mail, phone: "+90 555 000 00 00" },
    source,
    enforceAvailability: false,
    notifyCustomer: false,
  });
  created.push(booking);
}
// Past appointments get an outcome; one customer cancelled.
const now = new Date();
for (const [i, b] of created.entries()) {
  if (b.startsAt < now) await db.update(bookings).set({ status: i === 3 ? "no_show" : "completed" }).where(eq(bookings.id, b.id));
}
await db.update(bookings).set({ status: "cancelled", cancelledAt: now }).where(eq(bookings.id, created[7]!.id));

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
