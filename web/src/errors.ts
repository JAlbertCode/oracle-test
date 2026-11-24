// Turning what wallets and Midnight.js throw into messages a person can act on.

/** A thrown value's message. Some wallets throw plain objects rather than Errors. */
export const messageOf = (x: unknown): string => {
  if (x instanceof Error) return x.message;
  if (typeof x === 'string') return x;
  if (x && typeof x === 'object') {
    const o = x as { message?: unknown; reason?: unknown; error?: unknown };
    for (const v of [o.message, o.reason, o.error]) if (v) return messageOf(v);
    return JSON.stringify(x);
  }
  return String(x);
};

/**
 * The most useful message in an error chain. Midnight.js wraps a wallet's failure in a generic message and puts
 * the wallet's own (with transaction data redacted) on `cause`, e.g. that the wallet is locked.
 */
export const walletError = (e: unknown): string => {
  const messages: string[] = [];
  for (let x: unknown = e; x !== undefined && x !== null && messages.length < 5; x = (x as { cause?: unknown }).cause)
    messages.push(messageOf(x));
  const innermost = messages.at(-1) ?? 'Something went wrong';
  // Wallets nest their own "Error: ..." prefixes; keep the last, human-readable part.
  return (
    innermost
      .split(/\bError: /)
      .filter(Boolean)
      .at(-1)
      ?.trim() ?? innermost
  );
};
