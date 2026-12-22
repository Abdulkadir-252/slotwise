// End-to-end smoke test against a running server with real PostgreSQL and Mailpit (used in CI).
const API = process.env.API_URL ?? "http://localhost:3000";
const MAILPIT = process.env.MAILPIT_URL ?? "http://localhost:8025";

async function call(method, path, body, token, expect) {
  const res = await fetch(API + path, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = res.status === 204 ? null : await res.json();
  if (expect ? res.status !== expect : !res.ok) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(json)}`);
  return json;
}

async function waitForMail(to, subjectPart) {
  for (let i = 0; i < 40; i++) {
    const r = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`).then((x) => x.json());
    const hit = r.messages?.find((m) => m.Subject.includes(subjectPart));
    if (hit) return hit;
    await new Promise((s) => setTimeout(s, 500));
  }
  throw new Error(`no email to ${to} containing "${subjectPart}"`);
}

const owner = `owner-${Date.now()}@smoke.test`;
const s = await call("POST", "/api/v1/auth/signup", { orgName: "Smoke Clinic", name: "Smoke Owner", email: owner, password: "smoke-test-password-1" });
await waitForMail(owner, "Confirm your email");
console.log("✓ signup + verification email delivered via SMTP");

const me = await call("GET", "/api/v1/me", undefined, s.accessToken);
const org = await call("GET", "/api/v1/org", undefined, s.accessToken);
const svc = await call("POST", "/api/v1/services", { name: "Check-up", durationMinutes: 30, priceCents: 40000 }, s.accessToken);
await call("PUT", `/api/v1/staff/${me.id}/hours`, { rules: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, startMinute: 0, endMinute: 1440 })) }, s.accessToken);

const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
const avail = await call("GET", `/api/v1/public/${org.slug}/availability?serviceId=${svc.id}&date=${day}`);
if (avail.slots.length < 10) throw new Error(`expected open slots, got ${avail.slots.length}`);
const slot = avail.slots[10];
await call("POST", `/api/v1/public/${org.slug}/bookings`, { serviceId: svc.id, startsAt: slot.start, name: "Pat", email: "patient@smoke.test", consent: true }, undefined, 201);
const conf = await waitForMail("patient@smoke.test", "Booking confirmed");
if (!conf.Attachments) throw new Error("confirmation email has no calendar invite");
console.log("✓ public booking: confirmation with .ics invite delivered");

// Overlaps are refused by the PostgreSQL exclusion constraint even when staff skip the hours check.
const overlap = new Date(new Date(slot.start).getTime() + 15 * 60_000).toISOString();
await call("POST", "/api/v1/bookings", { serviceId: svc.id, staffId: me.id, startsAt: overlap, outsideHours: true, customer: { email: "other@smoke.test", name: "Other" } }, s.accessToken, 409);
const race = await Promise.all(
  ["a", "b", "c"].map((n) =>
    fetch(`${API}/api/v1/bookings`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${s.accessToken}` },
      body: JSON.stringify({ serviceId: svc.id, staffId: me.id, startsAt: avail.slots[30].start, outsideHours: true, notifyCustomer: false, customer: { email: `${n}@smoke.test`, name: n } }),
    }).then((r) => r.status),
  ),
);
if (race.filter((c) => c === 201).length !== 1) throw new Error(`race produced ${race}`);
console.log("✓ double-booking blocked by btree_gist exclusion constraint (incl. concurrent requests)");

const inv = await call("POST", "/api/v1/invoices", { customer: { email: "patient@smoke.test", name: "Pat" }, lines: [{ description: "Check-up", quantity: 1, unitPriceCents: 40000 }] }, s.accessToken, 201);
const issued = await call("POST", `/api/v1/invoices/${inv.id}/issue`, undefined, s.accessToken);
await waitForMail("patient@smoke.test", issued.number);
console.log(`✓ invoice ${issued.number} issued and emailed`);

const erased = await call("POST", "/api/v1/privacy/customers/erase", { email: "patient@smoke.test" }, s.accessToken);
if (erased.invoicesRetained !== 1 || erased.futureBookingsCancelled !== 1) throw new Error(`unexpected erasure result ${JSON.stringify(erased)}`);
console.log("✓ GDPR erasure on PostgreSQL");
