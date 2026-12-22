// Slotwise staff dashboard: dependency-free, CSP-safe (no inline JS, no innerHTML with data).
const API = "/api/v1";
const root = document.getElementById("app");
let accessToken = null;
let me = null;
let org = null;

// ───────── helpers ─────────
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else if (k === "style") el.style.cssText = v; // CSSOM is allowed by the strict CSP; style attributes are not
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const mount = (...nodes) => root.replaceChildren(...nodes);
const fmt = (d) => new Date(d).toLocaleString();
const badge = (text, cls = text) => h("span", { class: `badge ${cls}` }, text);
const field = (label, input) => [h("label", {}, label), input];
const msg = (text, kind = "error") => h("div", { class: `msg ${kind}` }, text);
const query = () => new URLSearchParams(location.hash.split("?")[1] || "");

async function api(path, { method = "GET", body, raw } = {}) {
  const res = await fetch(API + path, {
    method,
    credentials: "same-origin",
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && accessToken && path !== "/auth/refresh") {
    if (await refresh()) return api(path, { method, body, raw });
    accessToken = null;
    go("#/login");
    throw new Error("Session expired");
  }
  if (raw) return res;
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const details = data?.error?.details;
    const extra = Array.isArray(details) && details.length ? `: ${details.map((d) => d.message).join(", ")}` : "";
    throw new Error((data?.error?.message || `Request failed (${res.status})`) + extra);
  }
  return data;
}

async function refresh() {
  // The refresh token lives in an httpOnly cookie the page cannot read.
  const res = await fetch(API + "/auth/refresh", { method: "POST", credentials: "same-origin" });
  if (!res.ok) return false;
  accessToken = (await res.json()).accessToken;
  return true;
}

async function loadSession() {
  me = await api("/me");
  org = await api("/org");
}

function go(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

function formHandler(fn) {
  return async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const btn = form.querySelector("button[type=submit]");
    form.querySelector(".msg")?.remove();
    btn && (btn.disabled = true);
    try {
      await fn(Object.fromEntries(new FormData(form)), form);
    } catch (err) {
      form.append(msg(err.message));
    } finally {
      btn && (btn.disabled = false);
    }
  };
}

// ───────── public (signed-out) screens ─────────
function authCard(title, sub, form, links) {
  return h("div", { class: "auth" }, h("div", { class: "card" }, h("div", { class: "logo" }, "Slot", h("span", {}, "wise")), h("h1", {}, title), h("p", { class: "sub" }, sub), form, links && h("div", { class: "links" }, ...links)));
}

function loginView() {
  const form = h(
    "form",
    { onsubmit: formHandler(async (v) => { accessToken = (await api("/auth/login", { method: "POST", body: v })).accessToken; await loadSession(); go("#/calendar"); }) },
    field("Email", h("input", { name: "email", type: "email", required: true, autocomplete: "username" })),
    field("Password", h("input", { name: "password", type: "password", required: true, autocomplete: "current-password" })),
    h("button", { type: "submit", class: "full" }, "Sign in"),
  );
  mount(authCard("Welcome back", "Sign in to manage bookings and invoices.", form, [h("a", { href: "#/signup" }, "Create a business account"), h("a", { href: "#/forgot" }, "Forgot password?")]));
}

function signupView() {
  const form = h(
    "form",
    { onsubmit: formHandler(async (v) => { accessToken = (await api("/auth/signup", { method: "POST", body: v })).accessToken; await loadSession(); go("#/calendar"); }) },
    field("Business name", h("input", { name: "orgName", required: true })),
    field("Your name", h("input", { name: "name", required: true, autocomplete: "name" })),
    field("Work email", h("input", { name: "email", type: "email", required: true, autocomplete: "email" })),
    field("Password (12+ characters)", h("input", { name: "password", type: "password", required: true, minlength: 12, autocomplete: "new-password" })),
    h("button", { type: "submit", class: "full" }, "Create account"),
  );
  mount(authCard("Start taking bookings", "Free and open source. Your customers' data stays in your database.", form, [h("a", { href: "#/login" }, "I already have an account")]));
}

function forgotView() {
  const form = h(
    "form",
    { onsubmit: formHandler(async (v, f) => { const r = await api("/auth/forgot-password", { method: "POST", body: v }); f.append(msg(r.message, "ok")); }) },
    field("Email", h("input", { name: "email", type: "email", required: true })),
    h("button", { type: "submit", class: "full" }, "Send reset link"),
  );
  mount(authCard("Reset your password", "We'll email you a link that's valid for 30 minutes.", form, [h("a", { href: "#/login" }, "Back to sign in")]));
}

function tokenFormView(title, sub, path, fields, after) {
  const token = query().get("token") || "";
  const form = h(
    "form",
    { onsubmit: formHandler(async (v, f) => { const r = await api(path, { method: "POST", body: { ...v, token } }); await after(r, f); }) },
    ...fields,
    h("button", { type: "submit", class: "full" }, title),
  );
  mount(authCard(title, sub, form, [h("a", { href: "#/login" }, "Back to sign in")]));
}

async function verifyEmailView() {
  mount(authCard("Confirming…", "", h("div")));
  try {
    await api("/auth/verify-email", { method: "POST", body: { token: query().get("token") || "" } });
    mount(authCard("Email confirmed", "Thanks — your address is verified.", h("a", { href: "#/calendar" }, "Continue to Slotwise →")));
  } catch (e) {
    mount(authCard("Link not valid", e.message, h("a", { href: "#/login" }, "Back to sign in")));
  }
}

// ───────── formatting ─────────
const tz = () => org?.timezone || "UTC";
const money = (cents, currency = org?.currency || "TRY") => new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(cents / 100);
const timeOf = (d) => new Intl.DateTimeFormat("en-GB", { timeZone: tz(), hour: "2-digit", minute: "2-digit" }).format(new Date(d));
const dayOf = (d) => new Intl.DateTimeFormat("en-GB", { timeZone: tz(), weekday: "long", day: "numeric", month: "long" }).format(new Date(d));
/** YYYY-MM-DD of an instant in the organisation's time zone. */
const isoDay = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: tz(), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(d));
const addDays = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mondayOf = (iso) => { const d = new Date(`${iso}T12:00:00Z`); return addDays(iso, -((d.getUTCDay() + 6) % 7)); };
const minutesToTime = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const timeToMinutes = (t) => { const [hh, mm] = t.split(":").map(Number); return hh * 60 + mm; };
const isAdmin = () => me.role === "owner" || me.role === "admin";
const table = (cols, rows, empty = "Nothing here yet.") =>
  rows.length ? h("table", {}, h("thead", {}, h("tr", {}, ...cols.map((c) => h("th", {}, c)))), h("tbody", {}, ...rows)) : h("div", { class: "card muted" }, empty);
/** Turn a wall-clock time on a date in the org zone into an ISO instant (handles DST via a probe). */
function zonedIso(date, time) {
  const guess = new Date(`${date}T${time}:00Z`);
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz(), hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(guess);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return new Date(guess.getTime() - (asUtc - guess.getTime())).toISOString();
}

// ───────── signed-in shell ─────────
function shell(active, title, actions, ...content) {
  const link = (hash, label, key) => h("a", { href: hash, class: active === key ? "active" : "" }, label);
  return h(
    "div",
    { class: "shell" },
    h(
      "nav",
      { class: "side" },
      h("div", { class: "logo" }, "Slot", h("span", {}, "wise")),
      link("#/calendar", "Calendar", "calendar"),
      link("#/new-booking", "New booking", "new"),
      link("#/customers", "Customers", "customers"),
      isAdmin() && link("#/invoices", "Invoices", "invoices"),
      link("#/services", "Services", "services"),
      link("#/hours", "Working hours", "hours"),
      link("#/team", "Team", "team"),
      isAdmin() && link("#/audit", "Audit log", "audit"),
      isAdmin() && link("#/privacy", "Privacy requests", "privacy"),
      link("#/settings", "Settings", "settings"),
      h("div", { class: "spacer" }),
      h("div", { class: "who" }, `${me.name} · ${me.role}`, h("br"), org.name, h("br"), h("a", { href: `/book.html#${org.slug}`, target: "_blank" }, "Booking page ↗"), h("br"), h("a", { href: "#/logout" }, "Sign out")),
    ),
    h("main", { class: "main" }, h("div", { class: "top" }, h("h2", {}, title), actions || h("span")), ...content),
  );
}

// ───────── calendar ─────────
async function calendarView() {
  const start = mondayOf(query().get("week") || isoDay(new Date()));
  const end = addDays(start, 7);
  const staffFilter = query().get("staff") || "";
  const [data, team] = await Promise.all([
    api(`/bookings?from=${zonedIso(start, "00:00")}&to=${zonedIso(end, "00:00")}${staffFilter ? `&staffId=${staffFilter}` : ""}`),
    api("/users"),
  ]);
  const nav = (week) => `#/calendar?week=${week}${staffFilter ? `&staff=${staffFilter}` : ""}`;
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  const cols = days.map((d) => {
    const items = data.data.filter((b) => isoDay(b.startsAt) === d).sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    const isToday = d === isoDay(new Date());
    return h(
      "div",
      { class: `day${isToday ? " today" : ""}` },
      h("div", { class: "day-head" }, dayOf(`${d}T12:00:00Z`)),
      ...items.map((b) =>
        h(
          "a",
          { class: `appt ${b.status}`, href: `#/bookings/${b.id}` },
          h("div", { class: "appt-time" }, `${timeOf(b.startsAt)}–${timeOf(b.endsAt)}`),
          h("div", { class: "appt-title" }, b.customer.name),
          h("div", { class: "appt-sub" }, `${b.service.name} · ${b.staff.name}`),
          b.status !== "confirmed" && badge(b.status.replace("_", " "), b.status),
        ),
      ),
      !items.length && h("div", { class: "muted empty" }, "No appointments"),
    );
  });
  const confirmed = data.data.filter((b) => b.status !== "cancelled");
  const actions = h(
    "div",
    { class: "row filters" },
    h("select", { onchange: (e) => go(`#/calendar?week=${start}${e.target.value ? `&staff=${e.target.value}` : ""}`) }, h("option", { value: "" }, "All staff"), ...team.data.filter((u) => u.isBookable).map((u) => h("option", { value: u.id, selected: u.id === staffFilter }, u.name))),
    h("a", { href: nav(addDays(start, -7)) }, h("button", { class: "secondary small" }, "← Prev")),
    h("a", { href: nav(mondayOf(isoDay(new Date()))) }, h("button", { class: "secondary small" }, "This week")),
    h("a", { href: nav(addDays(start, 7)) }, h("button", { class: "secondary small" }, "Next →")),
    h("a", { href: "#/new-booking" }, h("button", { class: "small" }, "+ New booking")),
  );
  const stats = h(
    "div",
    { class: "stats" },
    h("div", { class: "stat" }, h("div", { class: "stat-n" }, String(confirmed.length)), h("div", { class: "muted" }, "appointments this week")),
    h("div", { class: "stat" }, h("div", { class: "stat-n" }, money(confirmed.reduce((s, b) => s + b.priceCents, 0))), h("div", { class: "muted" }, "booked revenue")),
    h("div", { class: "stat" }, h("div", { class: "stat-n" }, String(confirmed.filter((b) => b.source === "online").length)), h("div", { class: "muted" }, "booked online")),
  );
  mount(shell("calendar", `Week of ${dayOf(`${start}T12:00:00Z`)}`, actions, stats, h("div", { class: "week" }, ...cols)));
}

async function bookingView(id) {
  const b = await api(`/bookings/${id}`);
  const out = h("div");
  const act = (label, fn, cls = "secondary") => h("button", { class: `${cls} small`, onclick: async () => { try { await fn(); render(); } catch (e) { out.replaceChildren(msg(e.message)); } } }, label);
  const notes = h("form", { onsubmit: formHandler(async (v, f) => { await api(`/bookings/${id}`, { method: "PATCH", body: { notes: v.notes || null } }); f.append(msg("Saved", "ok")); }) }, field("Internal notes", h("textarea", { name: "notes" }, b.notes || "")), h("button", { type: "submit", class: "small", style: "margin-top:10px" }, "Save notes"));
  mount(
    shell(
      "calendar",
      `${b.service.name} — ${b.customer.name}`,
      h("a", { href: `#/calendar?week=${mondayOf(isoDay(b.startsAt))}` }, "← Back to calendar"),
      h(
        "div",
        { class: "grid2" },
        h("div", { class: "card" }, notes, out),
        h(
          "div",
          { class: "card" },
          h(
            "div",
            { class: "kv" },
            h("span", { class: "muted" }, "Status"), h("span", {}, badge(b.status.replace("_", " "), b.status)),
            h("span", { class: "muted" }, "When"), h("span", {}, `${dayOf(b.startsAt)}, ${timeOf(b.startsAt)}–${timeOf(b.endsAt)}`),
            h("span", { class: "muted" }, "With"), h("span", {}, b.staff.name),
            h("span", { class: "muted" }, "Price"), h("span", {}, money(b.priceCents)),
            h("span", { class: "muted" }, "Customer"), h("span", {}, b.customer.name, h("br"), h("a", { href: `mailto:${b.customer.email}` }, b.customer.email), b.customer.phone ? [h("br"), b.customer.phone] : null),
            h("span", { class: "muted" }, "Source"), h("span", {}, b.source === "online" ? "Booked online" : "Added by staff"),
          ),
          h(
            "div",
            { class: "row", style: "margin-top:16px" },
            b.status === "confirmed" && act("Mark completed", () => api(`/bookings/${id}`, { method: "PATCH", body: { status: "completed" } })),
            b.status === "confirmed" && act("No-show", () => api(`/bookings/${id}`, { method: "PATCH", body: { status: "no_show" } })),
            b.status === "confirmed" && act("Cancel booking", async () => { if (confirm("Cancel this booking and email the customer?")) await api(`/bookings/${id}/cancel`, { method: "POST", body: { notifyCustomer: true } }); }, "danger"),
            isAdmin() && b.status !== "cancelled" && h("button", { class: "small", onclick: async () => { try { const r = await api(`/bookings/${id}/invoice`, { method: "POST" }); go(`#/invoices/${r.invoiceId}`); } catch (e) { out.replaceChildren(msg(e.message)); } } }, "Create invoice"),
          ),
        ),
      ),
    ),
  );
}

async function newBookingView() {
  const [svc, team] = await Promise.all([api("/services"), api("/users")]);
  const services = svc.data.filter((s) => s.isActive);
  const staff = team.data.filter((u) => u.isBookable && u.isActive);
  const slotSel = h("select", { name: "slot" });
  const status = h("div", { class: "muted", style: "margin-top:6px" });
  const form = h("form", { class: "card", style: "max-width:640px" });
  const refreshSlots = async () => {
    const v = new FormData(form);
    if (!v.get("serviceId") || !v.get("date")) return;
    const r = await api(`/slots?serviceId=${v.get("serviceId")}&date=${v.get("date")}&staffId=${v.get("staffId")}`);
    slotSel.replaceChildren(...r.data.map((s) => h("option", { value: new Date(s.start).toISOString() }, timeOf(s.start))));
    status.textContent = r.data.length ? `${r.data.length} free times` : "No free times in working hours on this day — tick “outside working hours” to force a time.";
  };
  form.addEventListener("submit", formHandler(async (v) => {
    const outside = v.outsideHours === "on";
    const startsAt = outside ? zonedIso(v.date, v.time) : v.slot;
    if (!startsAt) throw new Error("Pick a time");
    const b = await api("/bookings", { method: "POST", body: { serviceId: v.serviceId, staffId: v.staffId, startsAt, outsideHours: outside, notes: v.notes || undefined, customer: { name: v.name, email: v.email, phone: v.phone || undefined } } });
    go(`#/bookings/${b.id}`);
  }));
  form.append(
    h("div", { class: "cols2" },
      h("div", {}, ...field("Service", h("select", { name: "serviceId", onchange: refreshSlots }, ...services.map((s) => h("option", { value: s.id }, `${s.name} (${s.durationMinutes} min, ${money(s.priceCents)})`))))),
      h("div", {}, ...field("Staff", h("select", { name: "staffId", onchange: refreshSlots }, ...staff.map((u) => h("option", { value: u.id, selected: u.id === me.id }, u.name))))),
      h("div", {}, ...field("Date", h("input", { name: "date", type: "date", value: isoDay(new Date()), onchange: refreshSlots }))),
      h("div", {}, ...field("Time", slotSel)),
    ),
    status,
    h("label", { class: "check" }, h("input", { type: "checkbox", name: "outsideHours" }), "Outside working hours, at:"),
    h("input", { name: "time", type: "time", value: "18:00", style: "max-width:160px" }),
    h("h3", {}, "Customer"),
    h("div", { class: "cols2" },
      h("div", {}, ...field("Name", h("input", { name: "name", required: true }))),
      h("div", {}, ...field("Email", h("input", { name: "email", type: "email", required: true }))),
      h("div", {}, ...field("Phone (optional)", h("input", { name: "phone" }))),
    ),
    ...field("Notes (internal)", h("textarea", { name: "notes" })),
    h("button", { type: "submit", style: "margin-top:14px" }, "Book and email confirmation"),
  );
  mount(shell("new", "New booking", null, services.length && staff.length ? form : h("div", { class: "card" }, "Add a service and working hours first.")));
  await refreshSlots();
}

// ───────── customers / services / hours ─────────
async function customersView() {
  const q = query().get("q") || "";
  const data = await api(`/customers?pageSize=100${q ? `&q=${encodeURIComponent(q)}` : ""}`);
  const search = h("form", { class: "row filters", onsubmit: (e) => { e.preventDefault(); go(`#/customers?q=${encodeURIComponent(new FormData(e.target).get("q"))}`); } }, h("input", { name: "q", value: q, placeholder: "Search name or email" }), h("button", { class: "small" }, "Search"));
  mount(shell("customers", "Customers", search, table(["Name", "Email", "Phone", "Customer since"], data.data.map((c) => h("tr", {}, h("td", {}, h("strong", {}, c.name)), h("td", {}, c.email), h("td", { class: "muted" }, c.phone || "—"), h("td", { class: "muted" }, fmt(c.createdAt)))), "No customers yet — they appear here after their first booking.")));
}

async function servicesView() {
  const data = await api("/services");
  const add = isAdmin() && h(
    "form",
    { class: "card row", style: "margin-bottom:16px", onsubmit: formHandler(async (v) => { await api("/services", { method: "POST", body: { name: v.name, durationMinutes: Number(v.duration), bufferMinutes: Number(v.buffer), priceCents: Math.round(Number(v.price) * 100) } }); render(); }) },
    h("input", { name: "name", placeholder: "Service name", required: true, style: "width:220px" }),
    h("input", { name: "duration", type: "number", min: 5, max: 720, value: 60, title: "Duration (min)", style: "width:110px" }),
    h("input", { name: "buffer", type: "number", min: 0, max: 240, value: 0, title: "Buffer after (min)", style: "width:110px" }),
    h("input", { name: "price", type: "number", min: 0, step: "0.01", placeholder: `Price (${org.currency})`, required: true, style: "width:140px" }),
    h("button", { type: "submit" }, "Add service"),
  );
  const rows = data.data.map((s) =>
    h("tr", {},
      h("td", {}, h("strong", {}, s.name), s.description && h("div", { class: "muted" }, s.description)),
      h("td", {}, `${s.durationMinutes} min`), h("td", { class: "muted" }, s.bufferMinutes ? `+${s.bufferMinutes} min` : "—"),
      h("td", {}, money(s.priceCents)),
      h("td", {}, s.isActive ? badge("active", "confirmed") : badge("retired", "cancelled")),
      h("td", {}, isAdmin() && h("button", { class: "secondary small", onclick: async () => { await api(`/services/${s.id}`, { method: "PATCH", body: { isActive: !s.isActive } }); render(); } }, s.isActive ? "Retire" : "Reactivate")),
    ),
  );
  mount(shell("services", "Services", null, add, table(["Service", "Duration", "Buffer", "Price", "Status", ""], rows)));
}

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
async function hoursView() {
  const team = await api("/users");
  const staffId = query().get("staff") || me.id;
  const [rules, timeOff] = await Promise.all([api(`/staff/${staffId}/hours`), api("/time-off")]);
  const byDay = new Map(rules.data.map((r) => [r.weekday, r]));
  const form = h("form", { class: "card", style: "max-width:560px" });
  form.append(
    ...WEEKDAYS.map((name, i) => {
      const r = byDay.get(i + 1);
      return h("div", { class: "hours-row" },
        h("label", { class: "check" }, h("input", { type: "checkbox", name: `on${i + 1}`, checked: !!r }), name),
        h("input", { type: "time", name: `start${i + 1}`, value: r ? minutesToTime(r.startMinute) : "09:00" }),
        h("span", { class: "muted" }, "to"),
        h("input", { type: "time", name: `end${i + 1}`, value: r ? minutesToTime(r.endMinute) : "17:00" }),
      );
    }),
    h("button", { type: "submit", style: "margin-top:14px" }, "Save hours"),
  );
  form.addEventListener("submit", formHandler(async (v, f) => {
    const out = [];
    for (let d = 1; d <= 7; d++) if (v[`on${d}`] === "on") out.push({ weekday: d, startMinute: timeToMinutes(v[`start${d}`]), endMinute: timeToMinutes(v[`end${d}`]) });
    await api(`/staff/${staffId}/hours`, { method: "PUT", body: { rules: out } });
    f.append(msg(`Saved. Times are in ${org.timezone}.`, "ok"));
  }));
  const offForm = h(
    "form",
    { class: "card", style: "max-width:560px;margin-top:16px", onsubmit: formHandler(async (v) => { await api("/time-off", { method: "POST", body: { staffId, startsAt: zonedIso(v.from, "00:00"), endsAt: zonedIso(addDays(v.to, 1), "00:00"), reason: v.reason || undefined } }); render(); }) },
    h("h3", { style: "margin-top:0" }, "Time off"),
    h("div", { class: "row" }, h("input", { type: "date", name: "from", required: true, style: "width:auto" }), h("span", { class: "muted" }, "to"), h("input", { type: "date", name: "to", required: true, style: "width:auto" }), h("input", { name: "reason", placeholder: "Reason (optional)", style: "width:180px" }), h("button", { type: "submit", class: "small" }, "Add")),
    ...timeOff.data.filter((t) => t.staffId === staffId).map((t) => h("div", { class: "row", style: "margin-top:10px" }, h("span", {}, `${dayOf(t.startsAt)} → ${dayOf(new Date(new Date(t.endsAt).getTime() - 1))}`), t.reason && h("span", { class: "muted" }, t.reason), h("button", { class: "secondary small", onclick: async (e) => { e.preventDefault(); await api(`/time-off/${t.id}`, { method: "DELETE" }); render(); } }, "Remove"))),
  );
  const picker = isAdmin() && h("select", { onchange: (e) => go(`#/hours?staff=${e.target.value}`) }, ...team.data.filter((u) => u.isActive).map((u) => h("option", { value: u.id, selected: u.id === staffId }, u.name)));
  mount(shell("hours", "Working hours", picker, form, offForm));
}

// ───────── invoices ─────────
async function invoicesView() {
  const status = query().get("status") || "";
  const data = await api(`/invoices?pageSize=100${status ? `&status=${status}` : ""}`);
  const filters = h("div", { class: "row filters" },
    h("select", { onchange: (e) => go(`#/invoices${e.target.value ? `?status=${e.target.value}` : ""}`) }, ...["", "draft", "issued", "paid", "void"].map((s) => h("option", { value: s, selected: s === status }, s || "All statuses"))),
    h("a", { href: "#/invoices/new" }, h("button", { class: "small" }, "+ New invoice")),
  );
  const rows = data.data.map((i) =>
    h("tr", { class: "click", onclick: () => go(`#/invoices/${i.id}`) },
      h("td", {}, h("strong", {}, i.number || "Draft")), h("td", {}, i.customer.name, h("div", { class: "muted" }, i.customer.email)),
      h("td", { class: "muted" }, i.issueDate || "—"), h("td", { class: "muted" }, i.dueDate || "—"),
      h("td", { class: "num" }, money(i.totalCents, i.currency)), h("td", {}, badge(i.status)),
    ),
  );
  const outstanding = data.data.filter((i) => i.status === "issued").reduce((s, i) => s + i.totalCents, 0);
  mount(shell("invoices", "Invoices", filters, h("div", { class: "stats" }, h("div", { class: "stat" }, h("div", { class: "stat-n" }, money(outstanding)), h("div", { class: "muted" }, "outstanding"))), table(["Number", "Customer", "Issued", "Due", "Total", "Status"], rows, "No invoices yet.")));
}

function lineEditor(lines) {
  const box = h("div", { class: "lines" });
  const addLine = (l = { description: "", quantity: 1, unitPriceCents: 0 }) =>
    box.append(h("div", { class: "line" },
      h("input", { name: "description", placeholder: "Description", value: l.description, required: true }),
      h("input", { name: "quantity", type: "number", step: "0.001", min: "0.001", value: l.quantity, title: "Quantity" }),
      h("input", { name: "unitPrice", type: "number", step: "0.01", min: "0", value: (l.unitPriceCents / 100).toFixed(2), title: `Unit price (${org.currency}, excl. VAT)` }),
      h("input", { name: "vat", type: "number", step: "0.01", min: "0", max: "100", value: ((l.taxRateBps ?? org.taxRateBps) / 100).toString(), title: "VAT %" }),
      h("button", { type: "button", class: "secondary small", onclick: (e) => e.target.closest(".line").remove() }, "✕"),
    ));
  (lines.length ? lines : [undefined]).forEach((l) => addLine(l));
  const read = () => [...box.querySelectorAll(".line")].map((row) => {
    const v = (n) => row.querySelector(`[name=${n}]`).value;
    return { description: v("description"), quantity: Number(v("quantity")), unitPriceCents: Math.round(Number(v("unitPrice")) * 100), taxRateBps: Math.round(Number(v("vat")) * 100) };
  });
  return { el: h("div", {}, h("div", { class: "line head muted" }, h("span", {}, "Description"), h("span", {}, "Qty"), h("span", {}, "Unit price"), h("span", {}, "VAT %"), h("span")), box, h("button", { type: "button", class: "secondary small", style: "margin-top:8px", onclick: () => addLine() }, "+ Add line")), read };
}

function newInvoiceView() {
  const editor = lineEditor([]);
  const form = h("form", { class: "card", style: "max-width:820px", onsubmit: formHandler(async (v) => { const inv = await api("/invoices", { method: "POST", body: { customer: { name: v.name, email: v.email }, lines: editor.read(), notes: v.notes || undefined } }); go(`#/invoices/${inv.id}`); }) },
    h("div", { class: "cols2" }, h("div", {}, ...field("Customer name", h("input", { name: "name", required: true }))), h("div", {}, ...field("Customer email", h("input", { name: "email", type: "email", required: true })))),
    h("label", {}, "Lines"), editor.el,
    ...field("Notes (printed on the invoice)", h("textarea", { name: "notes" })),
    h("button", { type: "submit", style: "margin-top:14px" }, "Save draft"),
  );
  mount(shell("invoices", "New invoice", h("a", { href: "#/invoices" }, "← All invoices"), form));
}

async function invoiceView(id) {
  const inv = await api(`/invoices/${id}`);
  const out = h("div");
  const act = (label, fn, cls = "") => h("button", { class: `${cls} small`, onclick: async () => { try { await fn(); render(); } catch (e) { out.replaceChildren(msg(e.message)); } } }, label);
  const m = (c) => money(c, inv.currency);
  const paper = h("div", { class: "card invoice" },
    h("div", { class: "inv-head" },
      h("div", {}, h("div", { class: "inv-seller" }, org.legalName || org.name), org.address && h("div", { class: "muted" }, org.address), org.taxId && h("div", { class: "muted" }, `Tax ID: ${org.taxId}`)),
      h("div", { class: "inv-meta" }, h("div", { class: "inv-no" }, inv.number ? `Invoice ${inv.number}` : "Draft invoice"), badge(inv.status), inv.issueDate && h("div", { class: "muted" }, `Issued ${inv.issueDate} · Due ${inv.dueDate}`)),
    ),
    h("div", { class: "muted", style: "margin:18px 0 6px" }, "Bill to"), h("div", {}, h("strong", {}, inv.customer.name), h("br"), inv.customer.email),
    h("table", { style: "margin-top:18px" },
      h("thead", {}, h("tr", {}, ...["Description", "Qty", "Unit price", "VAT", "Net"].map((c) => h("th", {}, c)))),
      h("tbody", {}, ...inv.lines.map((l) => h("tr", {}, h("td", {}, l.description), h("td", { class: "num" }, String(l.quantity)), h("td", { class: "num" }, m(l.unitPriceCents)), h("td", { class: "num" }, `${l.taxRateBps / 100}%`), h("td", { class: "num" }, m(l.netCents))))),
    ),
    h("div", { class: "totals" }, h("span", {}, "Subtotal"), h("span", {}, m(inv.subtotalCents)), h("span", {}, "VAT"), h("span", {}, m(inv.taxCents)), h("strong", {}, "Total"), h("strong", {}, m(inv.totalCents))),
    inv.notes && h("p", { class: "muted" }, inv.notes),
    inv.paidAt && h("p", { class: "msg ok" }, `Paid ${fmt(inv.paidAt)}${inv.paymentReference ? ` · ref ${inv.paymentReference}` : ""}`),
  );
  const actions = h("div", { class: "row", style: "margin-top:14px" },
    inv.status === "draft" && act("Issue & email", () => api(`/invoices/${id}/issue`, { method: "POST" })),
    inv.status === "issued" && act("Mark as paid", () => { const ref = prompt("Payment reference (optional)") || undefined; return api(`/invoices/${id}/mark-paid`, { method: "POST", body: { reference: ref } }); }),
    (inv.status === "draft" || inv.status === "issued") && act(inv.status === "draft" ? "Delete draft" : "Void invoice", async () => { if (!confirm(inv.status === "draft" ? "Delete this draft?" : "Void this invoice? Its number stays reserved.")) return; await api(`/invoices/${id}/void`, { method: "POST" }); if (inv.status === "draft") go("#/invoices"); }, "danger"),
  );
  mount(shell("invoices", inv.number || "Draft invoice", h("a", { href: "#/invoices" }, "← All invoices"), paper, actions, out));
}

// ───────── team / audit / privacy / settings ─────────
async function teamView() {
  const users = await api("/users");
  const invite = isAdmin() && h(
    "form",
    { class: "card row", style: "margin-bottom:16px", onsubmit: formHandler(async (v) => { await api("/users/invite", { method: "POST", body: v }); render(); }) },
    h("input", { name: "email", type: "email", placeholder: "colleague@business.com", required: true, style: "width:280px" }),
    h("select", { name: "role", style: "width:auto" }, h("option", { value: "staff" }, "Staff"), me.role === "owner" && h("option", { value: "admin" }, "Admin")),
    h("button", { type: "submit" }, "Send invite"),
  );
  const rows = users.data.map((u) =>
    h("tr", {},
      h("td", {}, h("strong", {}, u.name), h("div", { class: "muted" }, u.email)),
      h("td", {}, badge(u.role)),
      h("td", {}, u.invitePending ? badge("invited", "pending") : u.isActive ? badge("active", "confirmed") : badge("deactivated", "cancelled")),
      h("td", {}, isAdmin() ? h("label", { class: "check" }, h("input", { type: "checkbox", checked: u.isBookable, onchange: async (e) => { await api(`/users/${u.id}`, { method: "PATCH", body: { isBookable: e.target.checked } }); } }), "takes bookings") : u.isBookable ? "yes" : "no"),
      h("td", {}, isAdmin() && u.id !== me.id && u.role !== "owner" && h("button", { class: "secondary small", onclick: async () => { await api(`/users/${u.id}`, { method: "PATCH", body: { isActive: !u.isActive } }); render(); } }, u.isActive ? "Deactivate" : "Reactivate")),
    ),
  );
  mount(shell("team", "Team", null, invite, table(["Member", "Role", "Status", "Bookable", ""], rows)));
}

async function auditView() {
  const data = await api("/audit?pageSize=50");
  const rows = data.data.map((e) => h("tr", {}, h("td", { class: "muted" }, fmt(e.createdAt)), h("td", {}, h("code", {}, e.action)), h("td", { class: "muted" }, e.targetType ? `${e.targetType} ${e.targetId?.slice(0, 8)}` : ""), h("td", { class: "muted" }, e.ip || "")));
  mount(shell("audit", "Audit log", h("span", { class: "muted" }, `${data.meta.total} events`), table(["When", "Action", "Target", "IP"], rows)));
}

function privacyView() {
  const out = h("pre", { class: "card", style: "white-space:pre-wrap;font-size:12px;max-height:360px;overflow:auto;display:none" });
  const run = (path, confirmText) => async (e) => {
    const email = new FormData(e.target.form).get("email");
    if (confirmText && !confirm(confirmText.replace("{email}", email))) return;
    const r = await api(path, { method: "POST", body: { email } }).catch((err) => ({ error: err.message }));
    out.style.display = "block";
    out.textContent = JSON.stringify(r, null, 2);
  };
  const form = h("form", { class: "card", style: "max-width:640px" },
    h("p", { class: "muted", style: "margin-top:0" }, "Handle customer data-subject requests (GDPR Art. 15 & 17, KVKK Art. 11). Erasure cancels future bookings and anonymises the customer. Issued invoices keep their billing details because tax law requires you to retain them."),
    ...field("Customer email", h("input", { name: "email", type: "email", required: true })),
    h("div", { class: "row", style: "margin-top:14px" },
      h("button", { type: "button", class: "secondary", onclick: run("/privacy/customers/export") }, "Export data"),
      h("button", { type: "button", class: "danger", onclick: run("/privacy/customers/erase", "Erase personal data for {email}? This cannot be undone.") }, "Erase data"),
    ),
  );
  mount(shell("privacy", "Privacy requests", null, form, h("div", { style: "height:14px" }), out));
}

function settingsView() {
  const dis = !isAdmin();
  const num = (name, value, min, max, label) => h("div", {}, ...field(label, h("input", { name, type: "number", min, max, value, disabled: dis })));
  const orgForm = h(
    "form",
    {
      class: "card", style: "max-width:720px;margin-bottom:16px",
      onsubmit: formHandler(async (v, f) => {
        org = await api("/org", { method: "PATCH", body: {
          name: v.name, timezone: v.timezone, currency: v.currency.toUpperCase(), taxRateBps: Math.round(Number(v.vat) * 100),
          legalName: v.legalName || null, taxId: v.taxId || null, address: v.address || null, invoicePrefix: v.invoicePrefix.toUpperCase(),
          settings: { minNoticeMinutes: Number(v.minNoticeMinutes), maxAdvanceDays: Number(v.maxAdvanceDays), cancellationHours: Number(v.cancellationHours), paymentTermsDays: Number(v.paymentTermsDays), retentionDays: Number(v.retentionDays) },
        } });
        f.append(msg("Saved", "ok"));
      }),
    },
    h("h3", { style: "margin-top:0" }, "Business"),
    ...field("Public booking page", h("input", { value: `${location.origin}/book.html#${org.slug}`, readonly: true })),
    h("div", { class: "cols2" },
      h("div", {}, ...field("Name", h("input", { name: "name", value: org.name, disabled: dis }))),
      h("div", {}, ...field("Time zone (IANA)", h("input", { name: "timezone", value: org.timezone, disabled: dis }))),
      h("div", {}, ...field("Legal name (on invoices)", h("input", { name: "legalName", value: org.legalName || "", disabled: dis }))),
      h("div", {}, ...field("Tax ID / VKN", h("input", { name: "taxId", value: org.taxId || "", disabled: dis }))),
    ),
    ...field("Address", h("input", { name: "address", value: org.address || "", disabled: dis })),
    h("h3", {}, "Booking rules"),
    h("div", { class: "cols3" },
      num("minNoticeMinutes", org.settings.minNoticeMinutes, 0, 10080, "Minimum notice (min)"),
      num("maxAdvanceDays", org.settings.maxAdvanceDays, 1, 365, "Book up to (days ahead)"),
      num("cancellationHours", org.settings.cancellationHours, 0, 720, "Online cancellation until (h before)"),
    ),
    h("h3", {}, "Invoicing"),
    h("div", { class: "cols3" },
      h("div", {}, ...field("Currency", h("input", { name: "currency", value: org.currency, maxlength: 3, disabled: dis }))),
      h("div", {}, ...field("Default VAT %", h("input", { name: "vat", type: "number", step: "0.01", min: 0, max: 100, value: org.taxRateBps / 100, disabled: dis }))),
      h("div", {}, ...field("Invoice prefix", h("input", { name: "invoicePrefix", value: org.invoicePrefix, disabled: dis }))),
      num("paymentTermsDays", org.settings.paymentTermsDays, 0, 365, "Payment terms (days)"),
      num("retentionDays", org.settings.retentionDays, 0, 3650, "Purge inactive customers after (days, 0 = never)"),
    ),
    isAdmin() && h("button", { type: "submit", style: "margin-top:14px" }, "Save settings"),
  );
  const mine = h("div", { class: "card", style: "max-width:720px" },
    h("h3", { style: "margin-top:0" }, "Your data"),
    h("p", { class: "muted" }, "Download a copy of everything Slotwise stores about you."),
    h("button", { class: "secondary", onclick: async () => { const res = await api("/me/export", { raw: true }); const blob = await res.blob(); const a = h("a", { href: URL.createObjectURL(blob), download: "slotwise-my-data.json" }); a.click(); } }, "Export my data"),
  );
  mount(shell("settings", "Settings", null, orgForm, mine));
}

// ───────── router ─────────
const publicRoutes = {
  "#/login": loginView,
  "#/signup": signupView,
  "#/forgot": forgotView,
  "#/reset-password": () =>
    tokenFormView("Choose a new password", "All other sessions will be signed out.", "/auth/reset-password", field("New password (12+ characters)", h("input", { name: "password", type: "password", minlength: 12, required: true, autocomplete: "new-password" })), (_r, f) => {
      f.replaceChildren(msg("Password updated. You can sign in now.", "ok"), h("a", { href: "#/login" }, "Sign in →"));
    }),
  "#/accept-invite": () =>
    tokenFormView("Join your team", "Set your name and password to accept the invitation.", "/auth/accept-invite", [field("Your name", h("input", { name: "name", required: true })), field("Password (12+ characters)", h("input", { name: "password", type: "password", minlength: 12, required: true, autocomplete: "new-password" }))], async (r) => {
      accessToken = r.accessToken;
      await loadSession();
      go("#/calendar");
    }),
  "#/verify-email": verifyEmailView,
};

async function render() {
  const [path] = (location.hash || "#/calendar").split("?");
  try {
    if (publicRoutes[path]) return await publicRoutes[path]();
    if (!accessToken && !(await refresh())) return go("#/login");
    if (!me) await loadSession();
    if (path === "#/logout") {
      await api("/auth/logout", { method: "POST" }).catch(() => {});
      accessToken = me = org = null;
      return go("#/login");
    }
    if (path.startsWith("#/bookings/")) return await bookingView(path.slice("#/bookings/".length));
    if (path === "#/invoices/new") return newInvoiceView();
    if (path.startsWith("#/invoices/")) return await invoiceView(path.slice("#/invoices/".length));
    const views = { "#/calendar": calendarView, "#/new-booking": newBookingView, "#/customers": customersView, "#/services": servicesView, "#/hours": hoursView, "#/invoices": invoicesView, "#/team": teamView, "#/audit": auditView, "#/privacy": privacyView, "#/settings": settingsView };
    await (views[path] || calendarView)();
  } catch (err) {
    mount(h("div", { class: "main" }, h("div", { class: "card" }, h("h3", {}, "Something went wrong"), h("p", {}, err.message), h("a", { href: "#/calendar" }, "Back to calendar"))));
  }
}

window.addEventListener("hashchange", render);
render();
