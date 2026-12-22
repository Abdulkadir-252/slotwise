/**
 * Money is stored as integer minor units (kuruş / cents) and tax rates as
 * basis points (20% = 2000), so no floating-point error can reach an invoice.
 */
export interface LineInput {
  quantity: number; // up to 3 decimals, e.g. 1.5 hours
  unitPriceCents: number;
  taxRateBps: number;
}

export interface LineTotals {
  netCents: number;
  taxCents: number;
}

/** Round half away from zero, the convention for invoice amounts. */
export const roundHalfUp = (n: number) => Math.sign(n) * Math.round(Math.abs(n) + Number.EPSILON * Math.abs(n));

export function lineTotals(l: LineInput): LineTotals {
  // quantity is scaled to thousandths to stay in integer arithmetic.
  const qtyMilli = Math.round(l.quantity * 1000);
  const netCents = roundHalfUp((qtyMilli * l.unitPriceCents) / 1000);
  const taxCents = roundHalfUp((netCents * l.taxRateBps) / 10_000);
  return { netCents, taxCents };
}

export function invoiceTotals(lines: LineInput[]) {
  let subtotalCents = 0;
  let taxCents = 0;
  for (const l of lines) {
    const t = lineTotals(l);
    subtotalCents += t.netCents;
    taxCents += t.taxCents;
  }
  return { subtotalCents, taxCents, totalCents: subtotalCents + taxCents };
}

export function formatMoney(cents: number, currency: string, locale = "en-GB"): string {
  return new Intl.NumberFormat(locale, { style: "currency", currency }).format(cents / 100);
}
