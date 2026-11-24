// Links into the Stripe Dashboard (test mode) for the records the attestors prove.
const DASHBOARD = 'https://dashboard.stripe.com';

export const stripeLinks = {
  account: (account: string) => `${DASHBOARD}/test/connect/accounts/${account}`,
  payout: (account: string, payout: string) => `${DASHBOARD}/${account}/test/payouts/${payout}`,
  debit: (account: string, debit: string) => `${DASHBOARD}/${account}/test/payments/${debit}`,
};
