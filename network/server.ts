// The platform's backend for the lending page: a small JSON API on
// 127.0.0.1 in front of the operator (network/operator.ts). Each action runs as
// a job, one at a time because they share the operator wallet; the page polls
// /api/state for progress. `npm run dev` starts it with the page and witnesses.
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createOperator, type Operator, type Report } from './operator.js';
import { describeError } from './providers.js';
import { log, NETWORK, readSeed, startWallet, type WalletContext } from './wallet.js';

const PORT = Number(process.env.API_PORT ?? 3001);
const MAX_SALES_CENTS = 5_000_000n; // $50,000 per simulated batch
const MAX_LOAN_CENTS = 10_000_000n;

type Job = {
  id: string;
  label: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  step?: string;
  error?: string;
};

/** Errors as the page may show them: no Stripe account ids or API keys. */
const publicError = (e: unknown) =>
  describeError(e)
    .split('\n')[0]
    ?.replace(/acct_\w+/g, 'acct_…')
    .replace(/project_id=[\w-]+/g, 'project_id=…')
    .replace(/sk_test_\w+/g, 'sk_test_…')
    .slice(0, 300) ?? 'failed';

const main = async () => {
  const seed = readSeed();
  let ctx: WalletContext | undefined;
  let operator: Operator | undefined;

  const jobs: Job[] = [];
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = (label: string, work: (report: Report) => Promise<void>): Job => {
    const job: Job = { id: randomUUID(), label, status: 'queued' };
    jobs.unshift(job);
    jobs.length = Math.min(jobs.length, 20);
    queue = queue.then(async () => {
      job.status = 'running';
      try {
        await work((step) => {
          job.step = step;
          log(`${label}: ${step}`);
        });
        job.status = 'done';
        job.step = undefined;
      } catch (e) {
        job.status = 'failed';
        job.error = publicError(e);
        log(`${label} failed: ${describeError(e).split('\n')[0]}`);
      }
    });
    return job;
  };
  // Start-up is a job like any other, so the page shows its progress.
  enqueue('Starting the platform', async (report) => {
    report(`Syncing the operator wallet on ${NETWORK.networkId}`);
    ctx = await startWallet(seed);
    operator = await createOperator(ctx);
    await operator.ensureDeployed(report);
    await operator.resumeRepayments(report);
  });
  const ready = (): Operator => {
    if (!operator) throw new Error('the platform is still starting');
    return operator;
  };

  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 10_000) throw new Error('request too large');
    }
    return body ? (JSON.parse(body) as Record<string, unknown>) : {};
  };
  /** Whole dollars from the request, as cents, within (0, max]. */
  const cents = (value: unknown, max: bigint): bigint => {
    const dollars = Number(value);
    if (!Number.isInteger(dollars) || dollars <= 0) throw new Error('enter a whole number of dollars');
    const c = BigInt(dollars) * 100n;
    if (c > max) throw new Error(`at most $${(max / 100n).toLocaleString()}`);
    return c;
  };
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  const server = createServer(async (req, res) => {
    // Only this machine's page may call the API (also blocks DNS-rebinding hosts).
    const host = (req.headers.host ?? '').split(':')[0];
    if (host !== '127.0.0.1' && host !== 'localhost') return send(res, 403, { error: 'forbidden host' });
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      if (req.method === 'GET' && url.pathname === '/api/state') {
        if (!operator) return send(res, 200, { deployment: null, deployed: false, jobs });
        return send(res, 200, { deployment: operator.deployment(), ...(await operator.view()), jobs });
      }
      if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
      const body = await readJson(req);
      if (url.pathname === '/api/merchant/connect') {
        return send(res, 202, enqueue('Connecting the merchant', ready().connectMerchant));
      }
      if (url.pathname === '/api/merchant/sales') {
        const c = cents(body.dollars, MAX_SALES_CENTS);
        return send(
          res,
          202,
          enqueue('Adding sales and proving the payout', (r) => ready().addSales(c, r)),
        );
      }
      if (url.pathname === '/api/loans') {
        const c = cents(body.dollars, MAX_LOAN_CENTS);
        return send(
          res,
          202,
          enqueue('Requesting a loan', (r) => ready().requestLoan(c, r)),
        );
      }
      const repay = /^\/api\/loans\/([0-9a-f]{32})\/repay$/.exec(url.pathname);
      if (repay?.[1]) {
        const loanId = repay[1];
        // No amount collects everything still owed.
        const c = body.dollars === undefined ? undefined : cents(body.dollars, MAX_LOAN_CENTS);
        return send(
          res,
          202,
          enqueue('Collecting a repayment', (r) => ready().collectRepayment(loanId, c, r)),
        );
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      return send(res, 400, { error: publicError(e) });
    }
  });
  server.listen(PORT, '127.0.0.1', () => log(`operator API on http://127.0.0.1:${PORT}`));

  const stop = async () => {
    server.close();
    await ctx?.wallet.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
};

main().catch((e: unknown) => {
  console.error(publicError(e));
  process.exit(1);
});
