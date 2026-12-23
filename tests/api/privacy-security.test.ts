import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { at, auth, addMember, makeApp, nextIp, nextWeekday, PASSWORD, setupBusiness, type TestCtx } from "../helpers.js";

let ctx: TestCtx;
let biz: Awaited<ReturnType<typeof setupBusiness>>;

beforeAll(async () => {
  ctx = await makeApp();
  biz = await setupBusiness(ctx, "Privacy First Clinic");
});
afterAll(async () => {
  await ctx.app.close();
});

describe("GDPR / KVKK data-subject rights", () => {
  it("exports and erases a customer, keeping only legally required invoice records", async () => {
    const monday = nextWeekday(1, 3);
    const email = "patient@customer.test";
    const booked = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/public/${biz.owner.slug}/bookings`,
      payload: { serviceId: biz.serviceId, startsAt: at(monday, "11:00"), name: "Pat Patient", email, phone: "+90 555 111 2233", notes: "Allergic to latex", consent: true },
      remoteAddress: nextIp(),
    });
    expect(booked.statusCode).toBe(201);
    const inv = await ctx.app.inject({ method: "POST", url: "/api/v1/invoices", headers: biz.h, payload: { customer: { email, name: "Pat Patient" }, lines: [{ description: "Visit", quantity: 1, unitPriceCents: 10_000 }] } });
    await ctx.app.inject({ method: "POST", url: `/api/v1/invoices/${inv.json().id}/issue`, headers: biz.h });
    await ctx.app.inject({ method: "POST", url: "/api/v1/invoices", headers: biz.h, payload: { customer: { email, name: "Pat Patient" }, lines: [{ description: "Draft", quantity: 1, unitPriceCents: 1 }] } });

    const exp = await ctx.app.inject({ method: "POST", url: "/api/v1/privacy/customers/export", headers: biz.h, payload: { email } });
    expect(exp.statusCode).toBe(200);
    expect(exp.json().customer).toMatchObject({ name: "Pat Patient", phone: "+90 555 111 2233" });
    expect(exp.json().bookings[0]).toMatchObject({ service: "Haircut", notes: "Allergic to latex" });
    expect(exp.json().invoices).toHaveLength(2);

    const erase = await ctx.app.inject({ method: "POST", url: "/api/v1/privacy/customers/erase", headers: biz.h, payload: { email } });
    expect(erase.json()).toEqual({ futureBookingsCancelled: 1, draftInvoicesDeleted: 1, invoicesRetained: 1 });

    expect((await ctx.app.inject({ method: "POST", url: "/api/v1/privacy/customers/export", headers: biz.h, payload: { email } })).statusCode).toBe(404);
    const customers = await ctx.app.inject({ method: "GET", url: "/api/v1/customers?q=Pat", headers: biz.h });
    expect(customers.json().data).toEqual([]);
    const issued = await ctx.app.inject({ method: "GET", url: `/api/v1/invoices/${inv.json().id}`, headers: biz.h });
    expect(issued.json()).toMatchObject({ status: "issued", customer: { name: "Pat Patient", email: "patient@customer.test" } }); // statutory retention
    const day = await ctx.app.inject({ method: "GET", url: `/api/v1/bookings?from=${at(monday, "00:00")}&to=${at(monday, "23:59")}`, headers: biz.h });
    const b = day.json().data.find((x: { id: string }) => x.id === booked.json().bookingId);
    expect(b).toMatchObject({ status: "cancelled", notes: null, customer: { name: "Erased customer", phone: null } });

    const log = await ctx.app.inject({ method: "GET", url: "/api/v1/audit?action=privacy.customer_erased", headers: biz.h });
    expect(log.json().meta.total).toBe(1);
  });

  it("lets a user export and delete their own account", async () => {
    const member = await addMember(ctx, biz.owner.accessToken, "staff", `leaver-${Date.now()}@privacy.test`);
    const exp = await ctx.app.inject({ method: "GET", url: "/api/v1/me/export", headers: auth(member.accessToken) });
    expect(exp.statusCode).toBe(200);
    expect(exp.headers["content-disposition"]).toContain("attachment");
    expect(exp.json().profile.role).toBe("staff");
    expect(JSON.stringify(exp.json())).not.toMatch(/password|hash/i);

    expect((await ctx.app.inject({ method: "DELETE", url: "/api/v1/me", headers: auth(member.accessToken), payload: { password: "wrong-password-1" } })).statusCode).toBe(400);
    expect((await ctx.app.inject({ method: "DELETE", url: "/api/v1/me", headers: auth(member.accessToken), payload: { password: PASSWORD } })).statusCode).toBe(204);
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/me", headers: auth(member.accessToken) })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: "DELETE", url: "/api/v1/me", headers: biz.h, payload: { password: PASSWORD } })).statusCode).toBe(400);
  });

  it("purges inactive customers without invoices after the retention period", async () => {
    const o = await setupBusiness(ctx, "Retention Spa");
    await ctx.app.inject({ method: "PATCH", url: "/api/v1/org", headers: o.h, payload: { settings: { retentionDays: 30 } } });
    await ctx.app.inject({ method: "POST", url: "/api/v1/invoices", headers: o.h, payload: { customer: { email: "keep@c.test", name: "Keep" }, lines: [{ description: "x", quantity: 1, unitPriceCents: 1 }] } });
    const monday = nextWeekday(1, 3);
    await ctx.app.inject({ method: "POST", url: "/api/v1/bookings", headers: o.h, payload: { serviceId: o.serviceId, staffId: o.owner.userId, startsAt: at(monday, "09:00"), customer: { email: "old@c.test", name: "Old" }, notifyCustomer: false } });
    expect((await ctx.app.deps.runJobs()).customersPurged).toBe(0);
    const res = await ctx.app.deps.runJobs(new Date(Date.now() + 90 * 86_400_000));
    expect(res.customersPurged).toBe(1);
    const left = await ctx.app.inject({ method: "GET", url: "/api/v1/customers", headers: o.h });
    expect(left.json().data.map((c: { email: string }) => c.email)).toEqual(["keep@c.test"]); // has an invoice: kept
  });

  it("deletes the whole organisation only with password and slug confirmation", async () => {
    const o = await setupBusiness(ctx, "Short Lived");
    await ctx.app.inject({ method: "POST", url: "/api/v1/bookings", headers: o.h, payload: { serviceId: o.serviceId, staffId: o.owner.userId, startsAt: at(nextWeekday(2, 3), "10:00"), customer: { email: "c@short.test", name: "C" }, notifyCustomer: false } });
    const wrong = await ctx.app.inject({ method: "DELETE", url: "/api/v1/org", headers: o.h, payload: { password: PASSWORD, confirmSlug: "nope" } });
    expect(wrong.statusCode).toBe(400);
    const ok = await ctx.app.inject({ method: "DELETE", url: "/api/v1/org", headers: o.h, payload: { password: PASSWORD, confirmSlug: o.owner.slug } });
    expect(ok.statusCode).toBe(204);
    expect((await ctx.app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: o.owner.email, password: PASSWORD }, remoteAddress: nextIp() })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: "GET", url: `/api/v1/public/${o.owner.slug}` })).statusCode).toBe(404);
  });
});

describe("platform security", () => {
  it("sends hardened security headers", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("rate-limits public booking per client", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      const r = await ctx.app.inject({ method: "POST", url: `/api/v1/public/${biz.owner.slug}/bookings`, payload: {}, remoteAddress: "10.250.250.250" });
      codes.push(r.statusCode);
    }
    expect(codes.slice(0, 10).every((c) => c === 400)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });

  it("lets only /health be read cross-origin, for the portfolio's wake-up ping", async () => {
    const health = await ctx.app.inject({ method: "GET", url: "/health" });
    expect(health.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    const other = await ctx.app.inject({ method: "GET", url: "/api/v1/nope" });
    expect(other.headers["cross-origin-resource-policy"]).toBe("same-origin");
  });

  it("returns consistent JSON errors without leaking internals", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/v1/nope" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: "not_found", message: "Route GET /api/v1/nope not found" } });
    const tz = await ctx.app.inject({ method: "PATCH", url: "/api/v1/org", headers: biz.h, payload: { timezone: "Mars/Olympus" } });
    expect(tz.statusCode).toBe(400);
  });

  it("serves an OpenAPI 3.1 document covering the API", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/docs/json" });
    expect(res.statusCode).toBe(200);
    const doc = res.json();
    expect(doc.openapi).toBe("3.1.0");
    for (const p of ["/api/v1/auth/login", "/api/v1/bookings", "/api/v1/public/{slug}/bookings", "/api/v1/invoices/{id}/issue", "/api/v1/privacy/customers/erase", "/api/v1/staff/{id}/hours"]) {
      expect(Object.keys(doc.paths)).toContain(p);
    }
  });

  it("reports readiness", async () => {
    expect((await ctx.app.inject({ method: "GET", url: "/ready" })).json()).toEqual({ status: "ready" });
  });
});

