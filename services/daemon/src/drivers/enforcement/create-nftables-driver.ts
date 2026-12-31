import { getErrorMessage } from '@impz/shared';
import type {
  EgressEnforcement,
  EnforcementResult,
  ForwarderPolicy,
} from '../../services/network-policy/egress-enforcement';
import { buildElementChange, buildRuleset } from './build-ruleset';
import { checkPeerAccept } from './check-peer-accept';
import { NftKilledError, createNftWriter, formatNftError } from './create-nft-writer';
import type { NftRunner } from './create-nft-writer';
import { toRulesetInput } from './to-ruleset-input';

export interface NftablesDeps {
  readonly runNft: NftRunner;

  // each ends connections that conntrack tracks: those from an address, or those between two
  readonly flushConnections: (address: string) => Promise<void>;
  readonly flushPair: (first: string, second: string) => Promise<void>;
  readonly readForwardRules: () => Promise<string>;
}

const APPLIED: EnforcementResult = { kind: 'applied' };

export function createNftablesDriver(deps: NftablesDeps): EgressEnforcement {
  const write = createNftWriter(deps.runNft);

  const state: {
    // the slots of the leases in the table; none once nobody knows which table is in force
    slots: ReadonlyMap<string, number>;

    // ends with the last table asked for
    written: Promise<EnforcementResult>;

    isPeerAcceptMissing: boolean;
  } = {
    slots: new Map(),
    written: Promise.resolve(APPLIED),
    isPeerAcceptMissing: false,
  };

  const runScript = async (script: string): Promise<EnforcementResult> => {
    try {
      await write(script);

      return APPLIED;
    } catch (error) {
      return error instanceof NftKilledError
        ? { kind: 'unknown' }
        : { kind: 'refused', reason: formatNftError(error) };
    }
  };

  const writeTable = async (policy: ForwarderPolicy): Promise<EnforcementResult> => {
    const result = await runScript(buildRuleset(toRulesetInput(policy)));

    if (result.kind === 'applied') {
      state.slots = new Map(policy.leases.map((lease) => [lease.leaseID, lease.slot]));
    }

    if (result.kind === 'unknown') {
      state.slots = new Map();
    }

    return result;
  };

  // The slot of a lease can have a new guest once a table that waits is in place, whose set the
  // change would reach, so the slot is read after the last table and in the turn that queues the
  // change.
  const changeAddresses = async (
    leaseID: string,
    buildChange: (slot: number) => string,
  ): Promise<EnforcementResult> => {
    let written: Promise<EnforcementResult>;

    do {
      written = state.written;

      await written;
    } while (written !== state.written);

    const slot = state.slots.get(leaseID);

    return slot === undefined
      ? { kind: 'refused', reason: 'the lease is not in the table' }
      : runScript(buildChange(slot));
  };

  return {
    apply: async (policy: ForwarderPolicy) => {
      state.written = writeTable(policy);

      const result = await state.written;

      if (result.kind === 'applied' && policy.peerGroups.length > 0) {
        state.isPeerAcceptMissing = await checkPeerAccept({
          readForwardRules: deps.readForwardRules,
          wasMissing: state.isPeerAcceptMissing,
        });
      }

      return result;
    },

    // the addresses that leave go first, as the set may be full
    allow: (grant, evicted = []) =>
      changeAddresses(
        grant.leaseID,
        (slot) =>
          buildElementChange('delete', slot, evicted) +
          buildElementChange('add', slot, grant.addresses),
      ),
    withdraw: (grant) =>
      changeAddresses(grant.leaseID, (slot) => buildElementChange('delete', slot, grant.addresses)),

    flush: (source, peer) => {
      // peers reach each other over IPv4 alone
      if (peer !== undefined) {
        return runFlushes([deps.flushPair(source.address, peer.address)]);
      }

      const addresses =
        source.address6 === null ? [source.address] : [source.address, source.address6];

      return runFlushes(addresses.map((address) => deps.flushConnections(address)));
    },
  };
}

async function runFlushes(flushes: readonly Promise<void>[]): Promise<EnforcementResult> {
  const settled = await Promise.allSettled(flushes);

  const failed = settled.find((flush) => flush.status === 'rejected');

  return failed === undefined
    ? APPLIED
    : { kind: 'refused', reason: getErrorMessage(failed.reason) };
}
