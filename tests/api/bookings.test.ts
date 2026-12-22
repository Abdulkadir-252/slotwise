import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addMember, at, auth, makeApp, manageTokenFromEmail, nextIp, nextWeekday, setupBusiness, signup, type TestCtx } from "../helpers.js";

let ctx: TestCtx;
let biz: Awaited<ReturnType<typeof setupBusiness>>;
const monday = nextWeekday(1, 3);

beforeAll(async () => {
  ctx = await makeApp();
  biz = await setupBusiness(ctx, "Kuaför Ayşe");
});
afterAll(async () => {
  await ctx.app.close();
});

const book = (slug: string, payload: Record<string, unknown>) =>
  ctx.app.inject({ method: "POST", url: `/api/v1/public/${slug}/bookings`, payload: { consent: true, name: "Deniz Customer", ...payload }, remoteAddress: nextIp() });

const slotTimes = async (date: string) => {
  const res = await ctx.app.inject({ method: "GET", url: `/api/v1/public/${biz.owner.slug}/availability?serviceId=${biz.serviceId}&date=${date}` });
  expect(res.statusCode).toBe(200);
  return (res.json().slots as Array<{ start: string }>).map((s) => s.start);
};

describe("public booking page", () => {
  it("shows the business profile, services and bookable staff", async () => {
    const res = await ctx.app.inject({ method: "GET", url: `/api/v1/public/${biz.owner.slug}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: "Kuaför Ayşe", timezone: "Europe/Istanbul", services: [{ name: "Haircut", durationMinutes: 60, priceCents: 50_000 }] });
    expect(res.json().staff).toHaveLength(1);
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/public/no-such-business" })).statusCode).toBe(404);
  });

  it("books a free slot, emails a confirmation with a calendar invite and notifies staff", async () => {
    const slots = await slotTimes(monday);
    expect(slots[0]).toBe(new Date(at(monday, "09:00")).toISOString());
    expect(slots).toHaveLength(29); // 09:00..16:00 in 15-minute steps

    const res = await book(biz.owner.slug, { serviceId: biz.serviceId, startsAt: at(monday, "10:00"), email: "deniz@customer.test", phone: "+90 555 000 0000" });
    expect(res.statusCode).toBe(201);
    expect(res.json().when).toContain("10:00");

    await ctx.app.deps.flushOutbox();
    const confirmation = ctx.email.last("deniz@customer.test")!;
    expect(confirmation.subject).toMatch(/^Booking confirmed: Haircut/);
    expect(confirmation.attachments?.[0]).toMatchObject({ filename: "appointment.ics" });
    const ics = Buffer.from(confirmation.attachments![0]!.content, "base64").toString();
    expect(ics).toContain("METHOD:REQUEST");
    expect(ics).toContain(`DTSTART:${new Date(at(monday, "10:00")).toISOString().replace(/[-:]/g, "").replace(".000", "")}`);
    expect(ctx.email.last(biz.owner.email)!.subject).toMatch(/^New booking: Deniz Customer/);

    // The booked hour and its 10-minute buffer are no longer offered.
    const after = await slotTimes(monday);
    // (09:00 would end at 10:00, but its own 10-minute buffer runs into the 10:00 booking.)
    for (const t of ["09:00", "09:15", "10:00", "10:45", "11:00"]) expect(after).not.toContain(new Date(at(monday, t)).toISOString());
    expect(after).toContain(new Date(at(monday, "11:15")).toISOString());
  });

  it("never double-books: the slot check and the database constraint both refuse", async () => {
    const taken = await book(biz.owner.slug, { serviceId: biz.serviceId, startsAt: at(monday, "10:00"), email: "late@customer.test" });
    expect(taken.statusCode).toBe(409);

    // Staff can override opening hours, but the exclusion constraint still blocks overlaps.
    const overlap = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/bookings",
      headers: biz.h,
      payload: { serviceId: biz.serviceId, staffId: biz.owner.userId, startsAt: at(monday, "10:30"), customer: { email: "walkin@customer.test", name: "Walk In" }, outsideHours: true },
    });
    expect(overlap.statusCode).toBe(409);

    // Two simultaneous requests for the same evening slot: exactly one wins.
    const race = await Promise.all(
      ["a", "b"].map((n) =>
        ctx.app.inject({
          method: "POST",
          url: "/api/v1/bookings",
          headers: biz.h,
          payload: { serviceId: biz.serviceId, staffId: biz.owner.userId, startsAt: at(monday, "19:00"), customer: { email: `${n}@race.test`, name: n }, outsideHours: true },
        }),
      ),
    );
    expect(race.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  });

  it("validates consent and catches the spam honeypot", async () => {
    const noConsent = await book(biz.owner.slug, { serviceId: biz.serviceId, startsAt: at(monday, "13:00"), email: "x@customer.test", consent: false });
    expect(noConsent.statusCode).toBe(400);
    const bot = await book(biz.owner.slug, { serviceId: biz.serviceId, startsAt: at(monday, "13:00"), email: "x@customer.test", website: "http://spam" });
    expect(bot.statusCode).toBe(400);
    const odd = await book(biz.owner.slug, { serviceId: biz.serviceId, startsAt: at(monday, "13:07"), email: "x@customer.test" });
    expect(odd.statusCode).toBe(409);
  });

  it("lets the customer view and cancel from the private link, until the deadline", async () => {
    const res = await book(biz.owner.slug, { serviceId: biz.serviceId, startsAt: at(monday, "14:00"), email: "cancel@customer.test" });
    expect(res.statusCode).toBe(201);
    await ctx.app.deps.flushOutbox();
    const token = manageTokenFromEmail(ctx.email.last("cancel@customer.test")!.text);

    const view = await ctx.app.inject({ method: "GET", url: `/api/v1/public/bookings/${token}` });
    expect(view.json()).toMatchObject({ business: "Kuaför Ayşe", service: "Haircut", status: "confirmed", canCancel: true });
    expect((await ctx.app.inject({ method: "GET", url: `/api/v1/public/bookings/${"x".repeat(43)}` })).statusCode).toBe(404);

    const cancel = await ctx.app.inject({ method: "POST", url: `/api/v1/public/bookings/${token}/cancel` });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().status).toBe("cancelled");
    await ctx.app.deps.flushOutbox();
    const mail = ctx.email.last("cancel@customer.test")!;
    expect(mail.subject).toMatch(/^Booking cancelled/);
    expect(Buffer.from(mail.attachments![0]!.content, "base64").toString()).toContain("METHOD:CANCEL");
    expect(await slotTimes(monday)).toContain(new Date(at(monday, "14:00")).toISOString());
    expect((await ctx.app.inject({ method: "POST", url: `/api/v1/public/bookings/${token}/cancel` })).statusCode).toBe(409);

    // A 30-day cancellation policy closes online cancellation for this booking.
    await ctx.app.inject({ method: "PATCH", url: "/api/v1/org", headers: biz.h, payload: { settings: { cancellationHours: 720 } } });
    await book(biz.owner.slug, { serviceId: biz.serviceId, startsAt: at(monday, "15:00"), email: "strict@customer.test" });
    await ctx.app.deps.flushOutbox();
    const t2 = manageTokenFromEmail(ctx.email.last("strict@customer.test")!.text);
    expect((await ctx.app.inject({ method: "GET", url: `/api/v1/public/bookings/${t2}` })).json().canCancel).toBe(false);
    const late = await ctx.app.inject({ method: "POST", url: `/api/v1/public/bookings/${t2}/cancel` });
    expect(late.statusCode).toBe(409);
    expect(late.json().error.message).toMatch(/720 hours/);
    await ctx.app.inject({ method: "PATCH", url: "/api/v1/org", headers: biz.h, payload: { settings: { cancellationHours: 24 } } });
  });
});

describe("staff calendar", () => {
  it("lists bookings, records outcomes and enforces working hours unless overridden", async () => {
    const from = at(monday, "00:00");
    const to = at(monday, "23:59");
    const list = await ctx.app.inject({ method: "GET", url: `/api/v1/bookings?from=${from}&to=${to}`, headers: biz.h });
    expect(list.statusCode).toBe(200);
    const confirmed = (list.json().data as Array<{ id: string; status: string; customer: { email: string } }>).filter((b) => b.status === "confirmed");
    expect(confirmed.length).toBeGreaterThanOrEqual(2);

    const evening = { serviceId: biz.serviceId, staffId: biz.owner.userId, startsAt: at(monday, "21:00"), customer: { email: "late@walkin.test", name: "Late" } };
    expect((await ctx.app.inject({ method: "POST", url: "/api/v1/bookings", headers: biz.h, payload: evening })).statusCode).toBe(409);
    const forced = await ctx.app.inject({ method: "POST", url: "/api/v1/bookings", headers: biz.h, payload: { ...evening, outsideHours: true, notifyCustomer: false } });
    expect(forced.statusCode).toBe(201);
    expect(forced.json()).toMatchObject({ status: "confirmed", source: "staff", priceCents: 50_000 });

    const done = await ctx.app.inject({ method: "PATCH", url: `/api/v1/bookings/${forced.json().id}`, headers: biz.h, payload: { status: "completed", notes: "Paid cash" } });
    expect(done.json()).toMatchObject({ status: "completed", notes: "Paid cash" });

    const range = await ctx.app.inject({ method: "GET", url: `/api/v1/bookings?from=2027-01-01T00:00:00Z&to=2027-12-31T00:00:00Z`, headers: biz.h });
    expect(range.statusCode).toBe(400);
  });

  it("blocks time off and lets staff manage only their own hours", async () => {
    const staff = await addMember(ctx, biz.owner.accessToken, "staff", `stylist-${Date.now()}@studio.test`);
    const sh = auth(staff.accessToken);
    expect((await ctx.app.inject({ method: "PUT", url: `/api/v1/staff/${biz.owner.userId}/hours`, headers: sh, payload: { rules: [] } })).statusCode).toBe(403);
    const own = await ctx.app.inject({ method: "PUT", url: `/api/v1/staff/${staff.id}/hours`, headers: sh, payload: { rules: [{ weekday: 1, startMinute: 600, endMinute: 720 }] } });
    expect(own.statusCode).toBe(204);
    const overlapping = await ctx.app.inject({
      method: "PUT",
      url: `/api/v1/staff/${staff.id}/hours`,
      headers: sh,
      payload: { rules: [{ weekday: 1, startMinute: 600, endMinute: 720 }, { weekday: 1, startMinute: 700, endMinute: 800 }] },
    });
    expect(overlapping.statusCode).toBe(400);

    const before = await ctx.app.inject({ method: "GET", url: `/api/v1/slots?serviceId=${biz.serviceId}&date=${monday}&staffId=${staff.id}`, headers: sh });
    expect(before.json().data.length).toBeGreaterThan(0);
    const off = await ctx.app.inject({ method: "POST", url: "/api/v1/time-off", headers: sh, payload: { staffId: staff.id, startsAt: at(monday, "00:00"), endsAt: at(monday, "23:59"), reason: "Holiday" } });
    expect(off.statusCode).toBe(201);
    const after = await ctx.app.inject({ method: "GET", url: `/api/v1/slots?serviceId=${biz.serviceId}&date=${monday}&staffId=${staff.id}`, headers: sh });
    expect(after.json().data).toEqual([]);
  });
});

describe("tenant isolation", () => {
  it("never exposes or accepts another organisation's records", async () => {
    const other = await signup(ctx.app, { orgName: "Rival Salon" });
    const oh = auth(other.accessToken);
    const mine = await ctx.app.inject({ method: "GET", url: `/api/v1/bookings?from=${at(monday, "00:00")}&to=${at(monday, "23:59")}`, headers: biz.h });
    const id = mine.json().data[0].id as string;
    expect((await ctx.app.inject({ method: "GET", url: `/api/v1/bookings/${id}`, headers: oh })).statusCode).toBe(404);
    expect((await ctx.app.inject({ method: "POST", url: `/api/v1/bookings/${id}/cancel`, headers: oh, payload: {} })).statusCode).toBe(404);
    const theirList = await ctx.app.inject({ method: "GET", url: `/api/v1/bookings?from=${at(monday, "00:00")}&to=${at(monday, "23:59")}`, headers: oh });
    expect(theirList.json().data).toEqual([]);
    // Booking a service that belongs to another business through its slug fails.
    const cross = await book(other.slug, { serviceId: biz.serviceId, startsAt: at(monday, "09:00"), email: "x@cross.test" });
    expect(cross.statusCode).toBe(404);
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/customers", headers: oh })).json().meta.total).toBe(0);
  });
});

describe("scheduled jobs", () => {
  it("sends each appointment reminder once, about a day ahead", async () => {
    const soon = new Date(Math.ceil((Date.now() + 3 * 3_600_000) / 900_000) * 900_000).toISOString();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/bookings",
      headers: biz.h,
      payload: { serviceId: biz.serviceId, staffId: biz.owner.userId, startsAt: soon, customer: { email: "remind@customer.test", name: "Remi" }, outsideHours: true },
    });
    expect(res.statusCode).toBe(201);
    const first = await ctx.app.deps.runJobs();
    expect(first.reminders).toBe(1);
    expect((await ctx.app.deps.runJobs()).reminders).toBe(0);
    await ctx.app.deps.flushOutbox();
    expect(ctx.email.last("remind@customer.test")!.subject).toMatch(/^Reminder: Haircut/);
  });
});
