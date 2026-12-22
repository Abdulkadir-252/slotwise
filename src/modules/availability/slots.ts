import { DateTime } from "luxon";

export interface Rule {
  staffId: string;
  weekday: number; // ISO 1..7
  startMinute: number;
  endMinute: number;
}

export interface Busy {
  staffId: string;
  start: Date;
  end: Date;
}

export interface SlotQuery {
  /** Calendar date in the organisation's time zone, YYYY-MM-DD. */
  date: string;
  timezone: string;
  durationMinutes: number;
  bufferMinutes: number;
  rules: Rule[];
  busy: Busy[];
  now: Date;
  minNoticeMinutes: number;
  maxAdvanceDays: number;
  stepMinutes?: number;
}

export interface Slot {
  start: Date;
  end: Date;
  staffIds: string[];
}

/**
 * Pure availability calculation: weekly rules minus bookings and time off,
 * respecting notice and advance-booking limits. Wall-clock times are built in
 * the organisation's time zone, so daylight-saving changes are handled.
 */
export function computeSlots(q: SlotQuery): Slot[] {
  const step = q.stepMinutes ?? 15;
  const day = DateTime.fromISO(q.date, { zone: q.timezone });
  if (!day.isValid) return [];
  const earliest = q.now.getTime() + q.minNoticeMinutes * 60_000;
  const latest = DateTime.fromJSDate(q.now, { zone: q.timezone }).startOf("day").plus({ days: q.maxAdvanceDays + 1 }).toMillis();

  const at = (minute: number) =>
    DateTime.fromObject({ year: day.year, month: day.month, day: day.day, hour: Math.floor(minute / 60), minute: minute % 60 }, { zone: q.timezone });

  const byStart = new Map<number, Slot>();
  for (const rule of q.rules) {
    if (rule.weekday !== day.weekday) continue;
    const busy = q.busy.filter((b) => b.staffId === rule.staffId);
    for (let m = rule.startMinute; m + q.durationMinutes <= rule.endMinute; m += step) {
      const start = at(m);
      // A wall-clock time skipped by a DST jump resolves to a different hour; skip it.
      if (start.hour * 60 + start.minute !== m) continue;
      const startMs = start.toMillis();
      const endMs = startMs + q.durationMinutes * 60_000;
      const blockedMs = endMs + q.bufferMinutes * 60_000;
      if (startMs < earliest || startMs >= latest) continue;
      const clash = busy.some((b) => startMs < b.end.getTime() && b.start.getTime() < blockedMs);
      if (clash) continue;
      const slot = byStart.get(startMs) ?? { start: new Date(startMs), end: new Date(endMs), staffIds: [] };
      if (!slot.staffIds.includes(rule.staffId)) slot.staffIds.push(rule.staffId);
      byStart.set(startMs, slot);
    }
  }
  return [...byStart.values()].sort((a, b) => a.start.getTime() - b.start.getTime());
}

export function formatWhen(d: Date, timezone: string): string {
  return `${DateTime.fromJSDate(d, { zone: timezone }).toFormat("ccc d LLL yyyy, HH:mm")} (${timezone})`;
}

/** The org-local calendar date of an instant, YYYY-MM-DD. */
export function localDate(d: Date, timezone: string): string {
  return DateTime.fromJSDate(d, { zone: timezone }).toISODate()!;
}
