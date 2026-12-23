// Slotwise public booking page: /book.html#<business-slug>, and #manage=<token> for the customer's private link.
const API = "/api/v1/public";
const root = document.getElementById("app");

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else if (k === "style") el.style.cssText = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const mount = (...n) => root.replaceChildren(h("main", { class: "book-wrap" }, ...n, h("p", { class: "powered" }, "Powered by Slotwise")));
const msg = (text, kind = "error") => h("div", { class: `msg ${kind}` }, text);

let fieldId = 0;
const field = (label, input) => { input.id = `f${++fieldId}`; return [h("label", { for: input.id }, label), input]; };

/** "Add to calendar" for Google, and a file for Apple Calendar and Outlook. */
function calendarLinks({ title, location, start, end }) {
  const stamp = (d) => new Date(d).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const google = `https://calendar.google.com/calendar/render?${new URLSearchParams({ action: "TEMPLATE", text: title, dates: `${stamp(start)}/${stamp(end)}`, ...(location ? { location } : {}) })}`;
  const esc = (s) => s.replace(/([\\;,])/g, "\\$1").replace(/\r?\n/g, "\\n");
  const save = () => {
    const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Slotwise//Booking//EN", "BEGIN:VEVENT", `UID:${crypto.randomUUID()}@slotwise`, `DTSTAMP:${stamp(new Date())}`, `DTSTART:${stamp(start)}`, `DTEND:${stamp(end)}`, `SUMMARY:${esc(title)}`, location && `LOCATION:${esc(location)}`, "END:VEVENT", "END:VCALENDAR"].filter(Boolean).join("\r\n");
    const url = URL.createObjectURL(new Blob([ics], { type: "text/calendar" }));
    h("a", { href: url, download: "appointment.ics" }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return [h("a", { class: "btn secondary small", href: google, target: "_blank", rel: "noopener" }, "Add to Google Calendar"), h("button", { type: "button", class: "secondary small", onclick: save }, "Apple or Outlook")];
}

/** A strip of the next days, starting at `from`. */
const dayStrip = (days, chosen, pick) => h("div", { class: "days", role: "group", "aria-label": "Day" }, ...days.map((d) => h("button", { type: "button", class: d === chosen ? "day-btn on" : "day-btn", "aria-pressed": d === chosen ? "true" : "false", onclick: () => pick(d) }, dayLabel(d))));

async function call(path, opts = {}) {
  const res = await fetch(API + path, { ...opts, headers: opts.body ? { "content-type": "application/json" } : {} });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Request failed (${res.status})`);
  return data;
}

let biz, slug;
const state = { service: null, date: null, slot: null, staffId: "" };
const money = (c) => new Intl.NumberFormat("en-GB", { style: "currency", currency: biz.currency }).format(c / 100);
const time = (d) => new Intl.DateTimeFormat("en-GB", { timeZone: biz.timezone, hour: "2-digit", minute: "2-digit" }).format(new Date(d));
const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: biz.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const addDays = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dayLabel = (iso) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${iso}T12:00:00Z`));

function header(step) {
  return h("div", { class: "book-head" },
    h("h1", {}, biz.name),
    biz.address && h("div", { class: "muted" }, biz.address),
    h("div", { class: "steps" }, ...["Service", "Time", "Details"].map((s, i) => h("span", { class: i === step ? "on" : i < step ? "done" : "" }, `${i + 1}. ${s}`))),
  );
}

function servicesStep() {
  mount(header(0), h("div", { class: "card" },
    h("h2", {}, "Choose a service"),
    ...biz.services.map((s) => h("button", { class: "svc", onclick: () => { state.service = s; state.date = todayIso(); timeStep(); } },
      h("div", {}, h("strong", {}, s.name), s.description && h("div", { class: "muted" }, s.description)),
      h("div", { class: "svc-meta" }, h("div", {}, money(s.priceCents)), h("div", { class: "muted" }, `${s.durationMinutes} min`)),
    )),
    !biz.services.length && h("p", { class: "muted" }, "This business has no services open for online booking yet."),
  ));
}

async function timeStep() {
  const days = Array.from({ length: 14 }, (_, i) => addDays(todayIso(), i));
  const slotsBox = h("div", { class: "slots" }, h("p", { class: "muted" }, "Loading times…"));
  const staffSel = biz.staff.length > 1 && h("select", { "aria-label": "Who with", onchange: (e) => { state.staffId = e.target.value; load(); } }, h("option", { value: "" }, "Anyone available"), ...biz.staff.map((s) => h("option", { value: s.id, selected: s.id === state.staffId }, s.name)));
  const dayBar = dayStrip(days, state.date, (d) => { state.date = d; timeStep(); });
  mount(header(1), h("div", { class: "card" },
    h("button", { class: "link", onclick: servicesStep }, "← Services"),
    h("h2", {}, `${state.service.name} · ${state.service.durationMinutes} min · ${money(state.service.priceCents)}`),
    staffSel, dayBar, slotsBox,
    h("p", { class: "muted" }, `Times shown in ${biz.timezone}.`),
  ));
  async function load() {
    try {
      const r = await call(`/${slug}/availability?serviceId=${state.service.id}&date=${state.date}${state.staffId ? `&staffId=${state.staffId}` : ""}`);
      slotsBox.replaceChildren(...(r.slots.length ? r.slots.map((s) => h("button", { class: "slot", onclick: () => { state.slot = s; detailsStep(); } }, time(s.start))) : [h("p", { class: "muted" }, "No free times on this day. Try another date.")]));
    } catch (e) {
      slotsBox.replaceChildren(msg(e.message));
    }
  }
  load();
}

function detailsStep() {
  const form = h("form", { class: "card" });
  form.append(
    h("button", { type: "button", class: "link", onclick: timeStep }, "← Times"),
    h("h2", {}, `${state.service.name}, ${dayLabel(state.date)} at ${time(state.slot.start)}`),
    ...field("Your name", h("input", { name: "name", required: true, autocomplete: "name" })),
    ...field("Email", h("input", { name: "email", type: "email", required: true, autocomplete: "email" })),
    ...field("Phone (optional)", h("input", { name: "phone", type: "tel", autocomplete: "tel" })),
    ...field("Anything we should know? (optional)", h("textarea", { name: "notes", maxlength: 500 })),
    // Honeypot for bots: hidden from people and screen readers.
    h("input", { name: "website", tabindex: "-1", autocomplete: "off", "aria-hidden": "true", class: "hp" }),
    h("label", { class: "check" }, h("input", { type: "checkbox", name: "consent", required: true }), `I agree that ${biz.name} stores my details to manage this booking. You can ask for a copy or deletion at any time.`),
    h("button", { type: "submit", class: "full" }, "Confirm booking"),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    form.querySelector(".msg")?.remove();
    const v = Object.fromEntries(new FormData(form));
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      const r = await call(`/${slug}/bookings`, {
        method: "POST",
        body: JSON.stringify({ serviceId: state.service.id, staffId: state.slot.staffIds.length === 1 || state.staffId ? state.staffId || state.slot.staffIds[0] : undefined, startsAt: state.slot.start, name: v.name, email: v.email, phone: v.phone || undefined, notes: v.notes || undefined, website: v.website || undefined, consent: v.consent === "on" }),
      });
      mount(header(3), h("div", { class: "card done" }, h("div", { class: "tick" }, "✓"), h("h2", {}, "You're booked"), h("p", {}, r.when), h("p", { class: "muted" }, r.message),
        h("div", { class: "done-actions" }, ...calendarLinks({ title: `${state.service.name}, ${biz.name}`, location: biz.address, start: r.startsAt, end: new Date(new Date(r.startsAt).getTime() + state.service.durationMinutes * 60_000) }))));
    } catch (err) {
      form.append(msg(err.message));
      btn.disabled = false;
    }
  });
  mount(header(2), form);
}

async function manageView(token) {
  function moveView(b) {
    const zone = { timeZone: b.timezone };
    const today = new Intl.DateTimeFormat("en-CA", { ...zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const days = Array.from({ length: 14 }, (_, i) => addDays(today, i));
    const at = (d) => new Intl.DateTimeFormat("en-GB", { ...zone, hour: "2-digit", minute: "2-digit" }).format(new Date(d));
    const show = async (day) => {
      const box = h("div", { class: "slots", role: "group", "aria-label": "Free times" }, h("p", { class: "muted" }, "Loading times…"));
      const note = h("div");
      mount(h("div", { class: "book-head" }, h("h1", {}, "Move your booking")), h("div", { class: "card" },
        h("button", { class: "link", onclick: () => render(b) }, "← Keep my time"),
        h("p", {}, `${b.service} with ${b.staff}, now ${b.when}`),
        dayStrip(days, day, show), box, note,
        h("p", { class: "muted" }, `Times shown in ${b.timezone}.`)));
      const confirmMove = (s) => note.replaceChildren(h("p", {}, "Move to ", h("strong", {}, `${dayLabel(day)}, ${at(s.start)}`), "?"), h("button", { onclick: async (e) => {
        e.target.disabled = true;
        try { render(await call(`/bookings/${token}/move`, { method: "POST", body: JSON.stringify({ startsAt: s.start }) }), msg("Your booking is moved. We've emailed you an updated invite.", "ok")); }
        catch (err) { note.replaceChildren(msg(err.message)); }
      } }, "Move booking"));
      try {
        const { slots } = await call(`/bookings/${token}/availability?date=${day}`);
        box.replaceChildren(...(slots.length ? slots.map((s) => h("button", { class: "slot", onclick: () => confirmMove(s) }, at(s.start))) : [h("p", { class: "muted" }, "No free times on this day. Try another date.")]));
      } catch (err) { box.replaceChildren(msg(err.message)); }
    };
    show(days[1]);
  }
  const render = (b, note) =>
    mount(h("div", { class: "book-head" }, h("h1", {}, b.business)), h("div", { class: "card" },
      h("h2", {}, `${b.service} with ${b.staff}`),
      h("p", {}, b.when),
      h("p", {}, h("span", { class: `badge ${b.status}` }, b.status)),
      note,
      b.status === "confirmed" && h("div", { class: "manage-actions" }, ...calendarLinks({ title: `${b.service}, ${b.business}`, start: b.startsAt, end: b.endsAt })),
      b.canCancel && h("div", { class: "manage-actions" }, h("button", { onclick: () => moveView(b) }, "Move booking"), h("button", { class: "danger", onclick: async (e) => { if (!confirm("Cancel this booking?")) return; e.target.disabled = true; try { render(await call(`/bookings/${token}/cancel`, { method: "POST" }), msg("Your booking is cancelled. We've emailed you a confirmation.", "ok")); } catch (err) { render(b, msg(err.message)); } } }, "Cancel booking")),
      !b.canCancel && b.status === "confirmed" && h("p", { class: "muted" }, `Online changes closed ${new Date(b.cancelDeadline).toLocaleString()}. Please contact ${b.business}.`),
    ));
  try {
    render(await call(`/bookings/${token}`));
  } catch (e) {
    mount(h("div", { class: "card" }, h("h1", {}, "Booking not found"), h("p", { class: "muted" }, "This link is invalid or the booking was removed.")));
  }
}

async function start() {
  const hash = location.hash.slice(1);
  if (hash.startsWith("manage=")) return manageView(hash.slice("manage=".length));
  slug = hash;
  if (!/^[a-z0-9-]{1,60}$/.test(slug)) return mount(h("div", { class: "card" }, h("h1", {}, "Business not found"), h("p", { class: "muted" }, "Check the booking link you were given.")));
  try {
    biz = await call(`/${slug}`);
    document.title = `Book with ${biz.name}`;
    servicesStep();
  } catch (e) {
    mount(h("div", { class: "card" }, h("h1", {}, "Business not found"), h("p", { class: "muted" }, e.message)));
  }
}
window.addEventListener("hashchange", start);
start();
