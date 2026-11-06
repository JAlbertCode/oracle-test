// Run Reclaim's own redaction and receipt check offline, the way a zkFetch
// round trip does: the client computes which response bytes to reveal
// (`getResponseRedactions`), every other byte becomes `*`, and the witness
// checks `responseMatches` against that redacted transcript
// (`assertValidProviderReceipt`). Thoth's empty-body test uses the same entry
// points. Both run on this process's attestor-core (5.0.8), so the regex
// engine is whichever `makeRegex` picked: RE2 if its native module loaded.
import {
  CURRENT_ATTESTOR_VERSION,
  logger,
  PROVIDER_CTX,
  providers,
  strToUint8Array,
  type Transcript,
} from '@reclaimprotocol/attestor-core';

export type Rules = {
  responseMatches: { type: 'regex' | 'contains'; value: string }[];
  responseRedactions: { regex?: string; jsonPath?: string; xPath?: string }[];
};

const URL_ = 'https://api.stripe.com/v1/balance';
const REQUEST = [
  'GET /v1/balance HTTP/1.1',
  'Host: api.stripe.com',
  'Connection: close',
  'Accept-Encoding: identity',
  `Authorization: ${'*'.repeat(40)}`,
  '',
  '',
].join('\r\n');

export const httpResponse = (body: string, contentType = 'text/csv') =>
  `HTTP/1.1 200 OK\r\nContent-Type: ${contentType}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;

/** Which engine attestor-core's makeRegex uses in this process. */
export const engine = async (): Promise<'re2' | 'regexp'> => {
  try {
    await import('re2');
    return 're2';
  } catch {
    return 'regexp';
  }
};

const STAR = '*'.charCodeAt(0);

/** The client side: reveal only the redaction rules' slices. */
export const redact = (response: string, rules: Rules): { masked: Uint8Array; revealed: string } => {
  const bytes = strToUint8Array(response);
  const slices = providers.http.getResponseRedactions!({
    response: bytes,
    params: { url: URL_, method: 'GET', ...rules } as never,
    logger,
    ctx: PROVIDER_CTX,
  });
  const masked = bytes.slice();
  for (const s of slices) masked.fill(STAR, s.fromIndex, s.toIndex);
  return { masked, revealed: Buffer.from(masked).toString('utf8') };
};

/** The witness side: check the matches against the redacted transcript. */
const witnessCheck = (masked: Uint8Array, rules: Rules): Record<string, string> => {
  const receipt = [
    { sender: 'client', message: strToUint8Array(REQUEST) },
    { sender: 'server', message: masked },
  ] satisfies Transcript<Uint8Array>;
  const result = providers.http.assertValidProviderReceipt({
    clientVersion: CURRENT_ATTESTOR_VERSION,
    receipt,
    params: { url: URL_, method: 'GET', body: '', ...rules } as never,
    logger,
    ctx: PROVIDER_CTX,
  }) as { extractedParameters?: Record<string, string> } | undefined;
  return result?.extractedParameters ?? {};
};

/** A full round trip: what the witness would extract and sign. */
export const roundTrip = (response: string, rules: Rules) => {
  const { masked, revealed } = redact(response, rules);
  return { revealed, extracted: witnessCheck(masked, rules) };
};
