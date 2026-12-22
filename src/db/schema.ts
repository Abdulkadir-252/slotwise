import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const roleEnum = pgEnum("role", ["owner", "admin", "staff"]);
export const tokenPurposeEnum = pgEnum("token_purpose", ["password_reset", "email_verify", "invite"]);
export const outboxStatusEnum = pgEnum("outbox_status", ["pending", "sent", "failed"]);
export const bookingStatusEnum = pgEnum("booking_status", ["confirmed", "cancelled", "completed", "no_show"]);
export const invoiceStatusEnum = pgEnum("invoice_status", ["draft", "issued", "paid", "void"]);

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const tstz = (name: string) => timestamp(name, { withTimezone: true });

export type OrgSettings = {
  /** Customers can't book closer to now than this. */
  minNoticeMinutes: number;
  /** How far ahead customers can book. */
  maxAdvanceDays: number;
  /** Customers can cancel online up to this many hours before the start. */
  cancellationHours: number;
  /** Days after issue that an invoice is due. */
  paymentTermsDays: number;
  /** Delete customers with no activity after this many days. 0 = keep. */
  retentionDays: number;
};

export const organizations = pgTable("organizations", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  timezone: text("timezone").notNull().default("Europe/Istanbul"),
  currency: text("currency").notNull().default("TRY"),
  /** Default VAT / KDV rate in basis points (20% = 2000). */
  taxRateBps: integer("tax_rate_bps").notNull().default(2000),
  legalName: text("legal_name"),
  taxId: text("tax_id"),
  address: text("address"),
  invoicePrefix: text("invoice_prefix").notNull().default("INV"),
  invoiceSeq: integer("invoice_seq").notNull().default(0),
  settings: jsonb("settings")
    .$type<OrgSettings>()
    .notNull()
    .default(sql`'{"minNoticeMinutes": 60, "maxAdvanceDays": 60, "cancellationHours": 24, "paymentTermsDays": 14, "retentionDays": 0}'::jsonb`),
  createdAt: createdAt(),
});

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    name: text("name").notNull(),
    passwordHash: text("password_hash"),
    role: roleEnum("role").notNull().default("staff"),
    /** Bookable staff appear on the public booking page. */
    isBookable: boolean("is_bookable").notNull().default(true),
    isActive: boolean("is_active").notNull().default(true),
    emailVerifiedAt: tstz("email_verified_at"),
    failedLogins: integer("failed_logins").notNull().default(0),
    lockedUntil: tstz("locked_until"),
    lastLoginAt: tstz("last_login_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("users_email_uq").on(t.email), index("users_org_idx").on(t.orgId)],
);

export const refreshTokens = pgTable(
  "refresh_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    familyId: uuid("family_id").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    revokedAt: tstz("revoked_at"),
    replacedById: uuid("replaced_by_id"),
    userAgent: text("user_agent"),
    ip: text("ip"),
    createdAt: createdAt(),
  },
  (t) => [index("refresh_family_idx").on(t.familyId)],
);

export const oneTimeTokens = pgTable("one_time_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  purpose: tokenPurposeEnum("purpose").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: tstz("expires_at").notNull(),
  usedAt: tstz("used_at"),
  createdAt: createdAt(),
});

export const services = pgTable(
  "services",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    durationMinutes: integer("duration_minutes").notNull(),
    /** Gap kept free after each appointment (cleaning, notes…). */
    bufferMinutes: integer("buffer_minutes").notNull().default(0),
    priceCents: integer("price_cents").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    index("services_org_idx").on(t.orgId),
    check("services_duration_ck", sql`${t.durationMinutes} between 5 and 720`),
    check("services_price_ck", sql`${t.priceCents} >= 0`),
  ],
);

/** Weekly opening hours per staff member, in the organisation's time zone. */
export const availabilityRules = pgTable(
  "availability_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    staffId: uuid("staff_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** ISO weekday: 1 = Monday … 7 = Sunday */
    weekday: smallint("weekday").notNull(),
    startMinute: smallint("start_minute").notNull(),
    endMinute: smallint("end_minute").notNull(),
  },
  (t) => [
    index("availability_staff_idx").on(t.staffId),
    check("availability_weekday_ck", sql`${t.weekday} between 1 and 7`),
    check("availability_range_ck", sql`${t.startMinute} >= 0 and ${t.endMinute} <= 1440 and ${t.startMinute} < ${t.endMinute}`),
  ],
);

export const timeOff = pgTable(
  "time_off",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    staffId: uuid("staff_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    startsAt: tstz("starts_at").notNull(),
    endsAt: tstz("ends_at").notNull(),
    reason: text("reason"),
  },
  (t) => [index("time_off_staff_idx").on(t.staffId), check("time_off_range_ck", sql`${t.startsAt} < ${t.endsAt}`)],
);

export const customers = pgTable(
  "customers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    name: text("name").notNull(),
    phone: text("phone"),
    marketingConsent: boolean("marketing_consent").notNull().default(false),
    erasedAt: tstz("erased_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("customers_org_email_uq").on(t.orgId, t.email)],
);

/**
 * The migration adds an exclusion constraint so two non-cancelled bookings
 * for the same staff member can never overlap, even under concurrent requests:
 *   EXCLUDE USING gist (staff_id WITH =, tstzrange(starts_at, blocked_until) WITH &&) WHERE (status <> 'cancelled')
 */
export const bookings = pgTable(
  "bookings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => services.id, { onDelete: "restrict" }),
    staffId: uuid("staff_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    startsAt: tstz("starts_at").notNull(),
    endsAt: tstz("ends_at").notNull(),
    /** endsAt + the service buffer: the span that must not overlap. */
    blockedUntil: tstz("blocked_until").notNull(),
    status: bookingStatusEnum("status").notNull().default("confirmed"),
    priceCents: integer("price_cents").notNull(),
    notes: text("notes"),
    source: text("source").notNull().default("staff"),
    manageTokenHash: text("manage_token_hash").notNull(),
    reminderSentAt: tstz("reminder_sent_at"),
    cancelledAt: tstz("cancelled_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("bookings_org_start_idx").on(t.orgId, t.startsAt),
    index("bookings_customer_idx").on(t.customerId),
    uniqueIndex("bookings_manage_token_uq").on(t.manageTokenHash),
    check("bookings_range_ck", sql`${t.startsAt} < ${t.endsAt} and ${t.endsAt} <= ${t.blockedUntil}`),
  ],
);

export const invoices = pgTable(
  "invoices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Assigned when the invoice is issued, from a gap-free per-organisation sequence. */
    number: text("number"),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    bookingId: uuid("booking_id").references(() => bookings.id, { onDelete: "set null" }),
    /** Billing details are snapshotted when the invoice is issued: issued invoices are legal records. */
    billingName: text("billing_name"),
    billingEmail: text("billing_email"),
    status: invoiceStatusEnum("status").notNull().default("draft"),
    currency: text("currency").notNull(),
    issueDate: date("issue_date"),
    dueDate: date("due_date"),
    subtotalCents: integer("subtotal_cents").notNull().default(0),
    taxCents: integer("tax_cents").notNull().default(0),
    totalCents: integer("total_cents").notNull().default(0),
    notes: text("notes"),
    paidAt: tstz("paid_at"),
    paymentReference: text("payment_reference"),
    lastReminderAt: tstz("last_reminder_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("invoices_org_number_uq").on(t.orgId, t.number), index("invoices_org_status_idx").on(t.orgId, t.status)],
);

export const invoiceLines = pgTable(
  "invoice_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    position: smallint("position").notNull(),
    description: text("description").notNull(),
    quantity: numeric("quantity", { precision: 10, scale: 3, mode: "number" }).notNull(),
    unitPriceCents: integer("unit_price_cents").notNull(),
    taxRateBps: integer("tax_rate_bps").notNull(),
    netCents: integer("net_cents").notNull(),
    taxCents: integer("tax_cents").notNull(),
  },
  (t) => [index("invoice_lines_invoice_idx").on(t.invoiceId)],
);

export type EmailAttachment = { filename: string; contentType: string; content: string /* base64 */ };

export const emailOutbox = pgTable(
  "email_outbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").references(() => organizations.id, { onDelete: "cascade" }),
    to: text("to_address").notNull(),
    subject: text("subject").notNull(),
    html: text("html").notNull(),
    text: text("text").notNull(),
    template: text("template").notNull(),
    headers: jsonb("headers").$type<Record<string, string>>().notNull().default({}),
    attachments: jsonb("attachments").$type<EmailAttachment[]>().notNull().default([]),
    status: outboxStatusEnum("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    nextAttemptAt: tstz("next_attempt_at").notNull().defaultNow(),
    sentAt: tstz("sent_at"),
    providerMessageId: text("provider_message_id"),
    createdAt: createdAt(),
  },
  (t) => [index("outbox_status_idx").on(t.status, t.nextAttemptAt)],
);

export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").references(() => organizations.id, { onDelete: "cascade" }),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    ip: text("ip"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("audit_org_created_idx").on(t.orgId, t.createdAt)],
);

export type User = typeof users.$inferSelect;
export type Organization = typeof organizations.$inferSelect;
export type Booking = typeof bookings.$inferSelect;
export type Service = typeof services.$inferSelect;
export type Invoice = typeof invoices.$inferSelect;
export type Role = (typeof roleEnum.enumValues)[number];
