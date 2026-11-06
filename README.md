# Revenue proof on Midnight with Thoth

A Stripe test business proves which revenue tier it clears, and a Midnight contract records a financing offer for that tier, without the revenue figure being revealed. Built to test [Thoth](https://github.com/txpipe-shop/thoth), txpipe's N-of-M attestation SDK for web data on Midnight.

| Revenue | Advance up to | Flat fee |
|---|---|---|
| $1,000,000+ | $150,000 | 8% |
| $250,000+ | $40,000 | 10% |
| $100,000+ | $15,000 | 12% |

The tiers are placeholders (`TIERS` in `contract/src/policy.ts`).

## How it works

1. The demo uses a Stripe test business connected to your Stripe platform account. It calls Stripe as that business with the platform key and a `Stripe-Account` header.
2. Two Reclaim witnesses fetch the business's balance (`GET https://api.stripe.com/v1/balance`) over zkTLS. Each reveals only the available amount and currency, and signs them.
3. Two Thoth attestors check each witness's evidence against the policy in `contract/src/policy.ts` and sign the claim (2 of 3).
4. `qualify` in `contract/src/revenue_gate.compact` verifies the signatures, policy, observation window and replay, checks the currency is USD, and records the offer for the highest tier the amount clears. Proving again replaces the offer, up or down, or removes it below the lowest tier. Only the business that first used a name can update it.

## Who sees what

| | Balance figure | Which Stripe account | Platform key |
|---|---|---|---|
| Demo page | no | no | no |
| Witnesses and attestors | yes | no (secret headers, redacted) | no |
| Contract ledger | no (only the tier's offer) | no | no |
| Demo server (your machine) | no (never reads it) | yes, in memory only | yes |

The server listens on 127.0.0.1 only, refuses other hosts and cross-site requests, and serves the page with a strict content security policy. Logs never print account ids or figures; `npm run dev` runs everything at `LOG_LEVEL=warn` because Reclaim's witnesses log each claim's extracted values at info level.

## Set it up

You need Node.js 22.6+, the [Compact devtools](https://docs.midnight.network/getting-started/installation#install-compact) with compiler 0.34.0 (`compact update 0.34.0`), and a built Thoth checkout next to this folder. Thoth is private; ask txpipe for access.

```bash
cd ../thoth && npm install && npm run build
cd ../oracle-test && npm install && npm test
```

`npm install` links `@thoth/*` from `../thoth` (`scripts/link-thoth.mjs`). Set `THOTH_DIR` if it lives elsewhere.

**Stripe platform account** (free, test mode):

1. Create a Stripe account, switch to test mode, and turn on Connect.
2. `cp .env.example .env` and set `STRIPE_SECRET_KEY` to its test-mode secret key.
3. In Connect settings, **Onboarding options**, **OAuth**: enable OAuth, add the redirect URI `http://localhost:3000/oauth/callback`, and set `STRIPE_CONNECT_CLIENT_ID` to the test `client_id`. Connecting through Stripe is how you sign in to the demo.

## Run it

```bash
npm run dev
```

This starts two local witnesses (ports 8101 and 8102) and the demo at http://localhost:3000.

1. **Connect with Stripe** and pick a business on Stripe's page; the demo uses it. If it can't take payments, or under **Change**, use **New test business**: the demo creates one at $0 through Stripe's Accounts v2 API with Stripe's test-mode verification values, and Stripe enables payments in about a minute. Stripe only lets a platform fill in businesses it created, so one made on Stripe's own pages (for example with "Skip this form") can't take payments here.
2. **Give it revenue**: pick a tier preset or type an amount, then **Add** or **Refund**. Your platform pays Stripe's fees on businesses the demo creates, so the business keeps the full amount and the platform's own test balance goes negative.
3. **Prove revenue.** Takes about 15 seconds. The page shows the offer, or that the business doesn't qualify yet. Change the revenue and prove again to see the offer follow.

To check a business's balance and payments in Stripe, open your platform account in test mode, then **Connect**, **Connected accounts** (`https://dashboard.stripe.com/<platform acct_...>/test/connect/accounts`), and click the business. Its **Activity** tab lists the test payments.

| Command | What it does |
|---|---|
| `npm run dev` | Witnesses and demo together (Ctrl-C stops all) |
| `npm test` | Contract and SDK tests (compiles the contract first) |
| `npm run typecheck`, `npm run lint` | TypeScript and Biome checks |

## Tests

- `contract/test/` runs the contract in the Compact runtime with test-key witnesses: tier boundaries, $0 below the lowest tier, the ledger holding only the offer, updates up and down, removal, another business refused a taken name, non-USD, replay, and unpinned attestors.
- `sdk-tests/` tests Thoth as an integrator would: the balance policy through Reclaim's own client redaction and witness check, and how the same policy behaves under the regex engines Reclaim may use. Run once with the optional `re2` module installed and once without.

## Limits

- The contract runs in the Compact runtime simulator. Compact 0.34.0 targets ledger 9, which no public network except stagenet runs today.
- The available balance equals revenue only on a test account (instant test cards, no payouts). A real lender would prove a revenue report instead.
- The witnesses and attestors see the figure, though not whose it is.
- The offer is public, so anyone can see which tier a business cleared. A proof is a snapshot; the page treats offers older than 24 hours as out of date.
- Both attestors run inside the demo server and the third registry slot is a placeholder. Test mode only; live keys are refused.

## Files

| Path | What it is |
|---|---|
| `contract/src/revenue_gate.compact` | The contract |
| `contract/src/thoth/` | Thoth's `attestation` and `attestor_registry` modules, vendored unchanged |
| `contract/src/policy.ts` | zkFetch policy, app id, tiers, slot counts |
| `contract/src/attest.ts`, `contract/src/simulator.ts` | Collect the 2-of-3 attestment; run the contract |
| `demo/server.ts`, `demo/public/index.html` | Local server and page |
| `demo/stripe.ts` | Stripe calls: v1, Accounts v2 test businesses, test payments |
| `scripts/dev.mjs`, `scripts/link-thoth.mjs` | `npm run dev`; link the Thoth checkout |
| `sdk-tests/` | Integrator tests against Thoth and Reclaim |
