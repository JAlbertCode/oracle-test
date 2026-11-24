// Links to Midnight Explorer (midnightexplorer.com, community-run) for the page's transactions and contracts.
const base = (networkId: string) => `https://${networkId}.midnightexplorer.com`;
const hex = (h: string) => (h.startsWith('0x') ? h : `0x${h}`);

export const explorerLinks = {
  tx: (networkId: string, hash: string) => `${base(networkId)}/transactions/${hex(hash)}`,
  contract: (networkId: string, address: string) => `${base(networkId)}/contracts/${hex(address)}`,
};
