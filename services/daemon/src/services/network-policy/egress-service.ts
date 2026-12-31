import { EGRESS_MODE_TRAITS } from '@impz/api';
import type { EgressPolicy } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import type { GuestAttribution } from '../../host-net/attribution/types';
import type { HostNetConfig } from '../../host-net/host-net-config';
import type { SlotLease } from '../../host-net/leases/types';
import { buildRangeMatcher } from '../../host-net/net/build-range-matcher';
import { deriveGuestIp6 } from '../../host-net/net/derive-guest-ip6';
import { formatSubnet, parseIpv4 } from '../../host-net/net/derive-slot-address';
import type { Ipv6Plan } from '../../host-net/net/ipv6-plan';
import { NO_HOST_ROUTES } from '../../host-net/net/reach-policy';
import type { HostRoutes, ReachPolicy, ReachRanges } from '../../host-net/net/reach-policy';
import type { ImpRightsWriter } from '../../platform/db/imp-rights-writer';
import { listNetworkMembers, listNetworkNames } from '../../platform/db/list-networks';
import type { NetworkMember } from '../../platform/db/list-networks';
import type { ImpDatabase } from '../../platform/db/open-database';
import { listEgressSlots, readEgressSlot } from '../../platform/db/read-egress-policy';
import type { EgressSlot } from '../../platform/db/read-egress-policy';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { readReleasedSlots } from '../../platform/db/read-open-removals';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import type { BucketSpec } from '../../platform/process/create-token-buckets';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import { startInterval } from '../../platform/process/start-interval';
import { buildAllowRules, isNameAllowed, listExactNames } from './build-allow-rules';
import type { AllowRules } from './build-allow-rules';
import { buildElementChange, buildRuleset } from './build-ruleset';
import type { RegistryAddress } from './build-ruleset';
import { checkPeerAccept } from './check-peer-accept';
import { createDnsForward } from './create-dns-forward';
import type { DnsForward } from './create-dns-forward';
import { createExactResolver } from './create-exact-resolver';
import { createNftWriter, formatNftError } from './create-nft-writer';
import type { NftRunner } from './create-nft-writer';
import { createQueryHandler, startResolverServer } from './create-query-handler';
import type { LeaseQueryHandler, QueryVerdict, ResolverServer } from './create-query-handler';
import { createEgressSets, restrictPolicyAnswers } from './egress-sets';
import type { AddressAnswer, HeldAnswer } from './egress-sets';
import { isForwardedFreely } from './is-forwarded-freely';
import { isMissingHostAddresses } from './is-missing-host-addresses';
import { listPeerGroups } from './list-peer-groups';
import { makeChangeNetworks } from './make-change-networks';
import type { NetworkChange } from './make-change-networks';
import { makeSetPolicy } from './make-set-policy';
import { pickRenamedMembers } from './pick-renamed-members';
import { resolveNetworkName } from './resolve-network-name';

const MIN_TTL_S = 300;
const MAX_TTL_S = 86_400;
const SET_SIZE = 4096;
const SWEEP_MS = 30_000;
const CLOSED_RATE: BucketSpec = { size: 500, refillMs: 10 };
const OPEN_RATE: BucketSpec = { size: 2000, refillMs: 1 };

export interface EgressDeps {
  readonly config: Pick<HostNetConfig, 'subnet' | 'dns' | 'hostAddresses'> & {
    readonly egressDnsPort: number;
    readonly hostTcpPorts: readonly number[];
  };
  readonly db: ImpDatabase;
  readonly writeImpRights: ImpRightsWriter;

  readonly isGranted: (impId: string, host: string) => Promise<boolean>;
  readonly closeTunnels: (impId: string, keep: (host: string) => boolean) => void;

  readonly ipv6?: Ipv6Plan | null;
  readonly reach: ReachPolicy;

  readonly testRegistry?: RegistryAddress | null;

  readonly runNft: NftRunner;
  readonly flushConnections: (guestIp: string) => Promise<void>;
  readonly flushPair: (first: string, second: string) => Promise<void>;
  readonly readForwardRules: () => Promise<string>;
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

  // Puts the imp's rules on its slot, and writes no table when they are there already. Throws when
  // impd can't enforce the imp's policy.
  readonly prepareSlot: (impId: string) => Promise<void>;

  // Rebuilds the table and the network members from the database, so the private DNS answers with
  // the names of imps that moved to another project. A failure is logged, not thrown.
  readonly refreshTable: () => Promise<void>;

  // closes the slot's rules and clears its address sets; idempotent
  readonly releaseSlot: (slot: number) => Promise<void>;

  // closes every connection tracked from the guest address
  readonly flushFlows: (guestIp: string) => Promise<void>;

  // Refuses the resolver queries of the lease's address, and returns once those that it sent before
  // are read; then drops the resolver's state for the lease. None when the resolver is not running.
  readonly drainResolver: (lease: Pick<SlotLease, 'leaseId' | 'outsideIp'>) => Promise<void>;

  readonly changeNetworks: <T>(change: NetworkChange<T>) => Promise<T>;
  readonly readPolicy: (name: ImpTarget) => Promise<EgressPolicy>;
  readonly setPolicy: (name: ImpTarget, policy: EgressPolicy) => Promise<EgressPolicy>;

  readonly checkName: (slot: number, name: string) => Promise<QueryVerdict | null>;
  readonly writeAnswers: (
    slot: number,
    names: readonly string[],
    answers: readonly AddressAnswer[],
  ) => Promise<void>;
  readonly runSweep: () => Promise<void>;

  readonly readAnswers: (slot: number) => readonly HeldAnswer[];
}

interface SlotView {
  readonly entry: EgressSlot;
  readonly rules: AllowRules;
}

interface HostRanges {
  readonly ranges: ReachRanges;
  readonly uplinks: HostRoutes['uplinks'];

  readonly error: string | null;
}

export function createEgressService(deps: EgressDeps): EgressService {
  const now = deps.now;
  const repeat = deps.repeat ?? startInterval;
  const write = createNftWriter(deps.runNft);
  const flushConnections = deps.flushConnections;
  const flushPair = deps.flushPair;
  const readForwardRules = deps.readForwardRules;
  const forward = deps.forward ?? createDnsForward(deps.config.dns);
  const ipv6 = deps.ipv6 ?? null;
  const reach = deps.reach;
  const resolveExact = deps.resolveExact ?? createExactResolver(deps.config.dns, ipv6 !== null);
  const sets = createEgressSets({ minTtlS: MIN_TTL_S, maxTtlS: MAX_TTL_S, maxPerSlot: SET_SIZE });
  const mutex = buildKeyedMutex();
  const startRanges = reach.buildRanges(NO_HOST_ROUTES);

  const readHostRanges = async (hasPublic: boolean): Promise<HostRanges> => {
    try {
      const host = await reach.read(hasPublic);

      return { ranges: host.ranges, uplinks: host.uplinks, error: null };
    } catch (error) {
      const message = getErrorMessage(error);

      getImpdLogger('egress').warning("reading the host container's routes: {message}", {
        message,
      });

      return {
        ranges: startRanges,
        uplinks: NO_HOST_ROUTES.uplinks,
        error: hasPublic ? message : null,
      };
    }
  };

  let released = new Set<number>();

  const state: {
    slots: Map<number, SlotView>;
    restrictions: Map<number, AllowRules>;

    members: readonly NetworkMember[];
    networkNames: ReadonlySet<string>;

    peerAcceptMissing: boolean;
    unenforced: string | null;
    server: ResolverServer | null;
    handle: LeaseQueryHandler | null;
    stopSweep: (() => void) | null;

    isScreened: (address: string) => boolean;

    publicUnenforced: string | null;
    denyListMissing: boolean;
  } = {
    slots: new Map(),
    restrictions: new Map(),
    members: [],
    networkNames: new Set(),
    peerAcceptMissing: false,
    unenforced: null,
    server: null,
    handle: null,
    stopSweep: null,
    isScreened: buildRangeMatcher([...startRanges.public4, ...startRanges.public6]),
    publicUnenforced: null,
    denyListMissing: false,
  };

  const findGuestIp6 = (guestIp: string): string | null => {
    const ip = parseIpv4(guestIp);

    return ipv6 === null || ip === null ? null : deriveGuestIp6(ipv6.prefix, ip);
  };

  const buildScript = (
    views: ReadonlyMap<number, SlotView>,
    host: HostRanges,
    members: readonly NetworkMember[],
  ): string =>
    buildRuleset({
      networks: listPeerGroups(members),
      subnet: formatSubnet(deps.config.subnet),
      dnsServers: deps.config.dns,
      privateRanges: host.ranges.private4,
      blocked6: host.ranges.blocked6,
      public4: host.ranges.public4,
      public6: host.ranges.public6,
      uplinks4: host.uplinks.ipv4,
      uplinks6: host.uplinks.ipv6,
      dnsPort: deps.config.egressDnsPort,
      hostTcpPorts: deps.config.hostTcpPorts,
      setSize: SET_SIZE,
      slots: [...views.values()].map((view) => ({
        slot: view.entry.slot,
        tap: `imp${String(view.entry.slot)}`,
        guestIp: view.entry.guestIp,
        guestIp6: findGuestIp6(view.entry.guestIp),
        mode: view.entry.policy.mode,
        cidrs: EGRESS_MODE_TRAITS[view.entry.policy.mode].hasAllowList ? view.rules.cidrs : [],
        addresses: EGRESS_MODE_TRAITS[view.entry.policy.mode].hasAllowList
          ? sets.listAddresses(view.entry.slot)
          : [],
        testRegistry: view.entry.isBuilder ? (deps.testRegistry ?? null) : null,
      })),
    });

  const applyTable = (): Promise<void> =>
    mutex.runExclusive('table', async () => {
      const rows = await listEgressSlots(deps.db);

      const slots = new Map<number, SlotView>();

      for (const entry of rows) {
        if (!released.has(entry.slot)) {
          slots.set(entry.slot, { entry, rules: buildAllowRules(entry.policy.allow) });
        }
      }

      const allMembers = await listNetworkMembers(deps.db);

      const members = allMembers.filter((member) => slots.has(member.slot));

      const networkNames = await listNetworkNames(deps.db);

      // A renamed member takes its new name before the write, which can wait on nft; a member that
      // joins waits for it, so no name resolves to a pair the table does not yet connect.
      state.members = pickRenamedMembers(state.members, members);

      // The private DNS reads the members and the names, and they come from the database, not
      // from the ruleset, so a rejected write leaves them current: a stale answer would name the
      // placement an imp had before it moved.
      try {
        if (state.unenforced === null) {
          const hasPublic = [...slots.values()].some(
            (view) => EGRESS_MODE_TRAITS[view.entry.policy.mode].isPublic,
          );

          const host = await readHostRanges(hasPublic);

          await write(buildScript(slots, host, members));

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

        state.networkNames = new Set(networkNames);
      }

      for (const slot of state.slots.keys()) {
        if (!slots.has(slot)) {
          sets.clear(slot);
        }
      }

      state.slots = slots;

      if (state.unenforced === null && members.length > 0) {
        state.peerAcceptMissing = await checkPeerAccept({
          readForwardRules,
          wasMissing: state.peerAcceptMissing,
        });
      }
    });

  const tryApplyTable = async (): Promise<void> => {
    try {
      await applyTable();
    } catch (error) {
      getImpdLogger('egress').warning('rebuilding the table: {error}', {
        error: getErrorMessage(error),
      });
    }
  };

  const isAdmitted = (slot: number, rules: AllowRules, name = ''): boolean =>
    isNameAllowed(rules, name) || sets.isAlias(slot, name, now());

  const writeAnswers = async (
    slot: number,
    names: readonly string[],
    answers: readonly AddressAnswer[],
  ): Promise<void> => {
    const view = state.slots.get(slot);
    const restriction = state.restrictions.get(slot);

    // The lookup took time, and the policy may have changed since, so the name is checked again.
    if (
      view === undefined ||
      !hasAllowList(view) ||
      !isAdmitted(slot, view.rules, names[0]) ||
      (restriction !== undefined && !isAdmitted(slot, restriction, names[0]))
    ) {
      return;
    }

    const change = sets.record(slot, names, answers, now());

    const script =
      (change.removed.length > 0 ? buildElementChange('delete', slot, change.removed) : '') +
      (change.added.length > 0 ? buildElementChange('add', slot, change.added) : '');

    if (script !== '') {
      await write(script);
    }
  };

  const checkName = async (slot: number, name: string): Promise<QueryVerdict | null> => {
    const view = state.slots.get(slot);

    if (view === undefined) {
      return null;
    }

    const traits = EGRESS_MODE_TRAITS[view.entry.policy.mode];

    if (traits.isOpen) {
      return 'answer';
    }

    if (traits.isPublic) {
      return 'screen';
    }

    if (traits.hasAllowList && isAdmitted(slot, view.rules, name)) {
      return 'admit';
    }

    const granted = await deps.isGranted(view.entry.impId, name);

    return granted ? 'answer' : 'refuse';
  };

  const resolveExactNames = async (slot: number): Promise<void> => {
    const view = state.slots.get(slot);

    if (view === undefined || !hasAllowList(view)) {
      return;
    }

    for (const name of listExactNames(view.entry.policy.allow)) {
      try {
        const answers = await resolveExact(name);

        // The lookup took time, and the slot may have a new occupant by now, whose policy would
        // admit these answers.
        if (state.slots.get(slot)?.entry.impId !== view.entry.impId) {
          return;
        }

        await writeAnswers(slot, [name], answers);
      } catch (error) {
        getImpdLogger('egress')
          .with({ imp: view.entry.name })
          .warning('resolving {name}: {error}', { name, error: getErrorMessage(error) });
      }
    }
  };

  const runSweep = async (): Promise<void> => {
    const due = sets.sweep(now());

    const scripts = [...due].flatMap(([slot, addresses]) =>
      hasAllowList(state.slots.get(slot)) ? [buildElementChange('delete', slot, addresses)] : [],
    );

    if (scripts.length > 0) {
      await write(scripts.join(''));
    }
  };

  const runLoggedSweep = async (): Promise<void> => {
    try {
      await runSweep();
    } catch (error) {
      getImpdLogger('egress').warning('sweep: {error}', { error: getErrorMessage(error) });
    }
  };

  const requireFirewall = (policy: EgressPolicy): void => {
    if (EGRESS_MODE_TRAITS[policy.mode].needsRuleset && state.unenforced !== null) {
      throw new ImpdError('PRECONDITION_FAILED', {
        message: `impd cannot enforce a ${policy.mode} egress policy here: ${state.unenforced}`,
      });
    }
  };

  const requirePolicy = (policy: EgressPolicy): void => {
    requireFirewall(policy);

    if (EGRESS_MODE_TRAITS[policy.mode].isPublic && state.publicUnenforced !== null) {
      throw new ImpdError('PRECONDITION_FAILED', {
        message: `impd cannot read the routes a public egress policy needs: ${state.publicUnenforced}`,
      });
    }
  };

  const changeNetworks = makeChangeNetworks({
    mutex,
    applyTable,
    tryApplyTable,
    flushPair,
    readMembers: () => state.members,
  });

  const setPolicy = makeSetPolicy({
    db: deps.db,
    writeImpRights: deps.writeImpRights,
    now,
    mutex,
    sets,
    requireFirewall,
    requirePolicy,
    applyTable,
    closeTunnels: deps.closeTunnels,
    flushConnections,
    findGuestIp6,
    restrictAnswers: (slot, rules) => restrictPolicyAnswers(state.restrictions, slot, rules),
    resolveExactNames,
  });

  return {
    start: async () => {
      released = await readReleasedSlots(deps.db);

      try {
        await applyTable();
      } catch (error) {
        state.unenforced = formatNftError(error);

        await applyTable();

        const closed = [...state.slots.values()].filter(
          (view) => EGRESS_MODE_TRAITS[view.entry.policy.mode].needsRuleset,
        );

        getImpdLogger('egress').error(
          'NO FIREWALL: {unenforced}; imps with a public, box or none policy will not start ({length} now)',
          { unenforced: state.unenforced, length: String(closed.length) },
        );

        return;
      }

      const handle = createQueryHandler({
        attribution: deps.attribution,
        ipv6: ipv6 !== null,
        resolveLocal: (slot, query) =>
          resolveNetworkName(
            { names: state.networkNames, members: state.members },
            deps.config.subnet,
            { slot, ...query },
          ),
        checkName,
        writeAnswers,
        forward,
        isScreened: (address) => state.isScreened(address),
        maxTtlS: MIN_TTL_S,
        readRate: (slot) =>
          isForwardedFreely(state.slots.get(slot)?.entry.policy) ? OPEN_RATE : CLOSED_RATE,
        now,
      });

      state.handle = handle;

      state.server = await startResolverServer(
        deps.config.egressDnsPort,
        deps.attribution,
        handle,
        { now },
      );

      state.stopSweep = repeat(() => {
        ignoreRejection(runLoggedSweep(), 'runLoggedSweep logs the failure');
      }, SWEEP_MS);

      for (const slot of state.slots.keys()) {
        ignoreRejection(resolveExactNames(slot), 'resolveExactNames logs each failure');
      }
    },

    stop: () => {
      state.server?.stop();
      state.stopSweep?.();
    },

    requirePolicy,
    isEnforced: () => state.unenforced === null,

    prepareSlot: async (impId) => {
      const imp = await readEgressSlot(deps.db, impId);

      if (imp === undefined) {
        return;
      }

      if (EGRESS_MODE_TRAITS[imp.policy.mode].isPublic && state.publicUnenforced !== null) {
        await mutex.runExclusive('policy', tryApplyTable);
      }

      requirePolicy(imp.policy);

      const held = state.slots.get(imp.slot)?.entry;

      if (!released.has(imp.slot) && held?.impId === impId && held.guestIp === imp.guestIp) {
        return;
      }

      await mutex.runExclusive('policy', async () => {
        released.delete(imp.slot);
        sets.clear(imp.slot);

        await applyTable();

        ignoreRejection(resolveExactNames(imp.slot), 'resolveExactNames logs each failure');
      });
    },

    refreshTable: tryApplyTable,

    releaseSlot: (slot) =>
      mutex.runExclusive('policy', async () => {
        released.add(slot);
        sets.clear(slot);

        await applyTable();
      }),

    flushFlows: flushConnections,

    drainResolver: async (lease) => {
      await state.server?.drainSource(lease.outsideIp);

      // after the drain, so no query still in flight makes the bucket again
      state.handle?.forgetLease(lease.leaseId);
    },

    changeNetworks,

    readPolicy: async (name) => {
      const imp = await readImpByTarget(deps.db, name);

      const held = imp === undefined ? undefined : await readEgressSlot(deps.db, imp.id);

      if (held === undefined) {
        throw buildNotFoundError('imp', formatImpTarget(name));
      }

      return held.policy;
    },

    setPolicy,

    checkName,
    writeAnswers,
    runSweep,
    readAnswers: (slot) => sets.listAnswers(slot, now()),
  };
}

function hasAllowList(view: SlotView | undefined): boolean {
  return view !== undefined && EGRESS_MODE_TRAITS[view.entry.policy.mode].hasAllowList;
}
