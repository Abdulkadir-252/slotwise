import { describe, expect, it } from "vitest";
import { buildIcs } from "../../src/lib/ics.js";
import { formatMoney, invoiceTotals, lineTotals, roundHalfUp } from "../../src/lib/money.js";

describe("money", () => {
  it("rounds half away from zero", () => {
    expect(roundHalfUp(2.5)).toBe(3);
    expect(roundHalfUp(-2.5)).toBe(-3);
    expect(roundHalfUp(2.4999)).toBe(2);
    expect(roundHalfUp(1.005 * 100)).toBe(101);
  });

  it("computes line and invoice totals in integer minor units", () => {
    expect(lineTotals({ quantity: 1.5, unitPriceCents: 333, taxRateBps: 2000 })).toEqual({ netCents: 500, taxCents: 100 });
    expect(lineTotals({ quantity: 0.1, unitPriceCents: 3, taxRateBps: 1000 })).toEqual({ netCents: 0, taxCents: 0 });
    const t = invoiceTotals([
      { quantity: 1, unitPriceCents: 50_000, taxRateBps: 2000 },
      { quantity: 3, unitPriceCents: 1_999, taxRateBps: 1000 },
    ]);
    expect(t).toEqual({ subtotalCents: 55_997, taxCents: 10_000 + 600, totalCents: 66_597 });
  });

  it("formats currency amounts", () => {
    expect(formatMoney(123_456, "EUR")).toBe("€1,234.56");
    expect(formatMoney(50_000, "TRY")).toContain("500.00");
  });
});

describe("ics", () => {
  const ev = {
    uid: "b1@slotwise",
    start: new Date("2027-01-04T07:00:00Z"),
    end: new Date("2027-01-04T08:00:00Z"),
    summary: "Haircut, with Ayşe; at Studio",
    description: "Line one\nLine two " + "x".repeat(120),
    organizerName: "Studio",
    organizerEmail: "bookings@studio.test",
  };

  it("builds a valid, folded and escaped calendar invite", () => {
    const ics = buildIcs(ev);
    expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(ics.trimEnd().endsWith("END:VCALENDAR")).toBe(true);
    expect(ics).toContain("METHOD:REQUEST");
    expect(ics).toContain("DTSTART:20270104T070000Z");
    expect(ics).toContain("SUMMARY:Haircut\\, with Ayşe\\; at Studio");
    expect(ics).toContain("Line one\\nLine two");
    expect(ics.split("\n").every((l) => !l.includes("\r") || l.endsWith("\r"))).toBe(true);
    for (const line of ics.split("\r\n")) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
  });

  it("supports cancellation with a higher sequence", () => {
    const ics = buildIcs({ ...ev, method: "CANCEL", sequence: 1 });
    expect(ics).toContain("METHOD:CANCEL");
    expect(ics).toContain("STATUS:CANCELLED");
    expect(ics).toContain("SEQUENCE:1");
  });
});
