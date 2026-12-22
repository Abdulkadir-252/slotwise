import { and, desc, eq, type SQL } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { customers, invoices, organizations } from "../../db/schema.js";
import { audit } from "../../lib/audit.js";
import { conflict } from "../../lib/errors.js";
import { ErrorResponse, IdParams, PageMeta, Pagination, bearer } from "../common.js";
import { upsertCustomer } from "../bookings/service.js";
import { createDraft, issueInvoice, loadInvoice, markPaid, replaceLines, voidInvoice } from "./service.js";

const Status = z.enum(["draft", "issued", "paid", "void"]);
const LineBody = z.object({
  description: z.string().trim().min(1).max(200),
  quantity: z.number().positive().max(100_000).multipleOf(0.001),
  unitPriceCents: z.number().int().min(0).max(100_000_000),
  taxRateBps: z.number().int().min(0).max(10_000).optional(),
});

const InvoiceDto = z.object({
  id: z.uuid(),
  number: z.string().nullable(),
  status: Status,
  currency: z.string(),
  issueDate: z.string().nullable(),
  dueDate: z.string().nullable(),
  subtotalCents: z.number(),
  taxCents: z.number(),
  totalCents: z.number(),
  notes: z.string().nullable(),
  paidAt: z.date().nullable(),
  paymentReference: z.string().nullable(),
  bookingId: z.uuid().nullable(),
  customer: z.object({ id: z.uuid(), name: z.string(), email: z.string() }),
  lines: z.array(z.object({ description: z.string(), quantity: z.number(), unitPriceCents: z.number(), taxRateBps: z.number(), netCents: z.number(), taxCents: z.number() })),
  createdAt: z.date(),
});

type Loaded = Awaited<ReturnType<typeof loadInvoice>>;
const toDto = ({ invoice: i, customer: c, lines }: Loaded): z.infer<typeof InvoiceDto> => ({
  id: i.id,
  number: i.number,
  status: i.status,
  currency: i.currency,
  issueDate: i.issueDate,
  dueDate: i.dueDate,
  subtotalCents: i.subtotalCents,
  taxCents: i.taxCents,
  totalCents: i.totalCents,
  notes: i.notes,
  paidAt: i.paidAt,
  paymentReference: i.paymentReference,
  bookingId: i.bookingId,
  customer: { id: c.id, name: i.billingName ?? c.name, email: i.billingEmail ?? c.email },
  lines: lines.map((l) => ({ description: l.description, quantity: Number(l.quantity), unitPriceCents: l.unitPriceCents, taxRateBps: l.taxRateBps, netCents: l.netCents, taxCents: l.taxCents })),
  createdAt: i.createdAt,
});

export async function invoiceRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { db } = app.deps;
  app.addHook("onRequest", app.authenticate);
  // Money operations are restricted to owners and admins.
  app.addHook("onRequest", app.requireRole("owner", "admin"));
  const loadOrg = async (orgId: string) => (await db.select().from(organizations).where(eq(organizations.id, orgId)))[0]!;

  r.get(
    "",
    {
      schema: {
        tags: ["invoices"],
        summary: "List invoices (admin)",
        security: bearer,
        querystring: Pagination.extend({ status: Status.optional() }),
        response: { 200: z.object({ data: z.array(InvoiceDto.omit({ lines: true })), meta: PageMeta }) },
      },
    },
    async (req) => {
      const { page, pageSize, status } = req.query;
      const where: SQL[] = [eq(invoices.orgId, req.auth.orgId)];
      if (status) where.push(eq(invoices.status, status));
      const rows = await db
        .select({ invoice: invoices, customer: customers })
        .from(invoices)
        .innerJoin(customers, eq(customers.id, invoices.customerId))
        .where(and(...where))
        .orderBy(desc(invoices.createdAt))
        .limit(pageSize)
        .offset((page - 1) * pageSize);
      const total = (await db.$count(invoices, and(...where))) as number;
      return { data: rows.map((x) => { const { lines: _l, ...rest } = toDto({ ...x, lines: [] }); return rest; }), meta: { page, pageSize, total } };
    },
  );

  r.post(
    "",
    {
      schema: {
        tags: ["invoices"],
        summary: "Create a draft invoice (admin). Lines without taxRateBps use the organisation's default VAT rate.",
        security: bearer,
        body: z.object({
          customer: z.object({ email: z.email().max(254), name: z.string().trim().min(1).max(120) }),
          lines: z.array(LineBody).min(1).max(100),
          notes: z.string().trim().max(1000).optional(),
        }),
        response: { 201: InvoiceDto },
      },
    },
    async (req, reply) => {
      const org = await loadOrg(req.auth.orgId);
      const customer = await upsertCustomer(db, org.id, req.body.customer);
      const inv = await createDraft(db, {
        org,
        customerId: customer.id,
        lines: req.body.lines.map((l) => ({ ...l, taxRateBps: l.taxRateBps ?? org.taxRateBps })),
        notes: req.body.notes,
        actorUserId: req.auth.id,
        ip: req.ip,
      });
      return reply.code(201).send(toDto(await loadInvoice(db, org.id, inv.id)));
    },
  );

  r.get("/:id", { schema: { tags: ["invoices"], summary: "Get an invoice with its lines", security: bearer, params: IdParams, response: { 200: InvoiceDto, 404: ErrorResponse } } }, async (req) =>
    toDto(await loadInvoice(db, req.auth.orgId, req.params.id)),
  );

  r.patch(
    "/:id",
    {
      schema: {
        tags: ["invoices"],
        summary: "Edit a draft's lines or notes. Issued invoices are immutable.",
        security: bearer,
        params: IdParams,
        body: z.object({ lines: z.array(LineBody).min(1).max(100).optional(), notes: z.string().trim().max(1000).nullable().optional() }),
        response: { 200: InvoiceDto, 409: ErrorResponse },
      },
    },
    async (req) => {
      const org = await loadOrg(req.auth.orgId);
      const inv = await loadInvoice(db, org.id, req.params.id);
      if (inv.invoice.status !== "draft") throw conflict("Only draft invoices can be edited");
      await db.transaction(async (tx) => {
        if (req.body.lines) await replaceLines(tx, inv.invoice.id, req.body.lines.map((l) => ({ ...l, taxRateBps: l.taxRateBps ?? org.taxRateBps })));
        if (req.body.notes !== undefined) await tx.update(invoices).set({ notes: req.body.notes }).where(eq(invoices.id, inv.invoice.id));
        await audit(tx, { orgId: org.id, actorUserId: req.auth.id, action: "invoice.draft_updated", targetType: "invoice", targetId: inv.invoice.id, ip: req.ip });
      });
      return toDto(await loadInvoice(db, org.id, inv.invoice.id));
    },
  );

  r.post("/:id/issue", { schema: { tags: ["invoices"], summary: "Issue: assign the next invoice number and email it to the customer", security: bearer, params: IdParams, response: { 200: InvoiceDto, 409: ErrorResponse } } }, async (req) =>
    toDto(await issueInvoice(db, { org: await loadOrg(req.auth.orgId), invoiceId: req.params.id, actorUserId: req.auth.id, ip: req.ip })),
  );

  r.post(
    "/:id/mark-paid",
    { schema: { tags: ["invoices"], summary: "Record a payment and email a receipt", security: bearer, params: IdParams, body: z.object({ reference: z.string().trim().max(100).optional() }), response: { 200: InvoiceDto, 409: ErrorResponse } } },
    async (req) => toDto(await markPaid(db, { org: await loadOrg(req.auth.orgId), invoiceId: req.params.id, reference: req.body.reference, actorUserId: req.auth.id, ip: req.ip })),
  );

  r.post("/:id/void", { schema: { tags: ["invoices"], summary: "Void an issued invoice (number is kept) or delete a draft", security: bearer, params: IdParams, response: { 204: z.null(), 409: ErrorResponse } } }, async (req, reply) => {
    await voidInvoice(db, { org: await loadOrg(req.auth.orgId), invoiceId: req.params.id, actorUserId: req.auth.id, ip: req.ip });
    return reply.code(204).send(null);
  });

}
