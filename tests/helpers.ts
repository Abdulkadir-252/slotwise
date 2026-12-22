import type { FastifyInstance } from "fastify";
import { DateTime } from "luxon";
import { buildApp } from "../src/app.js";
import { testConfig } from "../src/config.js";
import { MemoryEmailProvider } from "../src/email/providers.js";

export const PASSWORD = "correct-horse-battery-9";
export const TZ = "Europe/Istanbul";

export interface TestCtx {
  app: FastifyInstance;
  email: MemoryEmailProvider;
}

export async function makeApp(opts: { env?: Record<string, string> } = {}): Promise<TestCtx> {
  const email = new MemoryEmailProvider();
  const app = await buildApp(testConfig(opts.env), { email });
  await app.ready();
  return { app, email };
}

let seq = 0;
/** A fresh client IP per call keeps per-IP rate limits out of the way of unrelated tests. */
export const nextIp = () => {
  seq++;
  return `10.${Math.floor(seq / 250) % 250}.${seq % 250}.7`;
};

export async function signup(app: FastifyInstance, overrides: Partial<{ orgName: string; email: string; name: string }> = {}) {
  seq++;
  const body = {
    orgName: overrides.orgName ?? `Studio ${seq}`,
    name: overrides.name ?? "Owner Person",
    email: overrides.email ?? `owner${seq}-${Date.now()}@studio.test`,
    password: PASSWORD,
  };
  const res = await app.inject({ method: "POST", url: "/api/v1/auth/signup", payload: body, remoteAddress: nextIp() });
  if (res.statusCode !== 201) throw new Error(`signup failed: ${res.statusCode} ${res.body}`);
  const json = res.json() as { accessToken: string; refreshToken: string };
  const org = (await app.inject({ method: "GET", url: "/api/v1/org", headers: auth(json.accessToken) })).json() as { id: string; slug: string };
  const me = (await app.inject({ method: "GET", url: "/api/v1/me", headers: auth(json.accessToken) })).json() as { id: string };
  return { ...json, email: body.email, orgId: org.id, slug: org.slug, userId: me.id };
}

export const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/** Extract the token from the first `token=` link in an email body. */
export function tokenFromEmail(text: string): string {
  const m = /token=([A-Za-z0-9_-]+)/.exec(text);
  if (!m) throw new Error(`no token in email: ${text}`);
  return m[1]!;
}

export function manageTokenFromEmail(text: string): string {
  const m = /#manage=([A-Za-z0-9_-]+)/.exec(text);
  if (!m) throw new Error(`no manage link in email: ${text}`);
  return m[1]!;
}

/** Invite a teammate and accept the invite; returns their access token and id. */
export async function addMember(ctx: TestCtx, ownerToken: string, role: "admin" | "staff", email: string) {
  const inv = await ctx.app.inject({ method: "POST", url: "/api/v1/users/invite", headers: auth(ownerToken), payload: { email, role } });
  if (inv.statusCode !== 201) throw new Error(`invite failed: ${inv.body}`);
  await ctx.app.deps.flushOutbox();
  const token = tokenFromEmail(ctx.email.last(email)!.text);
  const acc = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/accept-invite", payload: { token, name: `${role} member`, password: PASSWORD } });
  if (acc.statusCode !== 200) throw new Error(`accept failed: ${acc.body}`);
  return { accessToken: (acc.json() as { accessToken: string }).accessToken, id: (inv.json() as { id: string }).id };
}

/** The next given ISO weekday (1 = Monday) at least `minDays` from today, as YYYY-MM-DD in Istanbul. */
export function nextWeekday(weekday = 1, minDays = 2): string {
  let d = DateTime.now().setZone(TZ).startOf("day").plus({ days: minDays });
  while (d.weekday !== weekday) d = d.plus({ days: 1 });
  return d.toISODate()!;
}

/** An instant for a local wall-clock time on a date, in the organisation's zone. */
export const at = (date: string, time: string) => DateTime.fromISO(`${date}T${time}`, { zone: TZ }).toUTC().toISO()!;

/** A business with one 60-minute service (10-minute buffer) and Mon–Fri 09:00–17:00 hours for the owner. */
export async function setupBusiness(ctx: TestCtx, orgName?: string) {
  const owner = await signup(ctx.app, { orgName });
  const h = auth(owner.accessToken);
  const svc = await ctx.app.inject({
    method: "POST",
    url: "/api/v1/services",
    headers: h,
    payload: { name: "Haircut", durationMinutes: 60, bufferMinutes: 10, priceCents: 50_000 },
  });
  if (svc.statusCode !== 201) throw new Error(`service failed: ${svc.body}`);
  const rules = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 9 * 60, endMinute: 17 * 60 }));
  const hours = await ctx.app.inject({ method: "PUT", url: `/api/v1/staff/${owner.userId}/hours`, headers: h, payload: { rules } });
  if (hours.statusCode !== 204) throw new Error(`hours failed: ${hours.body}`);
  return { owner, h, serviceId: (svc.json() as { id: string }).id };
}
