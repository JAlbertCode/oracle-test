import { type KeyboardEvent, type ReactNode, useEffect, useRef, useSyncExternalStore } from 'react';
import type { Txs } from './api.js';
import { explorerLinks } from './explorer.js';
import { percent } from './format.js';

/** The gold mark for what independent attestors proved from Stripe. */
export const Proven = ({ children }: { children: ReactNode }) => (
  <span className="proof">
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M4.8 8.2l2.1 2.1 4.3-4.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
    <span>{children}</span>
  </span>
);

/** A dollar amount field (whole dollars). */
export const DollarField = ({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) => (
  <label className="field">
    <span className="sr-only">{label}</span>
    <input
      type="number"
      inputMode="numeric"
      min="1"
      step="1"
      placeholder={placeholder}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  </label>
);

/** A table of loans: one compact row each, so several fit on screen with their action in reach. */
export const LoanTable = ({ columns, children }: { columns: [string, string, string]; children: ReactNode }) => (
  <section className="table">
    <div className="row head" aria-hidden="true">
      {columns.map((c) => (
        <span key={c}>{c}</span>
      ))}
      <span />
    </div>
    <ul>{children}</ul>
  </section>
);

/** One loan: what it is, what backs it, how far along it is, and what you can do now. */
export const LoanRow = ({
  amount,
  who,
  terms,
  txs,
  backing,
  progress,
  action,
}: {
  amount: string;
  who: string;
  terms?: string;
  /** Links to the Midnight transactions behind this loan, under its terms. */
  txs?: ReactNode;
  backing: ReactNode;
  progress: ReactNode;
  action?: ReactNode;
}) => (
  <li className="row">
    <div className="loan">
      <strong>{amount}</strong> <span className="who">{who}</span>
      {terms && <span className="sub">{terms}</span>}
      {txs}
    </div>
    <div>{backing}</div>
    <div>{progress}</div>
    <div className="action">{action}</div>
  </li>
);

/** A slim bar with its caption, for table rows. */
export const MiniMeter = ({
  part,
  whole,
  label,
  caption,
  repaid = false,
}: {
  part: bigint;
  whole: bigint;
  label: string;
  caption: ReactNode;
  repaid?: boolean;
}) => {
  const pct = Math.min(100, percent(part, whole));
  return (
    <>
      <div
        className={repaid ? 'bar slim repaid' : 'bar slim'}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <div style={{ width: `${pct}%` }} />
      </div>
      <span className="sub">{caption}</span>
    </>
  );
};

type TabDef<T extends string> = {
  id: T;
  label: string;
  /** How many items the tab holds, shown beside its name. */
  count?: number;
  /** Something in the tab wants the user's attention, such as money ready to claim. */
  attention?: boolean;
};

/**
 * Tabs within a view, so lists that grow over time sit side by side instead of stacking into one long page.
 * Arrow keys move between tabs, as the ARIA tabs pattern expects.
 */
export const Tabs = <T extends string>({
  name,
  tabs,
  current,
  onChange,
  children,
}: {
  /** Unique per view; prefixes the element ids. */
  name: string;
  tabs: TabDef<T>[];
  current: T;
  onChange: (id: T) => void;
  children: ReactNode;
}) => {
  const list = useRef<HTMLDivElement>(null);
  const onKeyDown = (e: KeyboardEvent) => {
    const i = tabs.findIndex((t) => t.id === current);
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = tabs[(i + step + tabs.length) % tabs.length];
    onChange(next.id);
    list.current?.querySelector<HTMLButtonElement>(`#${name}-tab-${next.id}`)?.focus();
  };
  return (
    <div>
      <div className="subtabs" role="tablist" aria-label={name} ref={list} onKeyDown={onKeyDown}>
        {tabs.map((t) => (
          <button
            type="button"
            role="tab"
            key={t.id}
            id={`${name}-tab-${t.id}`}
            aria-selected={t.id === current}
            aria-controls={`${name}-panel`}
            tabIndex={t.id === current ? 0 : -1}
            onClick={() => onChange(t.id)}
          >
            {t.label}
            {t.count !== undefined && <span className="count">{t.count}</span>}
            {t.attention && (
              <span className="attention">
                <span className="sr-only">, needs attention</span>
              </span>
            )}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${name}-panel`} aria-labelledby={`${name}-tab-${current}`}>
        {children}
      </div>
    </div>
  );
};

type Message = { id: number; kind: 'progress' | 'done' | 'error'; text: string };

let current: Message | null = null;
let lastId = 0;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

/**
 * Show one short message at the bottom of the window. There is only ever one: a new message replaces the last.
 * Returns its id, for `dismiss`.
 */
export const notify = (kind: Message['kind'], text: string): number => {
  current = { id: ++lastId, kind, text };
  emit();
  return lastId;
};

/** Clear the message, or only the given one if it is still showing. */
export const dismiss = (id?: number) => {
  if (!current || (id !== undefined && current.id !== id)) return;
  current = null;
  emit();
};

/**
 * The message, fixed to the bottom of the window so it never moves the page. Progress stays until the work ends;
 * a success clears itself after a few seconds; an error stays until dismissed or replaced.
 */
export const MessageHost = () => {
  const m = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
  useEffect(() => {
    if (m?.kind !== 'done') return;
    const timer = setTimeout(() => dismiss(m.id), 5000);
    return () => clearTimeout(timer);
  }, [m]);
  return (
    <div className="toasts" aria-live="polite">
      {m && (
        <div key={m.id} className={`toast ${m.kind}`} role={m.kind === 'error' ? 'alert' : 'status'}>
          {m.kind === 'progress' && <span className="pulse" aria-hidden="true" />}
          <div className="toast-body">{m.text}</div>
          {m.kind !== 'progress' && (
            <button type="button" className="toast-close" aria-label="Dismiss" onClick={() => dismiss(m.id)}>
              ×
            </button>
          )}
        </div>
      )}
    </div>
  );
};

/**
 * A link that leaves the page (to Stripe or Midnight Explorer): a short label and a small arrow, the one style for
 * every outside record. `detail` (an id) shows on hover.
 */
export const ExtLink = ({ href, detail, children }: { href: string; detail?: string; children: ReactNode }) => (
  <a className="ext" href={href} target="_blank" rel="noreferrer" title={detail}>
    {children}
    <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M3.5 1.5h5v5M8.5 1.5l-7 7" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  </a>
);

/**
 * The Midnight transaction to show for a record: where the contract checked the attestors' signatures, else the one
 * that opened or recorded it.
 */
const proofTx = (txs: Txs) => txs.verified ?? txs.opened ?? txs.recorded ?? txs.returned;

/** A link to a record's Midnight transaction, if it has one, labelled "<label> on Midnight". */
export const MidnightLink = ({ network, txs, label }: { network: string; txs: Txs; label: string }) => {
  const hash = proofTx(txs);
  return hash ? (
    <ExtLink href={explorerLinks.tx(network, hash)} detail={`Transaction ${hash}`}>
      {label} on Midnight
    </ExtLink>
  ) : null;
};
