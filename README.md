# Peer-to-peer lending on Midnight with Thoth

Individuals lend a stablecoin to merchants on a Stripe Connect platform, and
every Stripe fact the contract relies on (a merchant's bank account, its
payouts, each repayment) arrives as a claim signed by 2 of 3 independent
attestors through [Thoth](https://github.com/txpipe-shop/thoth), txpipe's
N-of-M attestation SDK for web data. Lenders don't have to take the platform
operator's word for any of it, and merchants' figures stay off the public ledger.

Each claim is a Thoth zkFetch: Reclaim witnesses fetch a Stripe API response
over zkTLS and reveal only the fields a policy names, Thoth attestors check the
evidence against the policy and sign, and the Compact contract verifies the
signatures in-circuit.

## How it works

| Step | Who | What the contract checks |
|---|---|---|
| Link bank | Merchant | A claim of `GET /v1/accounts/{acct}/external_accounts/{ba}`: the bank account and the Stripe account that owns it. The linking holder becomes the merchant's owner. |
| Record payouts | Merchant | A claim of `GET /v1/payouts/{po}`: paid, card-funded, USD, to the linked bank account, made inside the age window (about 4 to 90 days ago in production). Each payout id counts once, ever. |
| Request a loan | Merchant | Opens its link claim to prove ownership. At most half the payouts not yet behind a loan. The loan uses twice its principal of them and leaves the rest for later loans, so no payout backs two loans. |
| Fund | Lenders | Any amount until the principal is reached; then the principal goes to the operator, who pays the merchant in fiat. Unfilled loans refund after the deadline. |
| Repay | Operator | Debits the merchant's Stripe balance (an account debit tagged with the loan id). A claim of `GET /v1/charges/{py}` counts it once, against that loan, only if it came from the loan's merchant account. |
| Remit | Operator | Returns collected repayments to the contract in the stablecoin. |
| Bond | Anyone | If collected repayments aren't remitted within the grace period, the operator's bond covers the shortfall. |
| Claim | Lenders | Each lender takes its pro-rata share of what has been remitted. |

Claims are anchored to records that carry their own ids (bank accounts,
payouts, debits) rather than to the Stripe account: Stripe picks the account
from the API key and the `Stripe-Account` header, which a claim's
`subjectHash` doesn't cover, so a claim about "the account" can't say which
account it was.

Each claim goes on chain in two transactions: `submitClaim` verifies the
attestors' signatures and stores the claim, then `linkBank`, `recordPayout` or
`recordRepayment` opens the stored claim and applies it. Keeping verification
in one circuit keeps the others small enough to prove on an ordinary machine.

**Protects against:** one payout backing two loans or being counted twice under
a fresh identity; anyone but the merchant borrowing against its payouts; a
repayment that is invented, counted twice, or taken from another merchant's
account; the operator keeping collected repayments, up to its bond; Stripe test
data in production (`STRIPE_LIVEMODE=true` makes every policy require
`"livemode": true`).

**Doesn't protect against:** borrowing elsewhere against the same revenue;
money a merchant pays itself or transfers in before a payout; a lent or rented
Stripe login; default when sales stop; operator fraud beyond the bond.

**Who sees what:** the witnesses and attestors see the fields each policy
reveals (ids, amounts, dates), never the platform's API key. The public ledger
holds the Stripe ids the contract checks against (bank account, connected
account, payout and debit ids), loan terms and totals, but no merchant names,
balances or sales figures beyond the payout totals behind each loan. A
production deployment that must hide those ids would hash them, at the cost of
larger circuits.

## Requirements in practice

- Repayment by account debit works only on Connect accounts where the platform
  carries the business's losses (Express or Custom style); Stripe refuses
  debits on Standard accounts.
- Lending is a restricted business at Stripe: an operator needs Stripe's
  approval ([restricted businesses](https://stripe.com/legal/restricted-businesses))
  and its own legal review.
- Converting between the stablecoin and fiat is the operator's job. The example
  uses `contract/src/tusd.compact`, a test token anyone can mint.
- Thoth's client runs on Node, so claims are collected on the operator's
  backend, which holds the platform's Stripe key.

## Run it

You need Node.js 22.6+, git, Docker, and the [Compact devtools](https://docs.midnight.network/getting-started/installation#install-compact)
with compiler 0.36.1 (`compact update 0.36.1`). Then:

1. Install, including Thoth from source (it isn't on npm yet):
   ```bash
   npm install
   npm run setup:thoth
   ```
   `setup:thoth` clones Thoth at the tested commit into `.thoth/`. Set
   `THOTH_REPO` to clone from another remote or a local copy, or `THOTH_DIR`
   to use a Thoth checkout you build yourself.
2. Start a [Midnight proof server](https://docs.midnight.network/) on port 6300
   with at least 4 GB of memory available to it.
3. Create a Stripe account, switch to test mode, turn on Connect, then
   `cp .env.example .env` and set `STRIPE_SECRET_KEY` to the test-mode secret key.
4. Fund a Midnight test wallet for the platform (the operator): put its 32-byte
   hex master seed in `WALLET_SEED` and register its NIGHT for DUST
   (`npm run wallet -- register`).
5. Start everything:
   ```bash
   WALLET_SEED=... npm run dev
   ```
   and open http://localhost:5173. The first start builds the contracts' keys
   and deploys them, which takes a few minutes.

The page has three views:

- **Merchant:** connect a Stripe test business, add test sales and payouts
  (each payout is proven by the attestors and recorded), and request a loan.
- **Lender:** connect a Midnight wallet, get test tUSD, fund open
  loans, and claim repayments once the platform returns them.
- **Platform:** collect a repayment from the merchant's Stripe balance; it is
  proven, credited to the loan and returned in tUSD for lenders to claim.

Every on-chain step links to its transaction on
[Midnight Explorer](https://midnightexplorer.com) (community-run), and the
footer links to both contracts, so viewers can check each step themselves.

Set `MIDNIGHT_NETWORK=preprod` to use Preprod instead of Preview (default).
Preprod is reached through Blockfrost and needs `BLOCKFROST_PROJECT_ID`. The
wallet must be on the same network.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Witnesses, platform service and page together |
| `npm test` | The lending lifecycle in the Compact runtime, no network |
| `npm run e2e` | The whole flow headless on a fresh deployment |
| `npm run typecheck`, `npm run lint` | TypeScript and Biome checks (`npm run lint:fix` applies fixes) |
| `npm run setup:thoth` | Install Thoth from source at the tested commit |
| `npm run wallet -- status` / `-- register` | Wallet balances; register NIGHT for DUST |

## Files

| Path | What it is |
|---|---|
| `contract/src/p2p_lending.compact` | The lending contract |
| `contract/src/tusd.compact` | The test stablecoin (6 decimals; the lending contract counts cents) |
| `contract/src/lending.ts` | The three Stripe policies (link, payout, debit) and claim collection |
| `contract/src/witnesses.ts` | The contract's private state and witnesses (browser-safe) |
| `contract/src/attest.ts` | zkFetch attestors with Jubjub keys |
| `contract/src/thoth/` | Thoth's `attestation` and `attestor_registry` modules, unchanged (Apache-2.0, see `LICENSE` and `NOTICE` there) |
| `contract/test/` | The lifecycle tests and an offline test witness |
| `network/operator.ts`, `network/server.ts` | The platform's backend and its local API |
| `network/` (other files) | Wallet, providers, attestors, Stripe client, headless run |
| `web/` | The page (React, Vite) and its wallet connection |
| `scripts/` | Installing Thoth; `npm run dev` |

This example is licensed under Apache-2.0 (see `LICENSE`). `@thoth/zk-tls`, which
it uses at runtime, is licensed AGPL-3.0-only.
