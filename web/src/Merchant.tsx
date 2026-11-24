import { useState } from 'react';
import { type BackendState, JOBS, type Job, post } from './api.js';
import { centsFrom, dollars } from './format.js';
import { stripeLinks } from './stripe.js';
import { DollarField, ExtLink, LoanRow, LoanTable, MidnightLink, MiniMeter, Proven, Tabs } from './ui.js';

export type MerchantSection = 'borrow' | 'loans' | 'records';

/**
 * The merchant's side, as it would appear inside the platform's own app:
 * connect the business, prove payouts, and request a loan against them.
 */
export const Merchant = ({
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
  section: MerchantSection;
  onSection: (s: MerchantSection) => void;
}) => {
  const busy = job !== undefined;
  const network = state.deployment?.networkId ?? '';
  const [sales, setSales] = useState('2500');
  const [loan, setLoan] = useState('');
  const m = state.merchant;
  const limit = m ? m.unusedCents / 2n - ((m.unusedCents / 2n) % 100n) : 0n;
  const verified = m ? m.payouts.filter((p) => p.recorded).reduce((sum, p) => sum + p.cents, 0n) : 0n;

  if (!m?.linked) {
    return (
      <section>
        <div className="intro">
          <div>
            <h2>Borrow against your Stripe payouts</h2>
            <p>
              As a merchant on the platform, connect your Stripe account. Attestors prove which bank account it pays out
              to, and nothing else leaves Stripe.
            </p>
          </div>
        </div>
        <div className="empty">
          This creates a new connected business in your Stripe test mode.
          <div>
            <button
              type="button"
              disabled={busy}
              aria-busy={job?.label === JOBS.connect}
              onClick={() => run(() => post('merchant/connect'))}
            >
              Connect a Stripe test business
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section>
      <div className="intro">
        <div>
          <h2>Borrow against your Stripe payouts</h2>
          <p>
            Each payout to your bank is proven once by the attestors. You can borrow up to half of the payouts no loan
            uses yet.
          </p>
        </div>
      </div>

      <dl className="figures">
        <div>
          <dt>Proven payouts</dt>
          <dd>{dollars(verified)}</dd>
        </div>
        <div>
          <dt>Available to borrow</dt>
          <dd>{dollars(limit)}</dd>
        </div>
      </dl>

      <Tabs
        name="merchant"
        current={section}
        onChange={onSection}
        tabs={[
          { id: 'borrow', label: 'Borrow' },
          { id: 'loans', label: 'Your loans', count: state.loans.length },
          { id: 'records', label: 'Stripe records', count: m.payouts.length + 2 },
        ]}
      >
        {section === 'borrow' && (
          <div className="panel split">
            <div>
              <h3>Make sales</h3>
              <p className="small muted">
                Test card sales on Stripe, then a payout of the proceeds to your bank. The attestors prove the payout.
              </p>
              <form
                className="inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  run(() => post('merchant/sales', { dollars: Number(sales) }));
                }}
              >
                <DollarField label="Sales in dollars" value={sales} onChange={setSales} />
                <button type="submit" disabled={busy || centsFrom(sales) <= 0n} aria-busy={job?.label === JOBS.sales}>
                  Add sales
                </button>
              </form>
            </div>
            <div>
              <h3>Request a loan</h3>
              <p className="small muted">Repay 10% more within 30 days. Lenders have a day to fund it.</p>
              <form
                className="inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  run(() => post('loans', { dollars: Number(loan) })).then(() => setLoan(''));
                }}
              >
                <DollarField
                  label="Loan in dollars"
                  value={loan}
                  onChange={setLoan}
                  placeholder={`Up to ${(Number(limit) / 100).toLocaleString()}`}
                />
                <button
                  type="submit"
                  disabled={busy || centsFrom(loan) <= 0n || centsFrom(loan) > limit}
                  aria-busy={job?.label === JOBS.loan}
                >
                  Request loan
                </button>
              </form>
            </div>
          </div>
        )}

        {section === 'loans' && (
          <LoanTable columns={['Loan', 'Funded by lenders', 'Repaid']}>
            {state.loans.length === 0 && <li className="row none">No loans yet. Request one under Borrow.</li>}
            {state.loans.map((l) => (
              <LoanRow
                key={l.id}
                amount={dollars(l.principal)}
                who={`loan ${l.id.slice(0, 8)}`}
                txs={
                  <span className="links">
                    <MidnightLink network={network} txs={l.txs} label="Opened" />
                  </span>
                }
                backing={
                  <MiniMeter
                    label="Funded"
                    part={l.funded}
                    whole={l.principal}
                    caption={l.active ? 'Paid out to you' : `${dollars(l.funded)} of ${dollars(l.principal)} funded`}
                  />
                }
                progress={
                  <MiniMeter
                    repaid
                    label="Repaid"
                    part={l.collected}
                    whole={l.totalDue}
                    caption={`${dollars(l.collected)} of ${dollars(l.totalDue)} repaid`}
                  />
                }
              />
            ))}
          </LoanTable>
        )}

        {section === 'records' && (
          <div className="panel">
            <h3>Your Stripe records</h3>
            <p className="small">
              What the attestors read from Stripe test mode. Each record links to Stripe and to its proof on Midnight.
            </p>
            <ul className="records">
              <li>
                <span className="what">Connected account</span>
                <span className="links">
                  <ExtLink href={stripeLinks.account(m.account)} detail={m.account}>
                    Stripe account
                  </ExtLink>
                </span>
              </li>
              <li>
                <span>
                  <span className="what">Payout bank account</span>
                  <Proven>Ownership proven</Proven>
                </span>
                <span className="links">
                  <MidnightLink network={network} txs={m.txs} label="Proof" />
                </span>
              </li>
              {/* Newest first; the platform keeps them in the order they were made. */}
              {[...m.payouts].reverse().map((p) => (
                <li key={p.id}>
                  <span>
                    <span className="what">Payout of {dollars(p.cents)}</span>
                    {p.recorded ? (
                      <Proven>Proven</Proven>
                    ) : (
                      <span className="sub">
                        {p.tooRecent ? 'Proven; counts once it is old enough' : 'Not recorded yet'}
                      </span>
                    )}
                  </span>
                  <span className="links">
                    <ExtLink href={stripeLinks.payout(m.account, p.id)} detail={p.id}>
                      Stripe record
                    </ExtLink>
                    <MidnightLink network={network} txs={p.txs} label="Proof" />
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

export type Run = (action: () => Promise<unknown>) => Promise<void>;
