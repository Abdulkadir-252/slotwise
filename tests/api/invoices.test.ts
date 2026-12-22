import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addMember, at, auth, makeApp, nextWeekday, setupBusiness, signup, type TestCtx } from "../helpers.js";

let ctx: TestCtx;
let biz: Awaited<ReturnType<typeof setupBusiness>>;
const year = new Date().getFullYear();

beforeAll(async () => {
  ctx = await makeApp();
  biz = await setupBusiness(ctx, "Ledger Studio");
  await ctx.app.inject({ method: "PATCH", url: "/api/v1/org", headers: biz.h, payload: { legalName: "Ledger Studio Ltd. Şti.", taxId: "1234567890", invoicePrefix: "LS" } });
});
afterAll(async () => {
  await ctx.app.close();
});

const draft = (lines: unknown[] = [{ description: "Consulting", quantity: 1.5, unitPriceCents: 333 }]) =>
  ctx.app.inject({ method: "POST", url: "/api/v1/invoices", headers: biz.h, payload: { customer: { email: "client@acme.test", name: "Acme Client" }, lines } });

describe("invoices", () => {
  it("creates drafts with exact VAT maths and lets them be edited", async () => {
    const res = await draft([
      { description: "Consulting", quantity: 1.5, unitPriceCents: 333 },
      { description: "Book (reduced VAT)", quantity: 2, unitPriceCents: 1_999, taxRateBps: 1000 },
    ]);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: "draft", number: null, currency: "TRY", subtotalCents: 500 + 3_998, taxCents: 100 + 400, totalCents: 4_998 });
    expect(res.json().lines[0]).toMatchObject({ netCents: 500, taxCents: 100, taxRateBps: 2000 });

    const edit = await ctx.app.inject({ method: "PATCH", url: `/api/v1/invoices/${res.json().id}`, headers: biz.h, payload: { lines: [{ description: "Fixed fee", quantity: 1, unitPriceCents: 10_000 }], notes: "Thanks!" } });
    expect(edit.json()).toMatchObject({ subtotalCents: 10_000, taxCents: 2_000, totalCents: 12_000, notes: "Thanks!" });
  });

  it("issues gap-free numbers, emails the invoice and makes it immutable", async () => {
    const a = (await draft()).json();
    const b = (await draft()).json();
    const ia = await ctx.app.inject({ method: "POST", url: `/api/v1/invoices/${a.id}/issue`, headers: biz.h });
    const ib = await ctx.app.inject({ method: "POST", url: `/api/v1/invoices/${b.id}/issue`, headers: biz.h });
    expect(ia.json().number).toBe(`LS-${year}-0001`);
    expect(ib.json().number).toBe(`LS-${year}-0002`);
    expect(ia.json()).toMatchObject({ status: "issued", customer: { name: "Acme Client", email: "client@acme.test" } });
    expect(ia.json().dueDate > ia.json().issueDate).toBe(true);

    await ctx.app.deps.flushOutbox();
    const mail = ctx.email.last("client@acme.test")!;
    expect(mail.subject).toMatch(new RegExp(`^Invoice LS-${year}-0002 from Ledger Studio`));
    expect(mail.html).toContain("Ledger Studio Ltd. Şti.");
    expect(mail.html).toContain("1234567890");

    expect((await ctx.app.inject({ method: "PATCH", url: `/api/v1/invoices/${a.id}`, headers: biz.h, payload: { notes: "changed" } })).statusCode).toBe(409);
    expect((await ctx.app.inject({ method: "POST", url: `/api/v1/invoices/${a.id}/issue`, headers: biz.h })).statusCode).toBe(409);

    const paid = await ctx.app.inject({ method: "POST", url: `/api/v1/invoices/${a.id}/mark-paid`, headers: biz.h, payload: { reference: "EFT-778" } });
    expect(paid.json()).toMatchObject({ status: "paid", paymentReference: "EFT-778" });
    await ctx.app.deps.flushOutbox();
    expect(ctx.email.last("client@acme.test")!.subject).toMatch(/^Receipt for invoice/);
    expect((await ctx.app.inject({ method: "POST", url: `/api/v1/invoices/${a.id}/void`, headers: biz.h })).statusCode).toBe(409);

    // Voiding keeps the number (no gaps); deleting a draft leaves no trace.
    expect((await ctx.app.inject({ method: "POST", url: `/api/v1/invoices/${b.id}/void`, headers: biz.h })).statusCode).toBe(204);
    expect((await ctx.app.inject({ method: "GET", url: `/api/v1/invoices/${b.id}`, headers: biz.h })).json()).toMatchObject({ status: "void", number: `LS-${year}-0002` });
    const c = (await draft()).json();
    expect((await ctx.app.inject({ method: "POST", url: `/api/v1/invoices/${c.id}/void`, headers: biz.h })).statusCode).toBe(204);
    expect((await ctx.app.inject({ method: "GET", url: `/api/v1/invoices/${c.id}`, headers: biz.h })).statusCode).toBe(404);
    const d = (await draft()).json();
    expect((await ctx.app.inject({ method: "POST", url: `/api/v1/invoices/${d.id}/issue`, headers: biz.h })).json().number).toBe(`LS-${year}-0003`);

    const list = await ctx.app.inject({ method: "GET", url: "/api/v1/invoices?status=issued", headers: biz.h });
    expect(list.json().data.every((i: { status: string }) => i.status === "issued")).toBe(true);
  });

  it("numbers each organisation independently", async () => {
    const other = await signup(ctx.app, { orgName: "Second Ledger" });
    const oh = auth(other.accessToken);
    const inv = await ctx.app.inject({ method: "POST", url: "/api/v1/invoices", headers: oh, payload: { customer: { email: "c@c.test", name: "C" }, lines: [{ description: "x", quantity: 1, unitPriceCents: 100 }] } });
    const issued = await ctx.app.inject({ method: "POST", url: `/api/v1/invoices/${inv.json().id}/issue`, headers: oh });
    expect(issued.json().number).toBe(`INV-${year}-0001`);
    expect((await ctx.app.inject({ method: "GET", url: `/api/v1/invoices/${inv.json().id}`, headers: biz.h })).statusCode).toBe(404);
  });

  it("turns a booking into a draft invoice once", async () => {
    const monday = nextWeekday(1, 3);
    const b = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/bookings",
      headers: biz.h,
      payload: { serviceId: biz.serviceId, staffId: biz.owner.userId, startsAt: at(monday, "09:00"), customer: { email: "booked@acme.test", name: "Booked" }, notifyCustomer: false },
    });
    expect(b.statusCode).toBe(201);
    const inv = await ctx.app.inject({ method: "POST", url: `/api/v1/bookings/${b.json().id}/invoice`, headers: biz.h });
    expect(inv.statusCode).toBe(201);
    const full = await ctx.app.inject({ method: "GET", url: `/api/v1/invoices/${inv.json().invoiceId}`, headers: biz.h });
    expect(full.json()).toMatchObject({ status: "draft", subtotalCents: 50_000, taxCents: 10_000, totalCents: 60_000, customer: { email: "booked@acme.test" } });
    expect((await ctx.app.inject({ method: "POST", url: `/api/v1/bookings/${b.json().id}/invoice`, headers: biz.h })).statusCode).toBe(409);
  });

  it("chases overdue invoices at most weekly", async () => {
    const inv = (await draft()).json();
    await ctx.app.inject({ method: "POST", url: `/api/v1/invoices/${inv.id}/issue`, headers: biz.h });
    expect((await ctx.app.deps.runJobs()).overdueReminders).toBe(0);
    const later = new Date(Date.now() + 30 * 86_400_000);
    const r1 = await ctx.app.deps.runJobs(later);
    expect(r1.overdueReminders).toBeGreaterThanOrEqual(1);
    expect((await ctx.app.deps.runJobs(later)).overdueReminders).toBe(0);
    await ctx.app.deps.flushOutbox();
    expect(ctx.email.sent.some((m) => m.subject.startsWith("Payment reminder"))).toBe(true);
  });
});

describe("role-based access", () => {
  it("keeps finance and settings away from staff", async () => {
    const staff = await addMember(ctx, biz.owner.accessToken, "staff", `staff-${Date.now()}@ledger.test`);
    const sh = auth(staff.accessToken);
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/invoices", headers: sh })).statusCode).toBe(403);
    expect((await ctx.app.inject({ method: "POST", url: "/api/v1/services", headers: sh, payload: { name: "Nope", durationMinutes: 30, priceCents: 1 } })).statusCode).toBe(403);
    expect((await ctx.app.inject({ method: "PATCH", url: "/api/v1/org", headers: sh, payload: { name: "Hijacked" } })).statusCode).toBe(403);
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/audit", headers: sh })).statusCode).toBe(403);
    expect((await ctx.app.inject({ method: "POST", url: "/api/v1/users/invite", headers: sh, payload: { email: "x@x.test", role: "admin" } })).statusCode).toBe(403);
    // ...while still letting them run the calendar.
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/services", headers: sh })).statusCode).toBe(200);
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/customers", headers: sh })).statusCode).toBe(200);

    const admin = await addMember(ctx, biz.owner.accessToken, "admin", `admin-${Date.now()}@ledger.test`);
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/invoices", headers: auth(admin.accessToken) })).statusCode).toBe(200);
    // Nobody can change the owner's role.
    expect((await ctx.app.inject({ method: "PATCH", url: `/api/v1/users/${biz.owner.userId}`, headers: auth(admin.accessToken), payload: { role: "staff" } })).statusCode).toBe(403);
  });
});
