import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bookings } from "../../src/db/schema.js";
import { at, auth, makeApp, manageTokenFromEmail, nextIp, nextWeekday, setupBusiness, signup, type TestCtx } from "../helpers.js";

let ctx: TestCtx;
let biz: Awaited<ReturnType<typeof setupBusiness>>;
const monday = nextWeekday(1, 3);
beforeAll(async () => {
  ctx = await makeApp();
  biz = await setupBusiness(ctx, "Move Studio");
});
afterAll(async () => {
  await ctx.app.close();
});

async function book(time: string, email: string, day = monday) {
  const res = await ctx.app.inject({ method: "POST", url: `/api/v1/public/${biz.owner.slug}/bookings`, payload: { consent: true, name: "Deniz", email, serviceId: biz.serviceId, startsAt: at(day, time) }, remoteAddress: nextIp() });
  expect(res.statusCode).toBe(201);
  await ctx.app.deps.flushOutbox();
  return { id: (res.json() as { bookingId: string }).bookingId, token: manageTokenFromEmail(ctx.email.last(email)!.text) };
}
const staffMove = (id: string, payload: Record<string, unknown>, headers = biz.h) => ctx.app.inject({ method: "POST", url: `/api/v1/bookings/${id}/move`, headers, payload });
const customerMove = (token: string, time: string) => ctx.app.inject({ method: "POST", url: `/api/v1/public/bookings/${token}/move`, payload: { startsAt: at(monday, time) }, remoteAddress: nextIp() });
const ics = (email: string) => Buffer.from(ctx.email.last(email)!.attachments![0]!.content, "base64").toString();

describe("moving a booking", () => {
  it("lets the customer move it from their private link and tells everyone", async () => {
    const b = await book("09:00", "a@customer.test");
    const free = (await ctx.app.inject({ method: "GET", url: `/api/v1/public/bookings/${b.token}/availability?date=${monday}`, remoteAddress: nextIp() })).json().slots as Array<{ start: string }>;
    // 09:15 overlaps the customer's own 09:00 booking, which must not block it. The current time itself is not offered.
    expect(free[0]!.start).toBe(new Date(at(monday, "09:15")).toISOString());

    const moved = await customerMove(b.token, "09:15");
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({ status: "confirmed", startsAt: new Date(at(monday, "09:15")).toISOString() });

    await ctx.app.deps.flushOutbox();
    const mail = ctx.email.last("a@customer.test")!;
    expect(mail.subject).toMatch(/^Booking moved: Haircut/);
    expect(mail.text).toContain("09:15");
    expect(mail.text).toContain("Before:");
    expect(manageTokenFromEmail(mail.text)).toBe(b.token); // the same link keeps working
    expect(ics("a@customer.test")).toContain(`UID:${b.id}@slotwise`);
    expect(ctx.email.last(biz.owner.email)!.subject).toMatch(/^Booking moved: Deniz/);
  });

  it("raises the calendar sequence, so calendars accept the update", async () => {
    const b = await book("15:00", "seq@customer.test");
    await ctx.app.deps.db.update(bookings).set({ createdAt: new Date(Date.now() - 60_000), reminderSentAt: new Date() }).where(eq(bookings.id, b.id));
    expect((await staffMove(b.id, { startsAt: at(monday, "15:15") })).statusCode).toBe(200);
    await ctx.app.deps.flushOutbox();
    expect(Number(/SEQUENCE:(\d+)/.exec(ics("seq@customer.test"))![1])).toBeGreaterThanOrEqual(60);
    // A new time needs a new reminder.
    expect((await ctx.app.deps.db.select().from(bookings).where(eq(bookings.id, b.id)))[0]!.reminderSentAt).toBeNull();
  });

  it("never moves onto another booking, even outside working hours", async () => {
    const b = await book("11:00", "b@customer.test");
    await book("13:00", "c@customer.test");
    expect((await customerMove(b.token, "13:15")).statusCode).toBe(409);
    expect((await staffMove(b.id, { startsAt: at(monday, "13:15"), outsideHours: true })).statusCode).toBe(409);
    expect((await customerMove(b.token, "20:00")).statusCode).toBe(409);
    expect((await staffMove(b.id, { startsAt: at(monday, "20:00") })).statusCode).toBe(409);
    expect((await staffMove(b.id, { startsAt: at(monday, "20:00"), outsideHours: true })).statusCode).toBe(200);
  });

  it("refuses the same time, past times, cancelled bookings and other businesses", async () => {
    const day = nextWeekday(2, 3);
    const res = await ctx.app.inject({ method: "POST", url: "/api/v1/bookings", headers: biz.h, payload: { serviceId: biz.serviceId, staffId: biz.owner.userId, startsAt: at(day, "10:00"), customer: { email: "d@customer.test", name: "D" } } });
    const id = (res.json() as { id: string }).id;
    expect((await staffMove(id, { startsAt: at(day, "10:00") })).statusCode).toBe(400);
    expect((await staffMove(id, { startsAt: new Date(Date.now() - 86_400_000).toISOString(), outsideHours: true })).statusCode).toBe(400);
    const stranger = await signup(ctx.app);
    expect((await staffMove(id, { startsAt: at(day, "12:00") }, auth(stranger.accessToken))).statusCode).toBe(404);
    await ctx.app.inject({ method: "POST", url: `/api/v1/bookings/${id}/cancel`, headers: biz.h, payload: {} });
    expect((await staffMove(id, { startsAt: at(day, "12:00") })).statusCode).toBe(409);
  });

  it("closes online moves at the cancellation deadline", async () => {
    const b = await book("16:00", "late@customer.test", nextWeekday(3, 3));
    await ctx.app.inject({ method: "PATCH", url: "/api/v1/org", headers: biz.h, payload: { settings: { cancellationHours: 720 } } });
    const res = await customerMove(b.token, "15:45");
    await ctx.app.inject({ method: "PATCH", url: "/api/v1/org", headers: biz.h, payload: { settings: { cancellationHours: 24 } } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toMatch(/Online changes close/);
  });
});
