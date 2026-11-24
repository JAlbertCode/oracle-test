import { useEffect, useRef, useState } from 'react';
import { type BackendState, JOB_DONE, useBackend } from './api.js';
import { explorerLinks } from './explorer.js';
import { Lend, type LendSection } from './Lend.js';
import { Merchant, type MerchantSection, type Run } from './Merchant.js';
import { Platform, type PlatformSection } from './Platform.js';
import { dismiss, MessageHost, notify } from './ui.js';

const ROLES = [
  { id: 'lend', label: 'Lender' },
  { id: 'merchant', label: 'Merchant' },
  { id: 'platform', label: 'Platform' },
] as const;
type Role = (typeof ROLES)[number]['id'];

/** The tab open in each view. */
type Sections = { lend: LendSection; merchant: MerchantSection; platform: PlatformSection };
type Place = { [R in Role]: { role: R; section: Sections[R] } }[Role];

/** Where a run of the demo starts: how many proven payouts and loans already existed. */
type Round = { payouts: number; loans: number };

const provenPayouts = (s: BackendState) => s.merchant?.payouts.filter((p) => p.recorded).length ?? 0;

/**
 * The demo's story, in order: what to do next, and the view and tab where it happens. Each step counts only what
 * happened since the run started, so "Start again" walks through it afresh.
 */
const steps = (s: BackendState, claimedLoans: string[], round: Round) => {
  const latest = s.loans.slice(round.loans).at(-1);
  return [
    {
      label: 'Prove payouts',
      next: s.merchant?.linked
        ? 'add sales as the merchant; the attestors prove the payout'
        : 'connect a Stripe test business as the merchant',
      at: { role: 'merchant', section: 'borrow' },
      done: provenPayouts(s) > round.payouts,
    },
    {
      label: 'Request a loan',
      next: 'request a loan as the merchant',
      at: { role: 'merchant', section: 'borrow' },
      done: latest !== undefined,
    },
    {
      label: 'Lend',
      next: 'lend to the open loan as a lender',
      at: { role: 'lend', section: 'open' },
      done: latest?.active ?? false,
    },
    {
      label: 'Collect a repayment',
      next: "collect a repayment from the merchant's Stripe balance as the platform",
      at: { role: 'platform', section: 'collect' },
      done: (latest?.remitted ?? 0n) > 0n,
    },
    // Claims go straight from the contract to each lender; the connected lender's view reports them.
    {
      label: 'Claim',
      next: 'claim your share of the repayment as a lender',
      at: { role: 'lend', section: 'mine' },
      done: latest !== undefined && claimedLoans.includes(latest.id),
    },
  ] satisfies { label: string; next: string; at: Place; done: boolean }[];
};

const GUIDE_HIDDEN = 'demo-guide-hidden';
const ROUND = 'demo-round';

/** The start of the current run, kept per deployment so a reload doesn't lose it. */
const readRound = (lending: string | undefined): Round => {
  try {
    const saved = JSON.parse(localStorage.getItem(ROUND) ?? 'null') as (Round & { lending: string }) | null;
    if (saved && saved.lending === lending) return { payouts: saved.payouts, loans: saved.loans };
  } catch {
    // storage blocked or unreadable: start from the beginning
  }
  return { payouts: 0, loans: 0 };
};

const saveRound = (lending: string | undefined, r: Round) => {
  try {
    localStorage.setItem(ROUND, JSON.stringify({ lending, ...r }));
  } catch {
    // storage blocked: the run resets on reload
  }
};

const readHidden = () => {
  try {
    return localStorage.getItem(GUIDE_HIDDEN) === '1';
  } catch {
    return false;
  }
};

const saveHidden = (hidden: boolean) => {
  try {
    if (hidden) localStorage.setItem(GUIDE_HIDDEN, '1');
    else localStorage.removeItem(GUIDE_HIDDEN);
  } catch {
    // storage blocked: the guide just shows again on reload
  }
};

/** One quiet line with the demo's next step and a way there. */
const DemoGuide = ({
  state,
  claimedLoans,
  round,
  here,
  go,
  onRestart,
  onHide,
}: {
  state: BackendState;
  claimedLoans: string[];
  round: Round;
  here: Place;
  go: (p: Place) => void;
  onRestart: () => void;
  onHide: () => void;
}) => {
  const all = steps(state, claimedLoans, round);
  const complete = all.every((s) => s.done);
  // Once everything is done, offer the first step again: new sales and a new loan.
  const i = complete ? 0 : all.findIndex((s) => !s.done);
  const next = all[i];
  const there = next.at.role === here.role && next.at.section === here.section;
  const where = ROLES.find((r) => r.id === next.at.role)?.label;
  return (
    <aside className="guide" aria-label="Demo guide">
      <span
        className="guide-dots"
        role="img"
        aria-label={complete ? 'All steps done' : `Step ${i + 1} of ${all.length}`}
      >
        {all.map((s, n) => (
          <span key={s.label} className={s.done ? 'done' : n === i ? 'now' : undefined} />
        ))}
      </span>
      <p>
        {complete ? (
          <>
            <strong>Demo complete.</strong> <span className="muted">Run it again with new sales and a new loan.</span>
          </>
        ) : (
          <>
            <span className="muted">Next,</span> {next.next}.
          </>
        )}
      </p>
      {complete ? (
        <button type="button" className="quiet" onClick={onRestart}>
          Start again
        </button>
      ) : (
        !there && (
          <button type="button" className="quiet" onClick={() => go(next.at)}>
            Go to {where}
          </button>
        )
      )}
      <button type="button" className="guide-close" aria-label="Hide the demo guide" onClick={onHide}>
        ×
      </button>
    </aside>
  );
};

export const App = () => {
  const { state, offline, refresh } = useBackend();
  const [role, setRole] = useState<Role>('lend');
  const [sections, setSections] = useState<Sections>({ lend: 'open', merchant: 'borrow', platform: 'collect' });
  const show = <R extends Role>(r: R, section: Sections[R]) => setSections((s) => ({ ...s, [r]: section }));
  const go = (p: Place) => {
    setRole(p.role);
    setSections((s) => ({ ...s, [p.role]: p.section }));
  };
  const [guideHidden, setGuideHidden] = useState(readHidden);
  // Loans whose repayments the connected lender has fully claimed; only the Lender view can tell.
  const [claimedLoans, setClaimedLoans] = useState<string[]>([]);
  const [round, setRound] = useState<Round>(() => readRound(undefined));
  const lending = state?.deployment?.lending;
  // A new deployment starts a new demo.
  useEffect(() => setRound(readRound(lending)), [lending]);
  const restart = () => {
    if (!state) return;
    const r = { payouts: provenPayouts(state), loans: state.loans.length };
    saveRound(lending, r);
    setRound(r);
    go({ role: 'merchant', section: 'borrow' });
  };
  const hideGuide = (hidden: boolean) => {
    saveHidden(hidden);
    setGuideHidden(hidden);
  };

  const running = state?.jobs.find((j) => j.status === 'running' || j.status === 'queued');

  // A platform job: say it started, then how it ended.
  const watching = useRef<{ job: string; message: number } | null>(null);
  useEffect(() => {
    if (running && watching.current?.job !== running.id) {
      watching.current = { job: running.id, message: notify('progress', `${running.label}…`) };
      return;
    }
    if (running || !watching.current) return;
    const job = state?.jobs.find((j) => j.id === watching.current?.job);
    if (job?.status === 'done') notify('done', JOB_DONE[job.label] ?? 'Done.');
    else if (job?.status === 'failed') notify('error', `${job.label} failed: ${job.error}`);
    else dismiss(watching.current.message);
    watching.current = null;
  }, [running, state]);

  const offlineMessage = useRef<number | null>(null);
  useEffect(() => {
    if (offline)
      offlineMessage.current = notify('error', "The platform service isn't running. Start it with npm run dev.");
    else if (offlineMessage.current !== null) dismiss(offlineMessage.current);
  }, [offline]);

  /** Start a backend action; the job's own messages follow. */
  const run: Run = async (action) => {
    try {
      await action();
      await refresh();
    } catch (e) {
      notify('error', e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <main>
      <header className="topbar">
        <div className="brand">
          <h1>Merchant loans</h1>
          {state?.deployment && <span className="network">Midnight {state.deployment.networkId}</span>}
        </div>
        <div className="topbar-end">
          {guideHidden && (
            <button type="button" className="quiet small" onClick={() => hideGuide(false)}>
              Demo guide
            </button>
          )}
          <nav className="roles" aria-label="View as">
            {ROLES.map((r) => (
              <button type="button" key={r.id} aria-pressed={r.id === role} onClick={() => setRole(r.id)}>
                {r.label}
              </button>
            ))}
          </nav>
        </div>
      </header>

      {state?.deployment && !guideHidden && (
        <DemoGuide
          state={state}
          claimedLoans={claimedLoans}
          round={round}
          onRestart={restart}
          here={{ role, section: sections[role] } as Place}
          go={go}
          onHide={() => hideGuide(true)}
        />
      )}

      <MessageHost />

      {!state?.deployment ? (
        <p className="empty">{state ? 'Setting up the contracts. The first start takes a few minutes.' : 'Loading…'}</p>
      ) : (
        // All three stay mounted so the lender's wallet connection survives switching views.
        <>
          <div hidden={role !== 'lend'}>
            <Lend
              deployment={state.deployment}
              onClaimed={setClaimedLoans}
              syncKey={state.jobs
                .filter((j) => j.status === 'done')
                .map((j) => j.id)
                .join()}
              section={sections.lend}
              onSection={(x) => show('lend', x)}
            />
          </div>
          <div hidden={role !== 'merchant'}>
            <Merchant
              state={state}
              job={running}
              run={run}
              section={sections.merchant}
              onSection={(x) => show('merchant', x)}
            />
          </div>
          <div hidden={role !== 'platform'}>
            <Platform
              state={state}
              job={running}
              run={run}
              section={sections.platform}
              onSection={(x) => show('platform', x)}
            />
          </div>
        </>
      )}

      <footer>
        <p>
          A demo on Midnight's test network with a test stablecoin, tUSD. Merchant data comes from Stripe test mode and
          is proven by independent Thoth attestors.
        </p>
        {state?.deployment && (
          <p>
            Contracts on Midnight Explorer:{' '}
            <a
              href={explorerLinks.contract(state.deployment.networkId, state.deployment.lending)}
              target="_blank"
              rel="noreferrer"
            >
              lending
            </a>
            ,{' '}
            <a
              href={explorerLinks.contract(state.deployment.networkId, state.deployment.tusd)}
              target="_blank"
              rel="noreferrer"
            >
              tUSD
            </a>
            .
          </p>
        )}
      </footer>
    </main>
  );
};
