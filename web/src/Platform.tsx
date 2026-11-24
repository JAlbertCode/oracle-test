import { type BackendState, JOBS, type Job, type PlatformLoan, post } from './api.js';
import { dollars } from './format.js';
import type { Run } from './Merchant.js';
import { stripeLinks } from './stripe.js';
import { ExtLink, LoanRow, LoanTable, MidnightLink, MiniMeter, Proven, Tabs } from './ui.js';

export type PlatformSection = 'collect' | 'debits';

/** The platform operator: collect repayments from merchants' Stripe balances and return them to lenders. */
export const Platform = ({
  state,
  job,
  run,
  section,
  onSection,
}: {
  state: BackendState;
  /** The platform's running job, if any; actions wait until it's done. */
  job?: Job;
  run: Run;
  section: PlatformSection;
  onSection: (s: PlatformSection) => void;
}) => {
  const account = state.merchant?.account;
  const debits = state.loans.flatMap((l) => l.repayments.map((r) => ({ ...r, loan: l.id }))).reverse();
  const funded = state.loans.filter((l) => l.active);
  return (
    <section>
      <div className="intro">
        <div>
          <h2>Collect repayments for lenders</h2>
          <p>
            Debit the merchant's Stripe balance; the attestors prove it and the platform returns it in tUSD for lenders
            to claim.
          </p>
        </div>
      </div>

      <dl className="figures">
        <div>
          <dt>Platform bond, held by the contract</dt>
          <dd>{dollars(state.bond)}</dd>
          <dd className="note">
            If the platform keeps a collected repayment for more than 10 minutes, anyone can have the contract pay
            lenders from it.
          </dd>
        </div>
      </dl>

      <Tabs
        name="platform"
        current={section}
        onChange={onSection}
        tabs={[
          { id: 'collect', label: 'Funded loans', count: funded.length },
          { id: 'debits', label: 'Stripe debits', count: debits.length },
        ]}
      >
        {section === 'collect' && (
          <LoanTable columns={['Loan', 'Collected on Stripe', 'Returned to lenders']}>
            {funded.length === 0 ? (
              <li className="row none">No funded loans yet. Lenders fund open loans from the Lender view.</li>
            ) : (
              funded.map((loan) => <CollectRow key={loan.id} loan={loan} job={job} run={run} />)
            )}
          </LoanTable>
        )}

        {section === 'debits' && (
          <div className="panel">
            <p className="small">Newest first. Each debit links to Stripe and to its proof on Midnight.</p>
            {debits.length === 0 && <p className="sub">No debits yet. Collect a repayment under Funded loans.</p>}
            <ul className="records">
              {debits.map((r) => (
                <li key={r.debit}>
                  <span>
                    <span className="what">
                      {dollars(r.cents)} from loan {r.loan.slice(0, 8)}
                    </span>
                    {r.remitted ? (
                      <Proven>Returned to lenders</Proven>
                    ) : (
                      <span className="sub">{r.recorded ? 'Proven; returning to lenders' : 'Collected; proving'}</span>
                    )}
                  </span>
                  <span className="links">
                    {account && (
                      <ExtLink href={stripeLinks.debit(account, r.debit)} detail={r.debit}>
                        Stripe record
                      </ExtLink>
                    )}
                    <MidnightLink network={state.deployment?.networkId ?? ''} txs={r.txs} label="Proof" />
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Tabs>
    </section>
  );
};

const CollectRow = ({ loan, job, run }: { loan: PlatformLoan; job?: Job; run: Run }) => {
  const outstanding = loan.totalDue > loan.collected ? loan.totalDue - loan.collected : 0n;
  return (
    <LoanRow
      amount={dollars(loan.principal)}
      who={`loan ${loan.id.slice(0, 8)}`}
      backing={
        <MiniMeter
          repaid
          label="Collected"
          part={loan.collected}
          whole={loan.totalDue}
          caption={`${dollars(loan.collected)} of ${dollars(loan.totalDue)} collected`}
        />
      }
      progress={
        <MiniMeter
          repaid
          label="Returned to lenders"
          part={loan.remitted}
          whole={loan.totalDue}
          caption={`${dollars(loan.remitted)} returned`}
        />
      }
      action={
        // Lenders can claim only once the platform has returned the tUSD, the step after recording the debit.
        loan.collected > loan.remitted ? (
          <span className="sub">Returning to lenders</span>
        ) : outstanding === 0n ? undefined : (
          <button
            type="button"
            disabled={job !== undefined}
            aria-busy={job?.label === JOBS.repay}
            onClick={() => run(() => post(`loans/${loan.id}/repay`))}
          >
            Collect {dollars(outstanding)}
          </button>
        )
      }
    />
  );
};
