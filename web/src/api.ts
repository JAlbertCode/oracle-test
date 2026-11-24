// The platform backend (network/server.ts), reached through the dev server's /api proxy.
import { useCallback, useEffect, useState } from 'react';
import type { Deployment } from './chain.js';

/** The platform's job labels (network/server.ts), so a view can tell which of its buttons started the running job. */
export const JOBS = {
  connect: 'Connecting the merchant',
  sales: 'Adding sales and proving the payout',
  loan: 'Requesting a loan',
  repay: 'Collecting a repayment',
} as const;

/** What each job says when it finishes. */
export const JOB_DONE: Record<string, string> = {
  [JOBS.connect]: 'Business connected.',
  [JOBS.sales]: 'Payout proven.',
  [JOBS.loan]: 'Loan requested.',
  [JOBS.repay]: 'Repayment returned to lenders.',
};

export type Job = {
  id: string;
  label: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  error?: string;
};

/**
 * Hashes of the Midnight transactions behind a record. A Stripe claim goes on chain twice: `verified` checks the
 * attestors' signatures, `recorded` applies it.
 */
export type Txs = { verified?: string; recorded?: string; returned?: string; opened?: string };

/** A Stripe debit that repays a loan. */
export type Repayment = { debit: string; cents: bigint; recorded: boolean; remitted: boolean; txs: Txs };

export type PlatformLoan = {
  id: string;
  repayments: Repayment[];
  principal: bigint;
  totalDue: bigint;
  funded: bigint;
  collected: bigint;
  remitted: bigint;
  active: boolean;
  txs: Txs;
};

export type BackendState = {
  deployment: Deployment | null;
  merchant: {
    linked: boolean;
    /** Stripe test-mode ids: the connected account and the bank account it pays out to. */
    account: string;
    bank: string;
    txs: Txs;
    payouts: { id: string; cents: bigint; recorded: boolean; tooRecent: boolean; txs: Txs }[];
    unusedCents: bigint;
  } | null;
  loans: PlatformLoan[];
  bond: bigint;
  jobs: Job[];
};

type Raw = {
  deployment: Deployment | null;
  deployed: boolean;
  merchant?: {
    linked: boolean;
    account: string;
    bank: string;
    txs: Txs;
    payouts: { id: string; cents: string; recorded: boolean; tooRecent: boolean; txs: Txs }[];
    unusedCents: string;
  } | null;
  loans?: (Omit<PlatformLoan, 'principal' | 'totalDue' | 'funded' | 'collected' | 'remitted' | 'repayments'> &
    Record<'principal' | 'totalDue' | 'funded' | 'collected' | 'remitted', string> & {
      repayments: (Omit<Repayment, 'cents'> & { cents: string })[];
    })[];
  bond?: string;
  jobs: Job[];
};

const parse = (raw: Raw): BackendState => ({
  deployment: raw.deployment,
  merchant: raw.merchant
    ? {
        linked: raw.merchant.linked,
        account: raw.merchant.account,
        bank: raw.merchant.bank,
        txs: raw.merchant.txs,
        payouts: raw.merchant.payouts.map((p) => ({ ...p, cents: BigInt(p.cents) })),
        unusedCents: BigInt(raw.merchant.unusedCents),
      }
    : null,
  loans: (raw.loans ?? []).map((l) => ({
    ...l,
    principal: BigInt(l.principal),
    totalDue: BigInt(l.totalDue),
    funded: BigInt(l.funded),
    collected: BigInt(l.collected),
    remitted: BigInt(l.remitted),
    repayments: l.repayments.map((r) => ({ ...r, cents: BigInt(r.cents) })),
  })),
  bond: BigInt(raw.bond ?? '0'),
  jobs: raw.jobs,
});

/** Start a backend action; returns its job. */
export const post = async (path: string, body: Record<string, unknown> = {}): Promise<Job> => {
  const res = await fetch(`/api/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Job & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `request failed (${res.status})`);
  return json;
};

/** The backend's state, refreshed every few seconds. */
export const useBackend = () => {
  const [state, setState] = useState<BackendState | null>(null);
  const [offline, setOffline] = useState(false);
  const refresh = useCallback(async () => {
    try {
      const res = await fetch('/api/state');
      if (!res.ok) throw new Error(String(res.status));
      setState(parse((await res.json()) as Raw));
      setOffline(false);
    } catch {
      setOffline(true);
    }
  }, []);
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, [refresh]);
  return { state, offline, refresh };
};
