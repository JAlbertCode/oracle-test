// One policy string, three regex engines.
//
// - Client and prover: @reclaimprotocol/attestor-core 5.0.8 (Thoth's npm
//   dependency). lib/index.js:6897-6906 uses RE2(str, "sgiu") once the optional
//   native `re2` module has loaded, else new RegExp(str, "sgiu").
// - Witness started by thoth/packages/zk-tls/scripts/start-witnesses.sh:
//   attestor-core 5.1.4 at 7d8b90c, installed with --ignore-scripts, so re2 never
//   builds. src/providers/http/utils.ts:325-339 then falls back to
//   new RegExp(str, 'sgi'), without the `u` flag.
//
// zkFetchPolicySchema (packages/zk-tls/src/index.ts:207) accepts any string, so
// nothing tells the policy author which engine will run the rule.
//
// Run twice: with node_modules/re2 present and with it moved away. The re2
// column is skipped when the native module does not load.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { zkFetchPolicySchema } from '@thoth/zk-tls';
import { describe, expect, it } from 'vitest';
import { POLICY } from '../contract/src/policy.js';
import { engine, httpResponse, redact } from './receipt.js';

const require = createRequire(import.meta.url);
let RE2: ((source: string, flags: string) => RegExp) | undefined;
try {
  RE2 = require('re2');
} catch {
  RE2 = undefined;
}

type Engine = 'clientRe2' | 'clientRegExp' | 'witnessRegExp';
const ENGINES: Record<Engine, ((s: string) => RegExp) | undefined> = {
  clientRe2: RE2 ? (s) => RE2!(s, 'sgiu') : undefined,
  clientRegExp: (s) => new RegExp(s, 'sgiu'),
  witnessRegExp: (s) => new RegExp(s, 'sgi'),
};

const ERR = 'ERR';
const NONE = null;
const outcome = (make: (s: string) => RegExp, pattern: string, subject: string): string | null => {
  let re: RegExp;
  try {
    re = make(pattern);
  } catch {
    return ERR;
  }
  return re.exec(subject)?.[0] ?? NONE;
};

// [name, pattern, subject, clientRe2, clientRegExp, witnessRegExp]
type Case = [string, string, string, string | null, string | null, string | null];
const CASES: Case[] = [
  // Compiles on the witness and the RegExp client, refused by RE2.
  ['lookahead', 'amount(?=,usd)', 'amount,usd', ERR, 'amount', 'amount'],
  ['negative lookahead', 'activity,(?!eur)[a-z]{3}', 'activity,usd', ERR, 'activity,usd', 'activity,usd'],
  ['lookbehind', '(?<=activity,usd,)[0-9.]+', 'activity,usd,12.50', ERR, '12.50', '12.50'],
  ['named backreference', '(?<q>"?)activity\\k<q>', '"activity"', ERR, '"activity"', '"activity"'],
  ['numbered backreference', '(a)\\1', 'aa', ERR, 'aa', 'aa'],
  // Refused only by the RegExp client (the `u` flag makes these errors).
  ['identity escape \\-', 'net\\-amount', 'net-amount', 'net-amount', ERR, 'net-amount'],
  ['lone {', 'a{', 'a{', 'a{', ERR, 'a{'],
  ['lone ]', 'a]', 'a]', 'a]', ERR, 'a]'],
  // Compiles everywhere, means something different on the witness.
  ['\\p{L} (property vs literal)', '\\p{L}+', 'Café', 'Café', 'Café', NONE],
  ['\\p{L} literal text', '\\p{L}', 'p{L}', 'p', 'p', 'p{L}'],
  ['[a-z] with iu folds U+017F', '^[a-z]{3}$', 'uſd', 'uſd', 'uſd', NONE],
  ['k with iu folds U+212A', '^k$', 'K', 'K', 'K', NONE],
  ['dot and astral code point', '^.$', '\u{1F600}', '\u{1F600}', '\u{1F600}', NONE],
  ['\\A anchor', '\\Aabc', 'abc', 'abc', ERR, NONE],
  ['\\1 with no group', '\\1', '\x01', ERR, ERR, '\x01'],
  // RE2-only syntax.
  ['(?P<name>)', '(?P<n>[0-9]+)', '123', '123', ERR, ERR],
  ['inline (?i)', '(?i)abc', 'ABC', 'ABC', ERR, ERR],
  // Same everywhere: case cannot be pinned.
  ['case-insensitive always', 'activity', 'ACTIVITY', 'ACTIVITY', 'ACTIVITY', 'ACTIVITY'],
  ['(?<n>) named group', '(?<n>[0-9]+)', '123', '123', '123', '123'],
];

describe('regex engines: one rule, three behaviors', () => {
  it.each(CASES)('%s', (_name, pattern, subject, re2, regexpU, regexp) => {
    if (ENGINES.clientRe2) expect(outcome(ENGINES.clientRe2, pattern, subject)).toBe(re2);
    expect(outcome(ENGINES.clientRegExp!, pattern, subject)).toBe(regexpU);
    expect(outcome(ENGINES.witnessRegExp!, pattern, subject)).toBe(regexp);
  });

  it.each(CASES)('zkFetchPolicySchema accepts %s', (_name, pattern) => {
    const policy = {
      ...POLICY,
      responseMatches: [{ type: 'regex' as const, value: pattern }],
      responseRedactions: [{ regex: pattern }],
    };
    expect(zkFetchPolicySchema.safeParse(policy).success).toBe(true);
  });

  it('prints the divergence table', () => {
    const rows = CASES.map(([name, pattern, subject]) => {
      const row: Record<string, string> = { name, pattern };
      for (const [k, make] of Object.entries(ENGINES)) {
        row[k] = make ? JSON.stringify(outcome(make, pattern, subject)) : 'n/a (re2 not loaded)';
      }
      return row;
    });
    console.table(rows);
  });
});

describe('the client redaction step follows whichever engine loaded', () => {
  const CSV = 'category,currency,net_amount\nactivity,usd,123456.78\npayouts,usd,-50000.00\n';
  const lookahead = {
    responseMatches: [{ type: 'regex' as const, value: 'activity,usd,(?<net>[0-9.]+)' }],
    responseRedactions: [{ regex: 'activity,usd,[0-9.]+(?=\\npayouts)' }],
  };

  it('a lookahead redaction works without re2 and throws with it', async () => {
    await new Promise((r) => setTimeout(r, 300)); // let attestor-core's import("re2") settle
    const run = () => redact(httpResponse(CSV), lookahead).revealed;
    if ((await engine()) === 're2') {
      expect(run).toThrow(/invalid perl operator/);
    } else {
      expect(run()).toContain('activity,usd,123456.78');
    }
  });

  it('RE2 loads asynchronously: the same call changes outcome after startup', () => {
    // Fresh process so the import race is observable.
    const script = `
      const { providers, logger, PROVIDER_CTX, strToUint8Array } = await import('@reclaimprotocol/attestor-core');
      const go = () => { try {
        providers.http.getResponseRedactions({ response: strToUint8Array('HTTP/1.1 200 OK\\r\\n\\r\\namount,usd'),
          params: { url: 'https://x.test/', method: 'GET', responseMatches: [{ type: 'regex', value: 'amount' }],
                    responseRedactions: [{ regex: 'amount(?=,usd)' }] }, logger, ctx: PROVIDER_CTX });
        return 'ok'; } catch { return 'threw'; } };
      const first = go();
      await new Promise((r) => setTimeout(r, 500));
      console.log(JSON.stringify([first, go()]));`;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, LOG_LEVEL: 'silent' },
    });
    const [first, later] = JSON.parse(res.stdout.trim().split('\n').at(-1)!);
    expect(first).toBe('ok');
    expect(later).toBe(RE2 ? 'threw' : 'ok');
  });
});
