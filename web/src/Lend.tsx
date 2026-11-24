import type { InitialAPI } from '@midnightntwrk/dapp-connector-api';
import { useCallback, useEffect, useState } from 'react';
import { availableWallets, connect, type Deployment, type LoanView, type Session } from './chain.js';
import { walletError } from './errors.js';
import { explorerLinks } from './explorer.js';
import { centsFrom, date, dollars, percent } from './format.js';
import { DollarField, dismiss, ExtLink, LoanRow, LoanTable, MiniMeter, notify, Proven, Tabs } from './ui.js';

/**
 * Retry once when the wallet reports an internal error. Some wallets fail the first request after a pause and
 * succeed a moment later. Only for actions that can't double up: a repeated claim or refund is refused on-chain.
 */
const retryOnce = async <T,>(action: () => Promise<T>): Promise<T> => {
  try {
    return await action();
  } catch (e) {
    if (!/InternalError|Request failed/i.test(`${(e as { code?: unknown }).code ?? ''} ${walletError(e)}`)) throw e;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return action();
  }
};

export type LendSection = 'open' | 'mine';

/** One of this lender's loan transactions: what it did, on which loan, and its hash. */
type Activity = { what: string; loan: string; tx: string; at: number };

/**
 * This lender's transactions, kept in this browser per wallet and deployment. The ledger records them too, but
 * only as hashed positions, so the page can't look them up by wallet.
 */
const activityKey = (lending: string, address: string) => `activity:${lending}:${address}`;

const readActivity = (key: string): Activity[] => {
  try {
    // Earlier versions also kept faucet mints, which have no loan.
    return (JSON.parse(localStorage.getItem(key) ?? '[]') as Activity[]).filter((a) => a.loan);
  } catch {
    return [];
  }
};

const saveActivity = (key: string, list: Activity[]) => {
  try {
    localStorage.setItem(key, JSON.stringify(list));
  } catch {
    // storage blocked: the list lasts until reload
  }
};

/** Lenders: connect a wallet, get test tUSD, fund open loans and claim repayments. */
export const Lend = ({
  deployment,
  syncKey,
  onClaimed,
  section,
  onSection,
}: {
  deployment: Deployment;
  /** Changes whenever a platform job finishes, so the lender's loans refresh with the other views. */
  syncKey: string;
  /** Tells the demo guide which loans this lender has claimed everything repaid on so far. */
  onClaimed: (loanIds: string[]) => void;
  section: LendSection;
  onSection: (s: LendSection) => void;
}) => {
  const [session, setSession] = useState<Session | null>(null);
  const [wallet, setWallet] = useState<InitialAPI | null>(null);
  const [loans, setLoans] = useState<LoanView[]>([]);
  const [balance, setBalance] = useState(0n);
  const [busy, setBusy] = useState<string | null>(null);
  /** Which button started the running action, so only it shows a spinner. */
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const refresh = useCallback(async (s: Session) => {
    const [l, b] = await Promise.all([s.loans(), s.balance()]);
    setLoans(l);
    setBalance(b);
  }, []);

  useEffect(() => {
    if (!session) return;
    const timer = setInterval(() => refresh(session).catch(() => undefined), 10_000);
    return () => clearInterval(timer);
  }, [session, refresh]);

  // A finished platform job (a loan opened, a repayment returned) changes what lenders see: read it now.
  useEffect(() => {
    if (session && syncKey) refresh(session).catch(() => undefined);
  }, [session, syncKey, refresh]);

  const [activity, setActivity] = useState<Activity[]>([]);
  const storeKey = session ? activityKey(deployment.lending, session.address) : null;
  useEffect(() => setActivity(storeKey ? readActivity(storeKey) : []), [storeKey]);

  /**
   * Run a wallet action, then say what happened: `success` on the way out, or the wallet's reason it failed. An
   * action on a loan that returns a transaction hash is kept with that loan; `key` names the button and the loan
   * (`lend-<id>`).
   */
  const act = async (
    label: string,
    action: () => Promise<unknown>,
    success?: string,
    key?: string,
  ): Promise<boolean> => {
    setBusy(label);
    setBusyKey(key ?? null);
    const progress = notify('progress', `${label}… Approve it in your wallet.`);
    try {
      const tx = await action();
      // Only loan transactions are kept; the test faucet isn't part of the DApp.
      const loan = key?.split('-')[1];
      if (typeof tx === 'string' && success && storeKey && loan) {
        const entry = { what: success.replace(/\.$/, ''), loan, tx, at: Date.now() };
        const list = [entry, ...readActivity(storeKey)];
        saveActivity(storeKey, list);
        setActivity(list);
      }
      if (success) notify('done', success);
      else dismiss(progress);
      if (session) await refresh(session);
      return true;
    } catch (e) {
      const message = walletError(e);
      // The connector API can't tell a page that a wallet locked itself, or ask it to unlock.
      notify(
        'error',
        /locked/i.test(message) && wallet ? `${wallet.name} is locked. Unlock it, then try again.` : message,
      );
      return false;
    } finally {
      setBusy(null);
      setBusyKey(null);
    }
  };

  const open = useCallback(
    async (w: InitialAPI) => {
      const s = await connect(w, deployment);
      remember(w);
      setWallet(w);
      setSession(s);
      await refresh(s);
    },
    [deployment, refresh],
  );

  const wallets = useWallets();

  /**
   * Connect the wallet used last time, else the first installed one. A wallet that can't serve this page (no
   * Midnight account set up, wrong network) is skipped for the next; a lender who declines stops the search.
   */
  const connectAny = async () => {
    const last = lastWallet();
    const ordered = [...wallets].sort((a, b) => Number(b.rdns === last) - Number(a.rdns === last));
    let first: unknown;
    for (const w of ordered) {
      try {
        return await open(w);
      } catch (e) {
        const code = (e as { code?: unknown }).code;
        if (code === 'Rejected' || code === 'PermissionRejected') throw e;
        first ??= new Error(`${w.name}: ${walletError(e)}`);
      }
    }
    throw first;
  };

  // After a reload, reconnect the wallet used last time. A wallet that already approved this page connects without
  // a prompt; if it doesn't, the lender just sees the Connect button.
  const [resumed, setResumed] = useState(false);
  useEffect(() => {
    if (resumed || session) return;
    const last = wallets.find((w) => w.rdns === lastWallet());
    if (!last) return;
    setResumed(true);
    open(last).catch(() => undefined);
  }, [wallets, resumed, session, open]);
  const shortAddress = session ? `${session.address.slice(0, 12)}…${session.address.slice(-4)}` : '';
  const now = Date.now();
  // Closing soonest first.
  const openLoans = loans
    .filter((l) => !l.active && l.fundBy.getTime() > now)
    .sort((a, b) => a.fundBy.getTime() - b.fundBy.getTime());
  // Every loan you're in: money waiting for you first, fully repaid ones last.
  const rank = (l: LoanView) => (l.claimable > 0n ? 0 : l.active && l.remitted >= l.totalDue ? 2 : 1);
  const mine = loans.filter((l) => l.position > 0n && !openLoans.includes(l)).sort((a, b) => rank(a) - rank(b));
  const lent = loans.reduce((sum, l) => sum + l.position, 0n);
  const paid = loans.reduce((sum, l) => sum + l.claimed, 0n);
  const ready = loans.reduce((sum, l) => sum + l.claimable, 0n);
  const claimedKey = loans
    .filter((l) => l.claimed > 0n && l.claimable === 0n)
    .map((l) => l.id)
    .join();
  useEffect(() => onClaimed(claimedKey ? claimedKey.split(',') : []), [claimedKey, onClaimed]);

  return (
    <section>
      <div className="intro">
        <div>
          <h2>Lend to merchants with proven sales</h2>
          <p>
            Attestors check each merchant's Stripe payouts before it can borrow. You see proven totals, not its books.
          </p>
        </div>
        {session ? (
          <div className="wallet">
            <span className="small muted" title={session.address}>
              {wallet?.name} {shortAddress}
            </span>
            <span className="balance">{dollars(balance)} tUSD</span>
            <button
              type="button"
              disabled={busy !== null}
              aria-busy={busyKey === 'mint'}
              onClick={() =>
                act('Getting 1,000 test tUSD', () => session.mint(100_000n), 'Added 1,000 test tUSD.', 'mint')
              }
            >
              Get test tUSD
            </button>
          </div>
        ) : (
          wallets.length > 0 && (
            <button
              type="button"
              disabled={busy !== null}
              aria-busy={busyKey === 'connect'}
              onClick={() => act('Connecting your wallet', connectAny, undefined, 'connect')}
            >
              Connect wallet
            </button>
          )
        )}
      </div>

      {!session ? (
        <div className="empty">
          {wallets.length === 0
            ? 'Install a Midnight wallet to lend.'
            : `Connect a wallet on ${deployment.networkId} to see the loans you can fund.`}
        </div>
      ) : (
        <>
          {lent > 0n && (
            <dl className="figures">
              <div>
                <dt>You lent</dt>
                <dd>{dollars(lent)}</dd>
              </div>
              <div>
                <dt>Paid to you</dt>
                <dd>{dollars(paid)}</dd>
              </div>
              <div className={ready > 0n ? 'ready' : undefined}>
                <dt>Ready to claim</dt>
                <dd>{dollars(ready)}</dd>
              </div>
            </dl>
          )}

          <Tabs
            name="lender"
            current={section}
            onChange={onSection}
            tabs={[
              { id: 'open', label: 'Open to lend', count: openLoans.length },
              { id: 'mine', label: 'Your loans', count: mine.length, attention: ready > 0n },
            ]}
          >
            {section === 'open' && (
              <LoanTable columns={['Loan', 'Backed by', 'Funded']}>
                {openLoans.length === 0 ? (
                  <li className="row none">
                    No loans are open right now. A merchant opens one from the Merchant view.
                  </li>
                ) : (
                  openLoans.map((loan) => (
                    <OpenLoanRow
                      key={loan.id}
                      loan={loan}
                      busy={busy !== null}
                      working={busyKey}
                      act={act}
                      session={session}
                      onLent={() => onSection('mine')}
                    />
                  ))
                )}
              </LoanTable>
            )}
            {section === 'mine' && (
              <LoanTable columns={['Loan', 'Backed by', 'Repaid']}>
                {mine.length === 0 ? (
                  <li className="row none">You haven't lent yet. Pick a loan under Open to lend.</li>
                ) : (
                  mine.map((loan) => (
                    <MyLoanRow
                      key={loan.id}
                      loan={loan}
                      busy={busy !== null}
                      working={busyKey}
                      act={act}
                      session={session}
                      network={deployment.networkId}
                      latest={activity.find((a) => a.loan === loan.id)}
                    />
                  ))
                )}
              </LoanTable>
            )}
          </Tabs>
        </>
      )}
    </section>
  );
};

/** Installed wallets. Extensions register on `window.midnight` after the page loads, so keep checking. */
const useWallets = (): InitialAPI[] => {
  const [wallets, setWallets] = useState(availableWallets);
  useEffect(() => {
    const check = () =>
      setWallets((prev) => {
        const now = availableWallets();
        return now.length === prev.length && now.every((w, i) => w === prev[i]) ? prev : now;
      });
    const timer = setInterval(check, 1000);
    return () => clearInterval(timer);
  }, []);
  return wallets;
};

const LAST_WALLET = 'last-wallet';

const remember = (w: InitialAPI) => {
  try {
    localStorage.setItem(LAST_WALLET, w.rdns);
  } catch {
    // storage blocked: the page just tries wallets in their installed order
  }
};

const lastWallet = (): string | null => {
  try {
    return localStorage.getItem(LAST_WALLET);
  } catch {
    return null;
  }
};

type RowProps = {
  loan: LoanView;
  busy: boolean;
  act: (label: string, action: () => Promise<unknown>, success?: string, key?: string) => Promise<boolean>;
  /** The key of the button whose action is running. */
  working: string | null;
  session: Session;
};

/** What a lender earns and by when, such as "10% by Dec 24". */
const terms = (loan: LoanView) => `${percent(loan.totalDue - loan.principal, loan.principal)}% by ${date(loan.dueBy)}`;

const backing = (loan: LoanView) => <Proven>{dollars(loan.backedBy)} of payouts</Proven>;

/** An open loan, with the amount to lend right in the row. */
const OpenLoanRow = ({ loan, busy, working, act, session, onLent }: RowProps & { onLent: () => void }) => {
  const [amount, setAmount] = useState('');
  const remaining = loan.principal - loan.funded;
  const cents = centsFrom(amount);
  return (
    <LoanRow
      amount={dollars(loan.principal)}
      who={`loan ${loan.id.slice(0, 8)}`}
      terms={terms(loan)}
      backing={backing(loan)}
      progress={
        <MiniMeter
          label="Funded"
          part={loan.funded}
          whole={loan.principal}
          caption={`${dollars(remaining)} left, closes ${date(loan.fundBy)}`}
        />
      }
      action={
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            act(
              `Lending ${dollars(cents)}`,
              () => session.fund(loan.id, cents),
              `Lent ${dollars(cents)}.`,
              `lend-${loan.id}`,
            ).then((ok) => {
              if (!ok) return;
              setAmount('');
              onLent();
            });
          }}
        >
          <DollarField
            label={`Amount to lend to loan ${loan.id.slice(0, 8)}`}
            value={amount}
            onChange={setAmount}
            placeholder={(Number(remaining) / 100).toLocaleString()}
          />
          <button
            type="submit"
            disabled={busy || cents <= 0n || cents > remaining}
            aria-busy={working === `lend-${loan.id}`}
          >
            Lend
          </button>
        </form>
      }
    />
  );
};

/** A loan you're in: how it's repaying, and Claim or Refund when there's money for you. */
const MyLoanRow = ({
  loan,
  busy,
  working,
  act,
  session,
  network,
  latest,
}: RowProps & { network: string /** This lender's most recent transaction on the loan. */; latest?: Activity }) => {
  const closedUnfilled = !loan.active;
  return (
    <LoanRow
      amount={dollars(loan.principal)}
      who={`loan ${loan.id.slice(0, 8)}`}
      txs={
        latest && (
          <span className="links">
            <ExtLink href={explorerLinks.tx(network, latest.tx)} detail={`Transaction ${latest.tx}`}>
              {latest.what} on Midnight
            </ExtLink>
          </span>
        )
      }
      backing={backing(loan)}
      progress={
        closedUnfilled ? (
          <MiniMeter label="Funded" part={loan.funded} whole={loan.principal} caption="Closed unfilled" />
        ) : (
          <MiniMeter
            repaid
            label="Repaid to lenders"
            part={loan.remitted}
            whole={loan.totalDue}
            caption={`${dollars(loan.remitted)} of ${dollars(loan.totalDue)} repaid`}
          />
        )
      }
      action={
        loan.claimable > 0n ? (
          <button
            type="button"
            disabled={busy}
            aria-busy={working === `claim-${loan.id}`}
            onClick={() =>
              act(
                `Claiming ${dollars(loan.claimable)}`,
                () => retryOnce(() => session.claim(loan.id)),
                `Claimed ${dollars(loan.claimable)}.`,
                `claim-${loan.id}`,
              )
            }
          >
            Claim {dollars(loan.claimable)}
          </button>
        ) : closedUnfilled && loan.position > 0n ? (
          <button
            type="button"
            disabled={busy}
            aria-busy={working === `refund-${loan.id}`}
            onClick={() =>
              act(
                'Refunding',
                () => retryOnce(() => session.refund(loan.id)),
                `Refunded ${dollars(loan.position)}.`,
                `refund-${loan.id}`,
              )
            }
          >
            Refund {dollars(loan.position)}
          </button>
        ) : undefined
      }
    />
  );
};
