// Runs revenue_gate.compact in the Compact runtime without a network: the
// circuits execute in JavaScript and the ledger lives in memory. Adapted from
// Thoth's packages/contracts/test/helpers/sim.ts (MIT).
import {
  type ChargedState,
  type CircuitContext,
  type CircuitResults,
  createCircuitContext,
  createConstructorContext,
  dummyContractAddress,
  type JubjubPoint,
  type JubjubSchnorrSignature,
  type StateValue,
} from '@midnight-ntwrk/compact-runtime';
import { type A_Claim, Contract, type Ledger, ledger } from './managed/revenue_gate/contract/index.js';

export type Claim = A_Claim;

/** What the witnesses read: the submission being made and the caller's secret. */
export type PrivateState = {
  claim: Claim | null;
  signatures: JubjubSchnorrSignature[];
  commitRand: Uint8Array;
  holderSecret: Uint8Array;
};

export type Tier = { minRevenue: bigint; maxAdvance: bigint; feeBps: bigint };

export type DeployValues = {
  appId: Uint8Array;
  tiers: readonly Tier[];
  policyHash: Uint8Array;
  registryKeys: JubjubPoint[];
};

const ADDR = dummyContractAddress();
const COIN_PK = '0'.repeat(64);

const witnesses = (deploy: DeployValues) => ({
  getAttestationWitness: ({ privateState }: { privateState: PrivateState }) => {
    if (!privateState.claim) throw new Error('no claim in private state');
    return [privateState, [privateState.claim, privateState.signatures, privateState.commitRand]] as [
      PrivateState,
      [Claim, JubjubSchnorrSignature[], Uint8Array],
    ];
  },
  getHolderSecret: ({ privateState }: { privateState: PrivateState }) =>
    [privateState, privateState.holderSecret] as [PrivateState, Uint8Array],
  seedKeys: ({ privateState }: { privateState: PrivateState }) =>
    [privateState, deploy.registryKeys] as [PrivateState, JubjubPoint[]],
  seedAppId: ({ privateState }: { privateState: PrivateState }) =>
    [privateState, deploy.appId] as [PrivateState, Uint8Array],
  seedTiers: ({ privateState }: { privateState: PrivateState }) =>
    [privateState, deploy.tiers.map((t) => ({ ...t }))] as [PrivateState, Tier[]],
  seedPolicies: ({ privateState }: { privateState: PrivateState }) =>
    [privateState, [deploy.policyHash]] as [PrivateState, Uint8Array[]],
});

const emptyState = (): PrivateState => ({
  claim: null,
  signatures: [],
  commitRand: new Uint8Array(32),
  holderSecret: new Uint8Array(32),
});

export class RevenueGateSim {
  /** Block time in Unix seconds; null uses the runtime default. */
  now: number | null = null;

  private constructor(
    private readonly contract: Contract<PrivateState>,
    private state: StateValue | ChargedState,
  ) {}

  static async deploy(values: DeployValues): Promise<RevenueGateSim> {
    // biome-ignore lint/suspicious/noExplicitAny: generated witness types are structural
    const contract = new Contract<PrivateState>(witnesses(values) as any);
    const result = await contract.initialState(createConstructorContext(emptyState(), COIN_PK));
    return new RevenueGateSim(contract, result.currentContractState.data);
  }

  async call(name: 'qualify', privateState: PrivateState, ...args: unknown[]): Promise<void> {
    const ctx = createCircuitContext(
      name,
      ADDR,
      COIN_PK,
      this.state,
      privateState,
      undefined,
      undefined,
      undefined,
      this.now ?? undefined,
    );
    const circuit = (this.contract.circuits as Record<string, unknown>)[name] as (
      context: CircuitContext<PrivateState>,
      ...args: unknown[]
    ) => Promise<CircuitResults<PrivateState, unknown>>;
    const res = await circuit(ctx, ...args);
    this.state = res.context.callContext.currentQueryContext.state;
  }

  ledger(): Ledger {
    return ledger(this.state);
  }
}
