import { isDeepStrictEqual } from 'node:util';
import { EGRESS_MODE_TRAITS } from '@impz/api';
import type { EgressPolicy } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { GuestAttribution } from '../../host-net/attribution/types';
import type { HostNetConfig } from '../../host-net/host-net-config';
import type { SlotLease } from '../../host-net/leases/types';
import { buildRangeMatcher } from '../../host-net/net/build-range-matcher';
import type { Ipv6Plan } from '../../host-net/net/ipv6-plan';
import { NO_HOST_ROUTES } from '../../host-net/net/reach-policy';
import type { ReachPolicy } from '../../host-net/net/reach-policy';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readReleasedSlots } from '../../platform/db/read-open-removals';
import { ImpdError } from '../../platform/errors/impd-error';
import type { BucketSpec } from '../../platform/process/create-token-buckets';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import { startInterval } from '../../platform/process/start-interval';
import { buildAllowRules } from './build-allow-rules';
import { buildForwarderPolicy } from './build-forwarder-policy';
import type { ForwarderPolicyDeps } from './build-forwarder-policy';
import { createDnsForward } from './create-dns-forward';
import type { DnsForward } from './create-dns-forward';
import { createExactResolver } from './create-exact-resolver';
import { createNameGate } from './create-name-gate';
import { createQueryHandler, startResolverServer } from './create-query-handler';
import type { LeaseQueryHandler, QueryVerdict, ResolverServer } from './create-query-handler';
import type { EgressEnforcement, EnforcementResult, RegistryAddress } from './egress-enforcement';
import { createEgressSets } from './egress-sets';
import type { AddressAnswer, HeldAnswer } from './egress-sets';
import { isForwardedFreely } from './is-forwarded-freely';
import { isMissingHostAddresses } from './is-missing-host-addresses';
import { makeChangeNetworks } from './make-change-networks';
import type { NetworkChange } from './make-change-networks';
import { makeReadHostRanges } from './make-read-host-ranges';
import { makeSetPolicy } from './make-set-policy';
import type { SetPolicy } from './make-set-policy';
import { pickRenamedMembers } from './pick-renamed-members';
import { requireApplied } from './require-applied';
import { resolveNetworkName } from './resolve-network-name';
import { createOwedFlushes } from './storage/create-owed-flushes';
import type { OwedFlushes } from './storage/create-owed-flushes';
import type { PolicyTables } from './storage/open-policy-tables';
import type {
  EgressSlot,
  NetworkMember,
  PolicyGuests,
  PolicyImps,
  PolicyLease,
  PolicyLeases,
  PolicyStore,
  SlotView,
} from './types';

const MIN_TTL_S = 300;
const MAX_TTL_S = 86_400;
const MAX_ADDRESSES = 4096;
const SWEEP_MS = 30_000;
const CLOSED_RATE: BucketSpec = { size: 500, refillMs: 10 };
const OPEN_RATE: BucketSpec = { size: 2000, refillMs: 1 };

export interface EgressDeps {
  readonly config: Pick<HostNetConfig, 'subnet' | 'dns' | 'hostAddresses'> & {
    readonly egressDnsPort: number;
    readonly hostTcpPorts: readonly number[];
  };
  readonly db: ImpDatabase;
  readonly storage: PolicyTables;
  readonly store: PolicyStore;
  readonly guests: Pick<PolicyGuests, 'readGuest'>;
  readonly imps: Omit<PolicyImps, 'readImp'>;
  readonly leases: PolicyLeases;

  readonly isGranted: (impId: string, host: string) => Promise<boolean>;

  // ends the broker's plain tunnels that the policy forbids the imp
  readonly closeTunnels: (impId: string, policy: EgressPolicy) => Promise<void>;

  readonly ipv6?: Ipv6Plan | null;
  readonly reach: ReachPolicy;

  readonly testRegistry?: RegistryAddress | null;

  readonly enforcement: EgressEnforcement;
  readonly forward?: DnsForward;
  readonly resolveExact?: (name: string) => Promise<readonly AddressAnswer[]>;
  readonly now: () => number;

  readonly repeat?: (run: () => void, durationMs: number) => () => void;

  // the resolver reads no query of a source with no open lease, and keys its per-guest state by
  // the lease
  readonly attribution: GuestAttribution;
}

export interface EgressService {
  readonly start: () => Promise<void>;
  readonly stop: () => void;

  readonly requirePolicy: (policy: EgressPolicy) => void;
  readonly isEnforced: () => boolean;

  // Puts the imp's rules on its slot, and writes no table when they are there already. Refuses when
  // impd can't enforce the imp's policy.
  readonly prepareSlot: (impId: string) => Promise<Refused | null>;

  // Rebuilds the table and the network members from the database, so the private DNS answers with
  // the names of imps that moved to another project. A failure is logged, not thrown.
  readonly refreshTable: () => Promise<void>;

  // closes the slot's rules and clears its address sets; idempotent
  readonly releaseSlot: (slot: number) => Promise<void>;

  // closes every connection tracked from the lease's addresses
  readonly flushFlows: (
    lease: Pick<SlotLease, 'leaseId' | 'outsideIp' | 'outsideIp6'>,
  ) => Promise<void>;

  // Refuses the resolver queries of the lease's address, and returns once those that it sent before
  // are read; then drops the resolver's state for the lease. None when the resolver is not running.
  readonly drainResolver: (lease: Pick<SlotLease, 'leaseId' | 'outsideIp'>) => Promise<void>;

  readonly owed: OwedFlushes;
  readonly changeNetworks: <T>(change: NetworkChange<T>) => Promise<T | Refused>;
  readonly setPolicy: SetPolicy;

  readonly checkName: (slot: number, name: string) => Promise<QueryVerdict | null>;
  readonly writeAnswers: (
    slot: number,
    names: readonly string[],
    answers: readonly AddressAnswer[],
  ) => Promise<void>;
  readonly runSweep: () => Promise<void>;

  readonly readAnswers: (slot: number) => readonly HeldAnswer[];
}

export function createEgressService(deps: EgressDeps): EgressService {
  const now = deps.now;
  const repeat = deps.repeat ?? startInterval;
  const flushes = createOwedFlushes(deps);
  const forward = deps.forward ?? createDnsForward(deps.config.dns);
  const ipv6 = deps.ipv6 ?? null;
  const reach = deps.reach;

  const sets = createEgressSets({
    minTtlS: MIN_TTL_S,
    maxTtlS: MAX_TTL_S,
    maxPerSlot: MAX_ADDRESSES,
  });

  const mutex = buildKeyedMutex();
  const startRanges = reach.buildRanges(NO_HOST_ROUTES);
  const readHostRanges = makeReadHostRanges(reach);

  let released = new Set<number>();

  const state: {
    slots: Map<number, SlotView>;

    members: readonly NetworkMember[];
    networkNames: ReadonlySet<string>;

    unenforced: string | null;
    server: ResolverServer | null;
    handle: LeaseQueryHandler | null;
    stopSweep: (() => void) | null;

    isScreened: (address: string) => boolean;

    publicUnenforced: string | null;
    denyListMissing: boolean;

    // the last change was refused, so the table in force may allow what impd no longer does
    isTableOwed: boolean;

    // the firewall never answered for the last table, so no guest is known to have its rules
    isTableUnknown: boolean;

    // the imps left out of the table until they have a lease
    leaseless: readonly string[];

    // a sweep meets the same fault every 30 s, so it is logged once until it changes
    loggedFault: string | null;

    unfollow: (() => void) | null;
  } = {
    slots: new Map(),
    members: [],
    networkNames: new Set(),
    unenforced: null,
    server: null,
    handle: null,
    stopSweep: null,
    isScreened: buildRangeMatcher([...startRanges.public4, ...startRanges.public6]),
    publicUnenforced: null,
    denyListMissing: false,
    isTableOwed: false,
    isTableUnknown: false,
    leaseless: [],
    loggedFault: null,
    unfollow: null,
  };

  // a connection that ends before the rules forbid it can open again, so what is owed waits for them
  const owed: OwedFlushes = {
    ...flushes,
    runOwed: (change) => (state.isTableOwed ? Promise.resolve(null) : flushes.runOwed(change)),
  };

  const policyDeps: ForwarderPolicyDeps = {
    config: deps.config,
    ipv6,
    testRegistry: deps.testRegistry ?? null,
    listAddresses: sets.listAddresses,
    maxAddresses: MAX_ADDRESSES,
  };

  // On a host whose firewall failed at the start, only a retry writes a table.
  const applyTable = (isRetry = false): Promise<void> =>
    mutex.runExclusive('table', async () => {
      const isWritten = isRetry || state.unenforced === null;

      state.isTableOwed ||= isWritten;

      const rows = await deps.store.listSlots();
      const leaseIDs = await deps.leases.listLeaseIDs();

      const slots = new Map<number, SlotView>();

      for (const entry of rows) {
        const leaseID = leaseIDs.get(entry.impId);

        // an imp gets its lease in its first start, and its rules after that
        if (leaseID !== undefined && !released.has(entry.slot)) {
          slots.set(entry.slot, { leaseID, entry, rules: buildAllowRules(entry.policy.allow) });
        }
      }

      state.leaseless = rows.map((entry) => entry.impId).filter((impId) => !leaseIDs.has(impId));

      const allMembers = await deps.store.listMembers();

      const members = allMembers.filter((member) => !released.has(member.slot));

      const networks = await deps.store.listNetworks();

      // A renamed member takes its new name before the write, which can take time; a member that
      // joins waits for it, so no name resolves to a pair the table does not yet connect.
      state.members = pickRenamedMembers(state.members, members);

      // The private DNS reads the members and the names, and they come from the database, not
      // from the ruleset, so a rejected write leaves them current: a stale answer would name the
      // placement an imp had before it moved.
      try {
        if (isWritten) {
          const hasPublic = [...slots.values()].some(
            (view) => EGRESS_MODE_TRAITS[view.entry.policy.mode].isPublic,
          );

          const host = await readHostRanges(hasPublic);

          const policy = buildForwarderPolicy(policyDeps, { views: slots, members, host });

          const result = await deps.enforcement.apply(policy);

          // a table that was refused leaves the one that nobody knows
          state.isTableUnknown =
            result.kind === 'unknown' || (state.isTableUnknown && result.kind === 'refused');

          requireApplied(result);

          state.unenforced = null;
          state.isTableOwed = false;
          state.isScreened = buildRangeMatcher([...host.ranges.public4, ...host.ranges.public6]);
          state.publicUnenforced = host.error;

          const isMissing = isMissingHostAddresses(hasPublic, deps.config.hostAddresses);

          if (isMissing && !state.denyListMissing) {
            getImpdLogger('egress').warning(
              "a public imp exists and IMP_HOST_ADDRESSES is empty, so only IMP_EGRESS_DENY keeps it from the Docker host's own addresses and networks; the systemd unit and the NixOS module fill it at each start, compose does not (docs/architecture/network/guest-networking.md#egress-and-dns)",
            );
          }

          state.denyListMissing = isMissing;
        }
      } finally {
        state.members = members;

        state.networkNames = new Set(networks.map((network) => network.name));
      }

      for (const slot of state.slots.keys()) {
        if (!slots.has(slot)) {
          sets.clear(slot);
        }
      }

      state.slots = slots;
    });

  // why this host can't hold a guest to the policy, or null when it can
  const findFault = (policy: EgressPolicy): string | null => {
    const traits = EGRESS_MODE_TRAITS[policy.mode];

    if (traits.needsRuleset && state.unenforced !== null) {
      return `impd cannot enforce a ${policy.mode} egress policy here: ${state.unenforced}`;
    }

    return traits.isPublic && state.publicUnenforced !== null
      ? `impd cannot read the routes a public egress policy needs: ${state.publicUnenforced}`
      : null;
  };

  // Answers why the table, or the policy with it, isn't in force, or null when both are. An open
  // policy needs no firewall, so a host that has none refuses it nothing.
  const tryApply = async (policy: EgressPolicy | null): Promise<string | null> => {
    try {
      await applyTable(true);
    } catch (error) {
      const why = getErrorMessage(error);

      if (why !== state.loggedFault) {
        getImpdLogger('egress').warning('rebuilding the table: {error}', { error: why });
      }

      state.loggedFault = why;

      if (state.unenforced === null) {
        return why;
      }

      state.unenforced = why;

      return policy === null ? why : findFault(policy);
    }

    state.loggedFault = null;

    return policy === null ? null : findFault(policy);
  };

  // The sets have changed by the time the firewall refuses a change of them, so the next table puts
  // the two in line.
  const watchChange = async (change: Promise<EnforcementResult>): Promise<EnforcementResult> => {
    const result = await change;

    state.isTableOwed ||= result.kind !== 'applied';

    return result;
  };

  const gate = createNameGate({
    findSlot: (slot) => state.slots.get(slot),
    sets,
    enforcement: {
      allow: (grant, evicted) => watchChange(deps.enforcement.allow(grant, evicted)),
      withdraw: (grant) => watchChange(deps.enforcement.withdraw(grant)),
    },
    isGranted: deps.isGranted,
    resolveExact: deps.resolveExact ?? createExactResolver(deps.config.dns, ipv6 !== null),
    now,
  });

  const startDNS = async (): Promise<void> => {
    const handle = createQueryHandler({
      attribution: deps.attribution,
      ipv6: ipv6 !== null,
      resolveLocal: (slot, query) =>
        resolveNetworkName(
          { names: state.networkNames, members: state.members },
          deps.config.subnet,
          { slot, ...query },
        ),
      checkName: gate.checkName,
      writeAnswers: gate.writeAnswers,
      forward,
      isScreened: (address) => state.isScreened(address),
      maxTtlS: MIN_TTL_S,
      readRate: (slot) =>
        isForwardedFreely(state.slots.get(slot)?.entry.policy) ? OPEN_RATE : CLOSED_RATE,
      now,
    });

    state.handle = handle;

    state.server = await startResolverServer(deps.config.egressDnsPort, deps.attribution, handle, {
      now,
    });

    for (const slot of state.slots.keys()) {
      ignoreRejection(gate.resolveExactNames(slot), 'resolveExactNames logs each failure');
    }
  };

  const isInForce = (imp: EgressSlot, lease: PolicyLease | null): boolean => {
    const held = state.slots.get(imp.slot);

    return (
      !state.isTableUnknown &&
      !released.has(imp.slot) &&
      held !== undefined &&
      held.leaseID === lease?.leaseID &&
      held.entry.guestIp === imp.guestIp &&
      isDeepStrictEqual(held.entry.policy, imp.policy) &&
      findFault(imp.policy) === null
    );
  };

  // runs in the queue, so the imp is read again: a change that ran before may have applied its rules
  const applySlot = async (impId: string): Promise<string | null> => {
    const imp = await deps.store.readSlot(impId);
    const lease = await deps.leases.readImpLease(impId);

    if (imp === undefined || isInForce(imp, lease)) {
      return null;
    }

    if (released.has(imp.slot) || state.slots.get(imp.slot)?.entry.impId !== impId) {
      released.delete(imp.slot);
      sets.clear(imp.slot);
    }

    const why = await tryApply(imp.policy);

    ignoreRejection(gate.resolveExactNames(imp.slot), 'resolveExactNames logs each failure');

    // an open imp starts when its rules fail, and reaches nothing until they are in place
    return EGRESS_MODE_TRAITS[imp.policy.mode].needsRuleset ? why : null;
  };

  // brings the host in line with the rows where an earlier try failed
  const applyOwed = async (): Promise<void> => {
    // a start of impd writes the leases of imps from before leases after its first table
    const leaseIDs = await deps.leases.listLeaseIDs();

    const hasNewLease = state.leaseless.some((impId) => leaseIDs.has(impId));

    const isBehind =
      state.isTableOwed ||
      state.publicUnenforced !== null ||
      state.unenforced !== null ||
      hasNewLease;

    const why = isBehind ? await tryApply(null) : null;

    // a table that was applied after the call that asked for it has closed no tunnel
    for (const view of state.slots.values()) {
      await deps.closeTunnels(view.entry.impId, view.entry.policy);
    }

    if (why !== null) {
      return;
    }

    await owed.runOwed([]);

    if (state.server === null) {
      await startDNS();
    }
  };

  const runSweep = async (): Promise<void> => {
    await mutex.runExclusive('policy', applyOwed);
    await gate.removeExpired();
  };

  const runLoggedSweep = async (): Promise<void> => {
    try {
      await runSweep();
    } catch (error) {
      getImpdLogger('egress').warning('sweep: {error}', { error: getErrorMessage(error) });
    }
  };

  const requirePolicy = (policy: EgressPolicy): void => {
    const why = findFault(policy);

    if (why !== null) {
      throw new ImpdError('POLICY_NOT_IN_FORCE', { message: why });
    }
  };

  return {
    start: async () => {
      released = await readReleasedSlots(deps.db);

      try {
        await applyTable();
      } catch (error) {
        state.unenforced = getErrorMessage(error);

        await applyTable();

        const closed = [...state.slots.values()].filter(
          (view) => EGRESS_MODE_TRAITS[view.entry.policy.mode].needsRuleset,
        );

        getImpdLogger('egress').error(
          'NO FIREWALL: {unenforced}; imps with a public, box or none policy will not start ({length} now)',
          { unenforced: state.unenforced, length: String(closed.length) },
        );
      }

      if (state.unenforced === null) {
        await owed.runOwed([]);

        await startDNS();
      }

      state.unfollow = deps.imps.followImps('all', (news) => {
        const isClaimOver = (news.before?.claim ?? null) !== null && news.after?.claim === null;

        if (isClaimOver && state.isTableOwed) {
          ignoreRejection(runLoggedSweep(), 'runLoggedSweep logs the failure');
        }
      });

      state.stopSweep = repeat(() => {
        ignoreRejection(runLoggedSweep(), 'runLoggedSweep logs the failure');
      }, SWEEP_MS);
    },

    stop: () => {
      state.unfollow?.();
      state.server?.stop();
      state.stopSweep?.();
    },

    requirePolicy,
    isEnforced: () => state.unenforced === null,

    prepareSlot: async (impId) => {
      const imp = await deps.store.readSlot(impId);
      const lease = await deps.leases.readImpLease(impId);

      if (imp === undefined || isInForce(imp, lease)) {
        return null;
      }

      const why = await mutex.runExclusive('policy', () => applySlot(impId));

      return why === null ? null : buildRefused('POLICY_NOT_IN_FORCE', why);
    },

    refreshTable: async () => {
      await tryApply(null);
    },

    releaseSlot: (slot) =>
      mutex.runExclusive('policy', async () => {
        released.add(slot);
        sets.clear(slot);

        await applyTable();
      }),

    flushFlows: async (lease) => {
      const result = await deps.enforcement.flush({
        leaseID: lease.leaseId,
        address: lease.outsideIp,
        address6: lease.outsideIp6,
      });

      requireApplied(result);
    },

    drainResolver: async (lease) => {
      await state.server?.drainSource(lease.outsideIp);

      // after the drain, so no query still in flight makes the bucket again
      state.handle?.forgetLease(lease.leaseId);
    },

    owed,
    changeNetworks: makeChangeNetworks({
      mutex,
      tryApply: () => tryApply(null),
      runOwed: () => owed.runOwed([]),
    }),

    setPolicy: makeSetPolicy({
      storage: deps.storage,
      guests: deps.guests,
      imps: deps.imps,
      owed,
      mutex,
      sets,
      tryApply,
      closeTunnels: deps.closeTunnels,
      restrictAnswers: gate.restrictAnswers,
      resolveExactNames: gate.resolveExactNames,
    }),

    checkName: gate.checkName,
    writeAnswers: gate.writeAnswers,
    runSweep,
    readAnswers: (slot) => sets.listAnswers(slot, now()),
  };
}
