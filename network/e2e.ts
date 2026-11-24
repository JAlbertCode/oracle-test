// The whole lending flow headless, on a fresh deployment, through the same
// operator the page uses. One wallet plays the operator and both lenders
// (lender B's share is claimed to a fresh address). Checks the contract's
// refusals and that every tUSD transfer settled.
//
// Needs the witnesses (npm run witnesses), the proof server, .env with a
// test-mode STRIPE_SECRET_KEY, WALLET_SEED and `npm run compact:network`.
//
//   MIDNIGHT_NETWORK=preprod WALLET_SEED=... npm run e2e
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { entitlement } from '../contract/src/lending.js';
import { createOperator } from './operator.js';
import { describeError, STATE_DIR } from './providers.js';
import { log, readSeed, startWallet } from './wallet.js';

const STATE = 'e2e';

const expectRefusal = async (what: string, action: () => Promise<unknown>) => {
  try {
    await action();
  } catch {
    log(`${what}: refused, as intended`);
    return;
  }
  throw new Error(`${what}: expected a refusal, but it succeeded`);
};

const main = async () => {
  rmSync(path.join(STATE_DIR, `${STATE}.json`), { force: true });
  const ctx = await startWallet(readSeed());
  try {
    const operator = await createOperator(ctx, STATE);
    const report = (step: string) => log(step);
    await operator.ensureDeployed(report);
    await operator.connectMerchant(report);
    await operator.addSales(1_000_00n, report);
    await operator.addSales(1_500_00n, report);
    const principal = 1_000_00n; // uses $2,000 of the $2,500 of payouts, leaving room for $250 more
    await operator.requestLoan(principal, report);
    await expectRefusal('a second loan above the payouts left', () => operator.requestLoan(251_00n, () => undefined));

    const { lending } = await operator.handles();
    const view = await operator.view();
    if (!view.deployed) throw new Error('not deployed');
    const loanId = view.loans[0]?.id;
    if (!loanId) throw new Error('no loan');
    const id = new TextEncoder().encode(loanId);
    const lenderB = randomBytes(32);
    const shareA = (principal * 6n) / 10n;
    log('lender A funds 60%');
    await lending.callTx.fund(id, shareA, operator.address);
    log('lender B funds 40% (the loan fills; principal to the operator)');
    await lending.callTx.fund(id, principal - shareA, lenderB);

    const repaid = (principal * 55n) / 100n;
    await operator.collectRepayment(loanId, repaid, report);
    log('lenders claim');
    await lending.callTx.claim(id, operator.address, entitlement(repaid, shareA, principal));
    await lending.callTx.claim(id, lenderB, entitlement(repaid, principal - shareA, principal));

    const after = await operator.view();
    const loan = after.deployed ? after.loans[0] : undefined;
    if (loan?.remitted !== repaid.toString() || loan.collected !== repaid.toString()) {
      throw new Error(`unexpected loan totals: ${JSON.stringify(loan)}`);
    }
    log(`passed: funded ${loan.funded}, collected ${loan.collected}, remitted ${loan.remitted} (cents)`);
  } finally {
    await ctx.wallet.stop();
  }
};

main().then(
  () => process.exit(0),
  (e: unknown) => {
    console.error(describeError(e).replace(/project_id=[\w-]+/g, 'project_id=REDACTED'));
    process.exit(1);
  },
);
