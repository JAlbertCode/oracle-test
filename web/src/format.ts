export const dollars = (cents: bigint) =>
  (Number(cents) / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

/** A short date such as "Dec 24"; loans run 30 days, so the year adds nothing. */
export const date = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

/** part / whole as a percentage with one decimal. */
export const percent = (part: bigint, whole: bigint) => (whole === 0n ? 0 : Number((part * 1000n) / whole) / 10);

/** Whole dollars typed into a field, as cents (0 if not a positive whole number). */
export const centsFrom = (input: string): bigint => {
  const n = Number(input);
  return Number.isInteger(n) && n > 0 ? BigInt(n) * 100n : 0n;
};
