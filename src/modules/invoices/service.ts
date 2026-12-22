import { and, asc, eq, sql } from "drizzle-orm";
import { DateTime } from "luxon";
import type { Db } from "../../db/client.js";
import { customers, invoiceLines, invoices, organizations, type Invoice, type Organization } from "../../db/schema.js";
import { audit } from "../../lib/audit.js";
import { conflict, notFound } from "../../lib/errors.js";
import { formatMoney, invoiceTotals, lineTotals, type LineInput } from "../../lib/money.js";
import { enqueueEmail } from "../../email/outbox.js";
import { invoiceIssuedTemplate, invoiceOverdueTemplate, invoicePaidTemplate, type InvoiceEmailData } from "../../email/templates.js";

export interface LineDraft extends LineInput {
  description: string;
}

export async function replaceLines(db: Db, invoiceId: string, lines: LineDraft[]) {
  await db.delete(invoiceLines).where(eq(invoiceLines.invoiceId, invoiceId));
  if (lines.length) {
    await db.insert(invoiceLines).values(
      lines.map((l, i) => ({ invoiceId, position: i + 1, description: l.description, quantity: l.quantity, unitPriceCents: l.unitPriceCents, taxRateBps: l.taxRateBps, ...lineTotals(l) })),
    );
  }
  const totals = invoiceTotals(lines);
  await db.update(invoices).set(totals).where(eq(invoices.id, invoiceId));
}

export async function createDraft(
  db: Db,
  p: { org: Organization; customerId: string; bookingId?: string | null; lines: LineDraft[]; notes?: string | null; actorUserId?: string; ip?: string },
): Promise<Invoice> {
  return db.transaction(async (tx) => {
    const [inv] = await tx
      .insert(invoices)
      .values({ orgId: p.org.id, customerId: p.customerId, bookingId: p.bookingId ?? null, currency: p.org.currency, notes: p.notes ?? null })
      .returning();
    await replaceLines(tx, inv!.id, p.lines);
    await audit(tx, { orgId: p.org.id, actorUserId: p.actorUserId, action: "invoice.draft_created", targetType: "invoice", targetId: inv!.id, ip: p.ip });
    const [fresh] = await tx.select().from(invoices).where(eq(invoices.id, inv!.id));
    return fresh!;
  });
}

export async function loadInvoice(db: Db, orgId: string, id: string) {
  const [row] = await db
    .select({ invoice: invoices, customer: customers })
    .from(invoices)
    .innerJoin(customers, eq(customers.id, invoices.customerId))
    .where(and(eq(invoices.id, id), eq(invoices.orgId, orgId)));
  if (!row) throw notFound("Invoice");
  const lines = await db.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, id)).orderBy(asc(invoiceLines.position));
  return { ...row, lines };
}

export function toEmailData(org: Organization, inv: Awaited<ReturnType<typeof loadInvoice>>): InvoiceEmailData {
  const money = (c: number) => formatMoney(c, inv.invoice.currency);
  return {
    org: { name: org.name, legalName: org.legalName, taxId: org.taxId, address: org.address },
    customerName: inv.invoice.billingName ?? inv.customer.name,
    number: inv.invoice.number ?? "DRAFT",
    issueDate: inv.invoice.issueDate ?? "—",
    dueDate: inv.invoice.dueDate ?? "—",
    lines: inv.lines.map((l) => ({
      description: l.description,
      quantity: String(Number(l.quantity)),
      unitPrice: money(l.unitPriceCents),
      taxRate: `${l.taxRateBps / 100}%`,
      net: money(l.netCents),
    })),
    subtotal: money(inv.invoice.subtotalCents),
    tax: money(inv.invoice.taxCents),
    total: money(inv.invoice.totalCents),
    notes: inv.invoice.notes,
  };
}

/** Issue a draft: assign the next gap-free number, freeze billing details and email the customer. */
export async function issueInvoice(db: Db, p: { org: Organization; invoiceId: string; actorUserId?: string; ip?: string; today?: string }) {
  return db.transaction(async (tx) => {
    const inv = await loadInvoice(tx, p.org.id, p.invoiceId);
    if (inv.invoice.status !== "draft") throw conflict(`Only drafts can be issued (this invoice is ${inv.invoice.status})`);
    if (!inv.lines.length) throw conflict("Add at least one line before issuing");
    if (inv.customer.erasedAt) throw conflict("This customer's data was erased");

    // Row-locking UPDATE ... RETURNING gives a gap-free, race-free sequence per organisation.
    const [{ seq, prefix }] = (await tx
      .update(organizations)
      .set({ invoiceSeq: sql`${organizations.invoiceSeq} + 1` })
      .where(eq(organizations.id, p.org.id))
      .returning({ seq: organizations.invoiceSeq, prefix: organizations.invoicePrefix })) as [{ seq: number; prefix: string }];
    const today = p.today ?? DateTime.now().setZone(p.org.timezone).toISODate()!;
    const year = today.slice(0, 4);
    const number = `${prefix}-${year}-${String(seq).padStart(4, "0")}`;
    const dueDate = DateTime.fromISO(today).plus({ days: p.org.settings.paymentTermsDays }).toISODate()!;

    await tx
      .update(invoices)
      .set({ status: "issued", number, issueDate: today, dueDate, billingName: inv.customer.name, billingEmail: inv.customer.email })
      .where(eq(invoices.id, inv.invoice.id));
    const issued = await loadInvoice(tx, p.org.id, inv.invoice.id);
    await enqueueEmail(tx, { orgId: p.org.id, to: inv.customer.email, template: "invoice_issued", email: invoiceIssuedTemplate(toEmailData(p.org, issued)) });
    await audit(tx, { orgId: p.org.id, actorUserId: p.actorUserId, action: "invoice.issued", targetType: "invoice", targetId: inv.invoice.id, ip: p.ip, metadata: { number, totalCents: inv.invoice.totalCents } });
    return issued;
  });
}

export async function markPaid(db: Db, p: { org: Organization; invoiceId: string; reference?: string; actorUserId?: string; ip?: string }) {
  return db.transaction(async (tx) => {
    const inv = await loadInvoice(tx, p.org.id, p.invoiceId);
    if (inv.invoice.status !== "issued") throw conflict(`Only issued invoices can be marked paid (this invoice is ${inv.invoice.status})`);
    await tx.update(invoices).set({ status: "paid", paidAt: new Date(), paymentReference: p.reference ?? null }).where(eq(invoices.id, inv.invoice.id));
    const paid = await loadInvoice(tx, p.org.id, inv.invoice.id);
    await enqueueEmail(tx, { orgId: p.org.id, to: paid.invoice.billingEmail ?? paid.customer.email, template: "invoice_paid", email: invoicePaidTemplate(toEmailData(p.org, paid)) });
    await audit(tx, { orgId: p.org.id, actorUserId: p.actorUserId, action: "invoice.paid", targetType: "invoice", targetId: inv.invoice.id, ip: p.ip });
    return paid;
  });
}

export async function voidInvoice(db: Db, p: { org: Organization; invoiceId: string; actorUserId?: string; ip?: string }) {
  const inv = await loadInvoice(db, p.org.id, p.invoiceId);
  if (inv.invoice.status === "paid" || inv.invoice.status === "void") throw conflict(`A ${inv.invoice.status} invoice cannot be voided; issue a credit note instead`);
  if (inv.invoice.status === "draft") {
    // Drafts have no number and no legal weight: delete them outright.
    await db.delete(invoices).where(eq(invoices.id, inv.invoice.id));
  } else {
    // Issued invoices keep their number (no gaps in the sequence) and are marked void.
    await db.update(invoices).set({ status: "void" }).where(eq(invoices.id, inv.invoice.id));
  }
  await audit(db, { orgId: p.org.id, actorUserId: p.actorUserId, action: inv.invoice.status === "draft" ? "invoice.draft_deleted" : "invoice.voided", targetType: "invoice", targetId: inv.invoice.id, ip: p.ip });
}

export async function sendOverdueReminder(db: Db, org: Organization, invoiceId: string, now = new Date()) {
  const inv = await loadInvoice(db, org.id, invoiceId);
  await db.transaction(async (tx) => {
    await enqueueEmail(tx, { orgId: org.id, to: inv.invoice.billingEmail ?? inv.customer.email, template: "invoice_overdue", email: invoiceOverdueTemplate(toEmailData(org, inv)) });
    await tx.update(invoices).set({ lastReminderAt: now }).where(eq(invoices.id, invoiceId));
  });
}
