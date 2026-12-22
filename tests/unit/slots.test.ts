import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";
import { computeSlots, formatWhen, localDate, type SlotQuery } from "../../src/modules/availability/slots.js";

const base: SlotQuery = {
  date: "2027-01-04", // a Monday
  timezone: "Europe/Istanbul",
  durationMinutes: 60,
  bufferMinutes: 0,
  rules: [{ staffId: "a", weekday: 1, startMinute: 9 * 60, endMinute: 12 * 60 }],
  busy: [],
  now: new Date("2027-01-01T00:00:00Z"),
  minNoticeMinutes: 0,
  maxAdvanceDays: 60,
};
const local = (d: Date, tz = "Europe/Istanbul") => DateTime.fromJSDate(d, { zone: tz }).toFormat("HH:mm");

describe("computeSlots", () => {
  it("returns 15-minute steps inside working hours, in the organisation's time zone", () => {
    const slots = computeSlots(base);
    expect(slots.map((s) => local(s.start))).toEqual(["09:00", "09:15", "09:30", "09:45", "10:00", "10:15", "10:30", "10:45", "11:00"]);
    expect(slots[0]!.start.toISOString()).toBe("2027-01-04T06:00:00.000Z"); // UTC+3
    expect(slots[0]!.end.getTime() - slots[0]!.start.getTime()).toBe(3_600_000);
  });

  it("returns nothing on days without rules", () => {
    expect(computeSlots({ ...base, date: "2027-01-05" })).toEqual([]);
    expect(computeSlots({ ...base, date: "not-a-date" })).toEqual([]);
  });

  it("removes slots that overlap a booking, counting the buffer after each appointment", () => {
    const busy = [{ staffId: "a", start: new Date("2027-01-04T07:00:00Z"), end: new Date("2027-01-04T08:00:00Z") }]; // 10:00–11:00 local
    expect(computeSlots({ ...base, busy }).map((s) => local(s.start))).toEqual(["09:00", "11:00"]);
    // With a 15-minute buffer, 09:00–10:15 would run into the 10:00 booking.
    expect(computeSlots({ ...base, busy, bufferMinutes: 15 }).map((s) => local(s.start))).toEqual(["11:00"]);
  });

  it("applies minimum notice and the booking window", () => {
    const now = new Date("2027-01-04T06:20:00Z"); // 09:20 local
    const slots = computeSlots({ ...base, now, minNoticeMinutes: 60 });
    expect(local(slots[0]!.start)).toBe("10:30");
    expect(computeSlots({ ...base, now: new Date("2026-12-01T00:00:00Z"), maxAdvanceDays: 10 })).toEqual([]);
  });

  it("merges staff who are free at the same time", () => {
    const rules = [...base.rules, { staffId: "b", weekday: 1, startMinute: 10 * 60, endMinute: 11 * 60 }];
    const slots = computeSlots({ ...base, rules });
    expect(slots.find((s) => local(s.start) === "10:00")!.staffIds.sort()).toEqual(["a", "b"]);
    expect(slots.find((s) => local(s.start) === "09:00")!.staffIds).toEqual(["a"]);
  });

  it("skips wall-clock times that do not exist on a DST change day", () => {
    // Europe/London jumps from 01:00 to 02:00 on 28 March 2027.
    const slots = computeSlots({
      ...base,
      date: "2027-03-28",
      now: new Date("2027-03-20T00:00:00Z"),
      timezone: "Europe/London",
      durationMinutes: 30,
      rules: [{ staffId: "a", weekday: 7, startMinute: 0, endMinute: 180 }],
    });
    const times = slots.map((s) => local(s.start, "Europe/London"));
    expect(times.some((t) => t.startsWith("01:"))).toBe(false);
    expect(times).toContain("00:45");
    expect(times).toContain("02:00");
    expect(new Set(slots.map((s) => s.start.getTime())).size).toBe(slots.length);
  });
});

describe("date helpers", () => {
  it("formats and localises instants", () => {
    const d = new Date("2027-01-04T21:30:00Z");
    expect(localDate(d, "Europe/Istanbul")).toBe("2027-01-05");
    expect(localDate(d, "UTC")).toBe("2027-01-04");
    expect(formatWhen(d, "Europe/Istanbul")).toContain("00:30");
  });
});
