import { readFileSync } from 'node:fs';
import { MAX_MOVED_CHECKPOINTS } from '@impz/api';
import { readOperation } from '@impz/durable';
import type { OperationRunner } from '@impz/durable';
import invariant from 'tiny-invariant';
import type { Config } from '../config';
import type { GuestNetwork } from '../host-net/leases/types';
import { deriveSlotAddress, formatSubnet } from '../host-net/net/derive-slot-address';
import type { Ipv6Plan } from '../host-net/net/ipv6-plan';
import { readGuestNetBytes } from '../host-net/net/read-guest-net-bytes';
import type { TailscaleStatus } from '../host-net/net/tailscale-status';
import { createTapDevices } from '../host-net/net/tap-devices';
import { createArtifactSets } from '../imp-ops/artifact-sets/create-artifact-sets';
import { createRegistryRepository } from '../imp-ops/artifact-sets/create-registry-repository';
import type { ArtifactSets } from '../imp-ops/artifact-sets/types';
import { buildDeferredAdmission } from '../imp-ops/governor/build-deferred-admission';
import { createRamGovernor } from '../imp-ops/governor/ram-governor';
import type { RamGovernor } from '../imp-ops/governor/ram-governor';
import { createSetMoveReceive } from '../imp-ops/moves/create-set-move-receive';
import type { SetMoveReceive } from '../imp-ops/moves/create-set-move-receive';
import { createSetMoveStart } from '../imp-ops/moves/create-set-move-start';
import type { SetMoveStart, SetMoveStartParts } from '../imp-ops/moves/create-set-move-start';
import type { SetMoveReceiveParts } from '../imp-ops/moves/types';
import { createImpWatchdog } from '../imp-ops/watchdog/create-imp-watchdog';
import { writeTarRootfs } from '../imps/images/rootfs/write-tar-rootfs';
import { findImpHandle } from '../imps/imps/find-imp-handle';
import { growFilesystem } from '../imps/imps/grow-disk-file';
import { createImpService } from '../imps/imps/imp-service';
import type { ImpServiceDeps, Imps } from '../imps/imps/imp-service';
import { HOST_TAINT_PATH, createKernelOopsWatch } from '../imps/imps/kernel-oops-watch';
import type { BrokerService } from '../network/broker/broker-service';
import type { EgressService } from '../network/egress/egress-service';
import { countImpsByState, listImps } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import { readSlotLease } from '../platform/db/read-slot-lease';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { runCommand } from '../platform/process/run-command';
import { startImpTelemetry } from '../platform/telemetry/start-imp-telemetry';
import { createFirecrackerBackend } from '../vm/backends/firecracker/create-firecracker-backend';
import { createGroupIndex } from '../vm/backends/firecracker/create-group-index';
import { createJails } from '../vm/backends/firecracker/create-jails';
import { probeTransparentHugePages } from '../vm/backends/firecracker/probe-transparent-huge-pages';
import { probeUffdDevice } from '../vm/backends/firecracker/probe-uffd-device';
import { createVmRunner } from '../vm/backends/firecracker/vm-runner';
import { createMemoryController } from '../vm/memory/memory-controller';
import type { MemoryController } from '../vm/memory/memory-controller';
import { NO_MEMORY_LIMIT } from '../vm/memory/memory-limit';
import { createPluggedSizes } from '../vm/memory/plugged-sizes';
import { createSwapActivity } from '../vm/memory/swap-activity';
import { createVmRuntime } from '../vm/runtime/create-vm-runtime';
import { readLegacyVmPids } from '../vm/runtime/read-legacy-vm-pids';
import type { WakeDependencies } from '../vm/runtime/types';
import type { MemoryHotplug, VmRuntime } from '../vm/runtime/vm-runtime';
import { readHostIdentity, readVmIdentity, writeVmIdentity } from '../vm/sleep/vm-identity';
import type { HostIdentity } from '../vm/sleep/vm-identity';
import { createArtifactOperation } from '../vm/storage/artifacts/create-artifact-operation';
import { createArtifactSealer } from '../vm/storage/artifacts/create-artifact-sealer';
import type { ArtifactSealer } from '../vm/storage/artifacts/create-artifact-sealer';
import { createArtifactService } from '../vm/storage/artifacts/create-artifact-service';
import { createJoinedArtifactStorage } from '../vm/storage/artifacts/create-joined-artifact-storage';
import { runPartHashes } from '../vm/storage/artifacts/run-part-hashes';
import type { ArtifactService } from '../vm/storage/artifacts/types';
import { buildImpPaths } from '../vm/storage/build-imp-paths';
import { writeDiskPart } from '../vm/storage/write-disk-part';
import type { ImpdHost } from './create-impd-host';
import type { ImpdStorage } from './create-impd-storage';
import { createPeerRepositoryLink } from './create-peer-repository-link';
import type { PeerRepositoryLink } from './create-peer-repository-link';
import type { ImpBoundaries, ImpdDeps } from './impd-deps';
import { createImpdOperations } from './register-reconcilers';

export interface GovernedParts {
  readonly storage: ImpdStorage;
  readonly host: ImpdHost;
  readonly broker: Pick<BrokerService, 'readExecEnv'>;
  readonly egress: EgressService;
  readonly ipv6: Ipv6Plan | null;
  readonly readServiceUrl: (
    imp: Readonly<Pick<ImpRecord, 'id' | 'project' | 'name'>>,
  ) => string | null;
  readonly readTailscale: () => Promise<TailscaleStatus>;

  // wakes the seal reconciler, which starts after the imps are built
  readonly triggerSeal: () => void;
}

const NO_HOTPLUG: MemoryHotplug = {
  readGuestMemory: () => Promise.reject(new Error('this VM runtime has no memory hotplug')),
  requestPluggedMib: () => Promise.reject(new Error('this VM runtime has no memory hotplug')),
};

export interface GovernedImps {
  readonly imps: Imps;

  // the VM runtime, for the composition root's tests: only impd's own layers call it
  readonly vms: VmRuntime;

  // the runner of the operations that the VM runtime defines
  readonly operations: OperationRunner<ImpTransaction>;
  readonly governor: RamGovernor;
  readonly artifacts: ArtifactService;
  readonly artifactSealer: ArtifactSealer;
  readonly artifactSets: ArtifactSets;
  readonly memory: MemoryController;
  readonly identity: HostIdentity;

  // the moves, which hold the signer that a read of a peer needs, attach to it once they are built
  readonly peerRepositories: PeerRepositoryLink;

  // the sender's start of a move over a set, which the moves attach their parts to once built
  readonly moveStart: SetMoveStart & { readonly attach: (parts: SetMoveStartParts) => void };

  // the receiver's side of that move, which the moves attach their parts to once built
  readonly moveReceive: SetMoveReceive & {
    readonly attach: (parts: SetMoveReceiveParts) => void;
  };
}

export function createImpdImps(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: Readonly<GovernedParts>,
): GovernedImps {
  const cgroups = parts.host.cgroups;
  const host = parts.host.host;

  if (host.cgroups?.isEnforced !== true) {
    const effect =
      config.jailerBin === null
        ? 'CPU limits are kept, not applied'
        : 'no jailed VM can start (IMP_JAILER=false runs them unjailed, with no limits)';

    getImpdLogger('cgroup').info('no cpu controller under /sys/fs/cgroup/imps; {effect}', {
      effect,
    });
  }

  // With namespaces on, a guest's own address is the fixed inside link, whatever the subnet.
  const identity = {
    ...(
      deps.readIdentity ??
      ((files, prefix) => readHostIdentity(config.firecrackerBin, files, prefix))
    )(deps.systemFiles, parts.ipv6?.prefix.text ?? null),
    subnet: config.guestNetns === null ? formatSubnet(config.subnet) : null,
  };

  const groups = createGroupIndex(config.dataDir);

  // a VM adopted from a start with the jailer on still needs its jail cleaned up
  const runner =
    deps.vms ??
    createVmRunner(
      createJails({
        jailerBin: config.jailerBin ?? 'jailer',
        firecrackerBin: Bun.which(config.firecrackerBin) ?? config.firecrackerBin,
        chrootBase: config.jailDir,
        run: deps.runCommand ?? runCommand,
        killCgroup: cgroups.kill,
      }),
      {
        mergeWrapper: config.ksm?.execBin ?? null,
        uffdHandlerBin: config.hugePages?.handlerBin ?? null,
        readFile: readFileSync,
        groups,
        clock: deps.clock,
      },
    );

  const slotPlan = {
    subnet: config.subnet,
    portBase: config.portBase,
    prefix6: parts.ipv6?.prefix ?? null,
  };

  const now = deps.clock.now;
  const operationsHolder: { runner: OperationRunner<ImpTransaction> | null } = { runner: null };
  const joinedStorage = createJoinedArtifactStorage(deps.storage, parts.storage.storageGate);

  const artifactCreate = createArtifactOperation({
    db: deps.db,
    storage: joinedStorage,
    writeTree: (tarPath, directory, ociConfig) =>
      writeTarRootfs(
        tarPath,
        directory,
        { maxBytes: config.build.imageMaxBytes, maxFiles: config.build.imageMaxFiles },
        ociConfig,
      ),
    writeFiles: writeDiskPart,
    now,
  });

  const artifactSealer = createArtifactSealer({ db: deps.db, storage: deps.storage, now });

  const artifacts = createArtifactService({
    db: deps.db,
    storage: joinedStorage,
    now,
    gate: parts.storage.storageGate,
    findRunner: () => {
      invariant(operationsHolder.runner, 'the VM runtime builds the operation runner');

      return operationsHolder.runner;
    },
    createOperation: artifactCreate.definition,
    markLive: artifactCreate.markLive,
    forgetLive: artifactCreate.forgetLive,
    takeRefusal: artifactCreate.takeRefusal,
    takeFailure: artifactCreate.takeFailure,
    sealer: artifactSealer,
    triggerSeal: parts.triggerSeal,
  });

  // Unset, impd builds no registry repository, so nothing can reach one.
  const registry =
    config.artifactRegistry === null
      ? undefined
      : createRegistryRepository({ repository: config.artifactRegistry });

  const peerRepositories = createPeerRepositoryLink();

  const artifactSets = createArtifactSets({
    db: deps.db,
    storage: joinedStorage,
    now,
    hashParts: runPartHashes,
    diskBudget: parts.storage.diskBudget,
    findRunner: () => {
      invariant(operationsHolder.runner, 'the VM runtime builds the operation runner');

      return operationsHolder.runner;
    },
    findArtifacts: () => artifacts,
    repositories: registry === undefined ? {} : { registry },
    connectPeer: peerRepositories.connect,
    readPeerCall: peerRepositories.readCall,
    ...(deps.moves?.maxBoundedManifests !== undefined && {
      maxBoundedManifests: deps.moves.maxBoundedManifests,
    }),
  });

  const moveStartHolder: { parts: SetMoveStartParts | null } = { parts: null };

  const moveStart = createSetMoveStart({
    db: deps.db,
    storage: deps.storage,
    artifacts,
    sets: artifactSets,
    diskBudget: parts.storage.diskBudget,
    maxCheckpoints: deps.moves?.maxCheckpoints ?? MAX_MOVED_CHECKPOINTS,
    readParts: () => {
      invariant(moveStartHolder.parts, 'a move started before the moves were built');

      return moveStartHolder.parts;
    },
    findRunner: () => {
      invariant(operationsHolder.runner, 'the VM runtime builds the operation runner');

      return operationsHolder.runner;
    },
  });

  const moveReceiveHolder: { parts: SetMoveReceiveParts | null } = { parts: null };

  const moveReceive = createSetMoveReceive({
    db: deps.db,
    artifacts,
    sets: artifactSets,
    readParts: () => {
      invariant(moveReceiveHolder.parts, 'a move was received before the moves were built');

      return moveReceiveHolder.parts;
    },
  });

  // the steps of a wake ask the imp service, which is built from the runtime
  const wakeHolder: { dependencies: WakeDependencies | null } = { dependencies: null };

  const requireWake = (): WakeDependencies => {
    invariant(wakeHolder.dependencies, 'a wake ran before the imp service was built');

    return wakeHolder.dependencies;
  };

  // a claim wake opens and closes its lease through the guest network, which the imp service builds
  const networkHolder: { network: Pick<GuestNetwork, 'openLease' | 'closeLease'> | null } = {
    network: null,
  };

  const requireNetwork = (): Pick<GuestNetwork, 'openLease' | 'closeLease'> => {
    invariant(networkHolder.network, 'a claim ran before the imp service was built');

    return networkHolder.network;
  };

  const vms = createVmRuntime({
    clock: deps.clock,
    openLease: (lease) => requireNetwork().openLease(lease),
    closeLease: (lease) => requireNetwork().closeLease(lease),
    wake: {
      admitImp: (impId, options) => requireWake().admitImp(impId, options),
      limitGuestMemory: (impId, pluggedMib) => requireWake().limitGuestMemory(impId, pluggedMib),
      probeRunningVm: (impId, vmId) => requireWake().probeRunningVm(impId, vmId),
      stopOomKilledImp: (impId, vmId) => requireWake().stopOomKilledImp(impId, vmId),
      readOomKills: (impId) => requireWake().readOomKills(impId),
      probeMemoryKept: (impId) => requireWake().probeMemoryKept(impId),
      releaseMemory: (impId) => requireWake().releaseMemory(impId),
    },
    operations: {
      now,
      createRunner: (definitions) => {
        const created = createImpdOperations({
          db: deps.db,
          now,
          storageGate: parts.storage.storageGate,
          definitions: [
            ...definitions,
            artifactCreate.definition,
            ...artifactSets.definitions,
            moveStart.definition,
            moveReceive.definition,
          ],
        });

        operationsHolder.runner = created;

        return created;
      },
      readOperation: (id) => readOperation(deps.db, id),
    },
    runner,
    backend: createFirecrackerBackend(identity),
    groups,
    cgroups,
    firecrackerBin: config.firecrackerBin,
    isJailed: config.jailerBin !== null,
    dataDir: config.dataDir,
    findPaths: (impId) => deps.storage.resolveImpPaths(impId),
    storage: deps.storage,
    artifacts,
    findAddress: (slot) => deriveSlotAddress(slot, slotPlan),
    readLease: (by) => readSlotLease(deps.db, by),
    readImpRows: async () => {
      const rows = await listImps(deps.db);

      return new Map(rows.map((imp) => [imp.id, { name: imp.name, jailUid: imp.jailUid }]));
    },
    readLegacyPids: () => readLegacyVmPids(deps.db),
    copyIdentity: (sourceId, forkId) => {
      const sourceIdentity = readVmIdentity(deps.storage.resolveImpPaths(sourceId));

      if (sourceIdentity !== null) {
        writeVmIdentity(deps.storage.resolveImpPaths(forkId), {
          ...sourceIdentity,
          bootReason: null,
          fallback: null,
        });
      }
    },

    // a fork resumes its source, so the guest must run in a jail and a namespace, where its
    // restore can keep the source's path to its drive and socket
    hasForks: config.memoryForks && config.guestNetns !== null && config.jailerBin !== null,
  });

  const boundaries = resolveImpBoundaries(deps.imps ?? {}, deps.clock.now);
  const deferred = buildDeferredAdmission();
  const pluggedSizes = createPluggedSizes();
  const swapActivity = createSwapActivity(config.memoryShrinkAfterMs);

  const serviceDeps: ImpServiceDeps = {
    config,
    db: deps.db,
    taps: deps.taps ?? createTapDevices(),
    ...(deps.netns !== undefined && { netns: deps.netns }),
    gatewayPorts: {
      broker: config.brokerPort,
      resolver: config.egressDnsPort,
      hostTcp: config.hostTcpPorts,
    },
    vms,
    storage: deps.storage,
    artifacts,
    identity,
    ipv6: parts.ipv6,
    cgroups,
    host,
    readExecEnv: parts.broker.readExecEnv,
    runCommand: deps.runCommand ?? runCommand,
    storageGate: parts.storage.storageGate,
    diskBudget: parts.storage.diskBudget,
    readDiskUsage: parts.storage.diskUsage.read,
    egress: parts.egress,
    readServiceUrl: parts.readServiceUrl,
    readTailnetHostname: async () => {
      const status = await parts.readTailscale();

      return status.hostname;
    },
    now: deps.clock.now,
    ...boundaries,
    admission: deferred.admission,
    pluggedSizes,
    swapActivity,
  };

  const imps = createImpService(serviceDeps, createImpWatchdog);

  wakeHolder.dependencies = imps.wakeDependencies;
  networkHolder.network = imps.guestNetwork;

  const isBusy = (id: string) => imps.isImpBusy(id) || imps.tracker.count(id) > 0;

  const memory = createMemoryController({
    listElastic: async () => {
      const listed = await listImps(deps.db);

      return listed.flatMap((imp) => {
        const handle = findImpHandle(imp);

        if (
          vms.hotplug === null ||
          imp.state !== 'running' ||
          handle === null ||
          imp.maxMemoryMib <= imp.memoryMib
        ) {
          return [];
        }

        const paths = buildImpPaths(config.dataDir, imp.id);

        return [
          {
            id: imp.id,
            name: imp.name,
            handle,
            memoryMib: imp.memoryMib,
            maxMemoryMib: imp.maxMemoryMib,
            agentVersion: readVmIdentity(paths)?.agentVersion,
          },
        ];
      });
    },
    hotplug: vms.hotplug ?? NO_HOTPLUG,
    isLocked: (id) => imps.isImpBusy(id),
    isBusy,
    tryWhileRunning: imps.tryWhileRunning,
    admitGrow: deferred.admitGrow,
    releaseGrow: deferred.releaseGrow,
    limit: host.memoryLimit ?? NO_MEMORY_LIMIT,
    readRamMib: async (imp) => {
      const ram = await host.readVmRam(imp.handle);

      return ram?.ramMib ?? null;
    },
    setPluggedMib: pluggedSizes.write,
    shrinkAfterMs: config.memoryShrinkAfterMs,
    swapInMibPerS: config.memorySwapInMibPerS,
    swapActivity,
    now: deps.clock.now,
  });

  const governor = createRamGovernor({
    budgetMib: config.ramBudgetMib,
    priority: config.priorityRam,
    listAwake: async () => {
      const listed = await listImps(deps.db);

      return listed.flatMap((imp) => {
        const handle = findImpHandle(imp);

        if (imp.state !== 'running' || handle === null) {
          return [];
        }

        const paths = buildImpPaths(config.dataDir, imp.id);
        const isOnHugePages = readVmIdentity(paths)?.hugePages === '2M';

        return [
          {
            id: imp.id,
            name: imp.name,
            attributes: toImpAttributes(imp),
            handle,
            lastActiveAt: imp.lastActiveAt.getTime(),
            holdUntil: imp.holdUntil?.getTime() ?? null,
            hugePagesMib: isOnHugePages ? imp.memoryMib : 0,
          },
        ];
      });
    },
    host,
    readLockedMib: () => imps.bootTemplates?.readLockedMib() ?? 0,
    isBusy,
    trySleepImp: imps.trySleepImp,
    readDiskFullError: imps.readDiskFullError,
    reclaim: memory.reclaimIdle,
    events: imps.events,
    now: deps.clock.now,
  });

  deferred.attach(governor);

  startImpTelemetry({
    events: imps.events,
    subscribeResources: imps.subscribeResources,
    readDiskUsedBytes: parts.storage.diskUsage.readExclusiveTotal,
    readStateCounts: () => countImpsByState(deps.db),
    readRebootReason: imps.readRebootReason,
    readRam: async () => {
      const usage = await governor.readUsage();

      return { usedMib: usage.usedMib, budgetMib: config.ramBudgetMib };
    },
  });

  const operations = operationsHolder.runner;

  invariant(operations !== null, 'the VM runtime builds the operation runner');

  return {
    imps,
    vms,
    operations,
    governor,
    artifacts,
    artifactSealer,
    artifactSets,
    memory,
    identity,
    peerRepositories,
    moveStart: {
      ...moveStart,
      attach: (attached) => {
        moveStartHolder.parts = attached;
      },
    },
    moveReceive: {
      ...moveReceive,
      attach: (attached) => {
        moveReceiveHolder.parts = attached;
      },
    },
  };
}

function resolveImpBoundaries(boundaries: Readonly<ImpBoundaries>, now: () => number) {
  return {
    probeUffdDevice: boundaries.probeUffdDevice ?? (() => probeUffdDevice()),
    probeTransparentHugePages:
      boundaries.probeTransparentHugePages ?? (() => probeTransparentHugePages()),
    growFilesystem: boundaries.growFilesystem ?? growFilesystem,
    sleep: boundaries.sleep ?? Bun.sleep,
    sleepTiming: boundaries.sleepTiming ?? { now: () => performance.now(), sleep: Bun.sleep },
    kernelOops: boundaries.kernelOops ?? createKernelOopsWatch(HOST_TAINT_PATH, now),
    readNetBytes: boundaries.readNetBytes ?? ((tap: string) => readGuestNetBytes(tap)),
    ...(boundaries.openTap !== undefined && { openTap: boundaries.openTap }),
    ...(boundaries.now !== undefined && { now: boundaries.now }),
    ...(boundaries.execStartTimer !== undefined && {
      execStartTimer: boundaries.execStartTimer,
    }),
  };
}
