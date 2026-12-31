import { readFileSync } from 'node:fs';
import { MAX_MOVED_CHECKPOINTS } from '@impz/api';
import { readOperation } from '@impz/durable';
import type { OperationRunner } from '@impz/durable';
import invariant from 'tiny-invariant';
import type { Config } from '../config';
import { buildDeferredAdmission } from '../core/host-memory/build-deferred-admission';
import { createMemorySleep } from '../core/host-memory/create-memory-sleep';
import { createRamGovernor } from '../core/host-memory/ram-governor';
import type { Boots } from '../core/life/start/create-boots';
import { getPoolChargeMib } from '../core/life/start/get-pool-charge-mib';
import { createVmDriver } from '../drivers/vm/create-vm-driver';
import { createArtifactSets } from '../features/moves/sets/create-artifact-sets';
import { createRegistryRepository } from '../features/moves/sets/create-registry-repository';
import type { ArtifactSets } from '../features/moves/sets/types';
import { formatSubnet } from '../host-net/net/derive-slot-address';
import type { Ipv6Plan } from '../host-net/net/ipv6-plan';
import { createSetMoveReceive } from '../imp-ops/moves/create-set-move-receive';
import type { SetMoveReceive } from '../imp-ops/moves/create-set-move-receive';
import { createSetMoveStart } from '../imp-ops/moves/create-set-move-start';
import type { SetMoveStart, SetMoveStartParts } from '../imp-ops/moves/create-set-move-start';
import type { SetMoveReceiveParts } from '../imp-ops/moves/types';
import type { ImpCreates } from '../imps/imps/create-imp-creates';
import { findImpHandle } from '../imps/imps/find-imp-handle';
import { createImpService } from '../imps/imps/imp-service';
import type { ImpServiceDeps, Imps } from '../imps/imps/imp-service';
import type { EgressService } from '../network/egress/egress-service';
import { countImpsByState, listImps } from '../platform/db/list-imps';
import { readSlotLease } from '../platform/db/read-slot-lease';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { writeTarRootfs } from '../services/images/rootfs/write-tar-rootfs';
import { createFirecrackerBackend } from '../vm/backends/firecracker/create-firecracker-backend';
import { createJails } from '../vm/backends/firecracker/create-jails';
import { createVmRunner } from '../vm/backends/firecracker/vm-runner';
import { createMemoryController } from '../vm/memory/memory-controller';
import type { MemoryController } from '../vm/memory/memory-controller';
import { NO_MEMORY_LIMIT } from '../vm/memory/memory-limit';
import { createPluggedSizes } from '../vm/memory/plugged-sizes';
import { createSwapActivity } from '../vm/memory/swap-activity';
import { createVmRuntime } from '../vm/runtime/create-vm-runtime';
import { readLegacyVmPids } from '../vm/runtime/read-legacy-vm-pids';
import type { WakeDependencies } from '../vm/runtime/types';
import type { VmRuntime } from '../vm/runtime/vm-runtime';
import { readHostIdentity, readVmIdentity } from '../vm/sleep/vm-identity';
import type { HostIdentity } from '../vm/sleep/vm-identity';
import { createArtifactOperation } from '../vm/storage/artifacts/create-artifact-operation';
import { createArtifactSealer } from '../vm/storage/artifacts/create-artifact-sealer';
import type { ArtifactSealer } from '../vm/storage/artifacts/create-artifact-sealer';
import { createArtifactService } from '../vm/storage/artifacts/create-artifact-service';
import { runPartHashes } from '../vm/storage/artifacts/run-part-hashes';
import type { ArtifactService } from '../vm/storage/artifacts/types';
import { buildImpPaths } from '../vm/storage/build-imp-paths';
import { writeDiskPart } from '../vm/storage/write-disk-part';
import { createCreatesLink } from './create-creates-link';
import { createImpdBoots } from './create-impd-boots';
import type { ImpdHost } from './create-impd-host';
import { createImpdNetwork } from './create-impd-network';
import type { ImpdStorage } from './create-impd-storage';
import { createLateParts } from './create-late-parts';
import { createMemoryReadings } from './create-memory-readings';
import type { createMoveClaims } from './create-move-claims';
import type { createMoveFileHolds } from './create-move-file-holds';
import { createTemplateOperation } from './create-parts';
import type { createParts } from './create-parts';
import { createPeerRepositoryLink } from './create-peer-repository-link';
import type { PeerRepositoryLink } from './create-peer-repository-link';
import type { ImpdDeps } from './impd-deps';
import { NO_HOTPLUG } from './no-hotplug';
import { createImpdOperations } from './register-reconcilers';
import { resolveImpBoundaries } from './resolve-imp-boundaries';

export interface GovernedParts extends Required<
  Pick<ImpServiceDeps, 'impParts' | 'inners' | 'readServiceUrl' | 'formatHttpsUrl'>
> {
  readonly checks: Pick<ImpServiceDeps, 'requireCheck' | 'requireLiveCredential'>;
  readonly sessions: Pick<ImpServiceDeps, 'countSessions' | 'readLegacySessions'>;
  readonly encodeClaim: ImpServiceDeps['encodeClaim'];
  readonly readClaimToken: ImpServiceDeps['readClaimToken'];
  readonly moveClaims: ReturnType<typeof createMoveClaims>;
  readonly moveFileHolds: ReturnType<typeof createMoveFileHolds>;
  readonly startTelemetry: ReturnType<typeof createParts>['telemetry']['start'];
  readonly storage: ImpdStorage;
  readonly host: ImpdHost;
  readonly programs: Pick<ImpServiceDeps, 'createPrograms' | 'readExecEnv'>;
  readonly egress: EgressService;
  readonly ipv6: Ipv6Plan | null;
  readonly readTailnetHostname: NonNullable<ImpServiceDeps['readTailnetHostname']>;

  // wakes the seal reconciler, which starts after the imps are built
  readonly triggerSeal: () => void;
}

export interface GovernedImps {
  // the two sides of a move over a set, which the moves attach their parts to once built
  readonly moveStart: SetMoveStart & { readonly attach: (parts: SetMoveStartParts) => void };
  readonly moveReceive: SetMoveReceive & { readonly attach: (parts: SetMoveReceiveParts) => void };
  readonly stopMetrics: () => void;
  readonly imps: Imps;
  readonly creates: ImpCreates;

  // the boots and the VM runtime, for the composition root's tests: only impd's own layers call them
  readonly boots: Boots;
  readonly vms: VmRuntime;

  // the runner of every operation, which the VM runtime builds
  readonly operations: OperationRunner<ImpTransaction>;
  readonly capture: ReturnType<ImpdStorage['createCapture']>;
  readonly templateOperation: ReturnType<typeof createTemplateOperation>;
  readonly governor: ReturnType<typeof createRamGovernor>;
  readonly readVmInventory: ReturnType<typeof createMemoryReadings>['readInventory'];
  readonly artifacts: ArtifactService;
  readonly writeImageTree: Parameters<typeof createArtifactOperation>[0]['writeTree'];
  readonly artifactSealer: ArtifactSealer;
  readonly artifactSets: ArtifactSets;
  readonly memory: MemoryController;
  readonly identity: HostIdentity;

  // the moves, which hold the signer that a read of a peer needs, attach to it once they are built
  readonly peerRepositories: PeerRepositoryLink;
}

export function createImpdImps(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: Readonly<GovernedParts>,
): GovernedImps {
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
      ((files, prefix) => readHostIdentity(deps.spawnSync, config.firecrackerBin, files, prefix))
    )(deps.systemFiles, parts.ipv6?.prefix.text ?? null),
    subnet: config.guestNetns === null ? formatSubnet(config.subnet) : null,
  };

  const groups = parts.host.groups;

  // a VM adopted from a start with the jailer on still needs its jail cleaned up
  const runner =
    deps.vms ??
    createVmRunner(
      createJails({
        jailerBin: config.jailerBin ?? 'jailer',
        firecrackerBin: Bun.which(config.firecrackerBin) ?? config.firecrackerBin,
        chrootBase: config.jailDir,
        run: deps.runCommand,
        killCgroup: parts.host.cgroups.kill,
      }),
      {
        mergeWrapper: config.ksm?.execBin ?? null,
        firecrackerBin: Bun.which(config.firecrackerBin) ?? config.firecrackerBin,
        uffdHandlerBin: config.hugePages?.handlerBin ?? null,
        readFile: readFileSync,
        groups,
        clock: deps.clock,
        fetch: deps.fetch,
        run: deps.runCommand,
        spawn: deps.spawn,
      },
    );

  const prefix6 = parts.ipv6?.prefix ?? null;
  const slotPlan = { subnet: config.subnet, portBase: config.portBase, prefix6 };
  const now = deps.clock.now;
  const operationsHolder: { runner: OperationRunner<ImpTransaction> | null } = { runner: null };

  const findRunner = () => {
    invariant(operationsHolder.runner, 'the VM runtime builds the operation runner');

    return operationsHolder.runner;
  };

  const writeImageTree: GovernedImps['writeImageTree'] = (tarPath, directory, ociConfig) =>
    writeTarRootfs(
      tarPath,
      directory,
      { maxBytes: config.build.imageMaxBytes, maxFiles: config.build.imageMaxFiles },
      { run: deps.runCommand, spawn: deps.spawn, config: ociConfig },
    );

  const artifactCreate = createArtifactOperation({
    db: deps.db,
    storage: deps.storage,
    writeTree: writeImageTree,
    writeFiles: writeDiskPart,
    now,
  });

  // the steps of a boot and a capture ask the VM runtime, which builds the runner of both
  const runtimeHolder: { vms?: VmRuntime } = {};

  const findRuntime = () => {
    invariant(runtimeHolder.vms, 'a VM operation ran before the VM runtime was built');

    return runtimeHolder.vms;
  };

  const capture = parts.storage.createCapture(
    artifactCreate.definition,
    findRunner,
    () => findRuntime().memoryCapture,
  );

  const createsLink = createCreatesLink(deps, findRunner, parts, capture);

  const templateOperation = createTemplateOperation({
    findRunner,
    newID: () => Bun.randomUUIDv7(),
  });

  const artifactSealer = createArtifactSealer({
    db: deps.db,
    storage: deps.storage,
    now,
    run: deps.runCommand,
  });

  const artifacts = createArtifactService({
    db: deps.db,
    storage: deps.storage,
    now,
    publishingKeys: parts.storage.publishingKeys,
    findRunner,
    createOperation: capture.legacy,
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
      : createRegistryRepository({ spawn: deps.spawn, repository: config.artifactRegistry });

  const peerRepositories = createPeerRepositoryLink();

  const artifactSets = createArtifactSets({
    db: deps.db,
    storage: deps.storage,
    now,
    hashParts: (paths, signal) => runPartHashes(paths, signal, deps.runCommand),
    diskBudget: parts.storage.diskBudget,
    findRunner,
    findArtifacts: () => artifacts,
    repositories: registry === undefined ? {} : { registry },
    connectPeer: peerRepositories.connect,
    readPeerCall: peerRepositories.readCall,
    ...(deps.moves?.maxBoundedManifests !== undefined && {
      maxBoundedManifests: deps.moves.maxBoundedManifests,
    }),
  });

  const moveStores = {
    db: deps.db,
    artifacts,
    sets: artifactSets,
    claims: parts.moveClaims,
    fileHolds: parts.moveFileHolds,
    findRunner,
  };

  const startParts = createLateParts<SetMoveStartParts>(
    'a move started before the moves were built',
  );

  const moveStart = createSetMoveStart({
    ...moveStores,
    storage: deps.storage,
    diskBudget: parts.storage.diskBudget,
    maxCheckpoints: deps.moves?.maxCheckpoints ?? MAX_MOVED_CHECKPOINTS,
    readParts: startParts.read,
  });

  const receiveParts = createLateParts<SetMoveReceiveParts>(
    'a move was received before the moves were built',
  );

  const moveReceive = createSetMoveReceive({ ...moveStores, readParts: receiveParts.read });

  // the steps of a wake ask the imp service, which is built from the runtime
  const holder: { service?: ReturnType<typeof createImpService> } = {};

  const requireService = (): ReturnType<typeof createImpService> => {
    invariant(holder.service, 'a VM operation ran before the imp service was built');

    return holder.service;
  };

  const requireWake = (): WakeDependencies => requireService().wakeDependencies;
  const deferred = buildDeferredAdmission();
  const boundaries = resolveImpBoundaries(deps.imps ?? {}, deps.clock.now, deps.runCommand);
  const admission = deferred.admission;
  const bootParts = { findRunner, findRuntime, admission, boundaries };
  const boots = createImpdBoots(config, deps, slotPlan, bootParts);

  const vms = createVmRuntime({
    prepareSleepRows: createsLink.stops.prepareSleepRows,
    createDriver: createVmDriver,
    clock: deps.clock,
    openLease: (lease) => requireService().guestNetwork.openLease(lease),
    closeLease: (lease) => requireService().guestNetwork.closeLease(lease),
    wake: {
      hasGrant: (vmID) => requireWake().hasGrant(vmID),
      releaseGrant: (impID, vmID) => requireWake().releaseGrant(impID, vmID),
      admitImp: (impId, options) => requireWake().admitImp(impId, options),
      readHugePages: (impId) => requireWake().readHugePages(impId),
      commitSnapshotPool: (impId, vmID) => requireWake().commitSnapshotPool(impId, vmID),
      limitGuestMemory: (...args) => requireWake().limitGuestMemory(...args),
      probeRunningVm: (impId, vmId) => requireWake().probeRunningVm(impId, vmId),
      probeBootTemplate: (id, vmID) => requireWake().probeBootTemplate(id, vmID),
      probeVmHeld: (id) => requireWake().probeVmHeld(id),
      recordVmLaunch: (impID, vmID) => {
        requireWake().recordVmLaunch(impID, vmID);
      },
      writeVmEnd: (end) => requireWake().writeVmEnd(end),
      sampleKernelFault: () => {
        requireWake().sampleKernelFault();
      },
      readKernelFault: (recovered) => requireWake().readKernelFault(recovered),
      stopOomKilledImp: (impId, vmId) => requireWake().stopOomKilledImp(impId, vmId),
      readOomKills: (impId) => requireWake().readOomKills(impId),
      probeMemoryKept: (impId) => requireWake().probeMemoryKept(impId),
      releaseMemory: (impId) => requireWake().releaseMemory(impId),
      spendMemory: (impId, artifactId) => requireWake().spendMemory(impId, artifactId),
      writeMemoryUsed: (memFile, artifactId) => requireWake().writeMemoryUsed(memFile, artifactId),
      restoreMemory: (impId, artifactId) => requireWake().restoreMemory(impId, artifactId),
    },
    operations: {
      now,
      createRunner: (definitions) => {
        const created = createImpdOperations({
          db: deps.db,
          now,
          pause: deps.clock.sleep,
          ids: deps.operationIds,
          definitions: [
            ...definitions,
            ...boots.definitions,
            ...capture.definitions,
            ...artifactSets.definitions,
            moveStart.definition,
            moveReceive.definition,
            ...createsLink.definitions,
            templateOperation.definition,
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
    cgroups: parts.host.cgroups,
    firecrackerBin: config.firecrackerBin,
    isJailed: config.jailerBin !== null,
    dataDir: config.dataDir,
    findPaths: (impId) => deps.storage.resolveImpPaths(impId),
    storage: deps.storage,
    artifacts,
    readLease: (by) => readSlotLease(deps.db, by),
    readImpRows: async () => {
      const rows = await listImps(deps.db);

      return new Map(rows.map((imp) => [imp.id, { name: imp.name, jailUid: imp.jailUid }]));
    },
    readLegacyPids: () => readLegacyVmPids(deps.db),

    // Another imp needs a jail and a namespace to reuse the drive and socket paths in the memory.
    hasMemoryCapture: config.memoryForks && config.guestNetns !== null && config.jailerBin !== null,
  });

  runtimeHolder.vms = vms;

  const pluggedSizes = createPluggedSizes();
  const swapActivity = createSwapActivity(config.memoryShrinkAfterMs);

  const serviceDeps: ImpServiceDeps = {
    disk: deps.disk,
    storedStops: createsLink.stops,
    encodeClaim: parts.encodeClaim,
    readClaimToken: parts.readClaimToken,
    impParts: parts.impParts,
    inners: parts.inners,
    ...parts.checks,
    ...parts.sessions,
    readVMStart: (impID, vmID) => {
      const record = groups.read(vmID);

      return record?.impId === impID ? record.launchedAtMs : undefined;
    },
    operations: findRunner(),
    featureKinds: [moveStart.definition.kind, capture.legacy.kind],
    config,
    db: deps.db,
    ...createImpdNetwork(config, deps, slotPlan),
    boots,
    vms,
    storage: deps.storage,
    artifacts,
    identity,
    ipv6: parts.ipv6,
    cgroups: parts.host.cgroups,
    host,
    ...parts.programs,
    runCommand: deps.runCommand,
    diskBudget: parts.storage.diskBudget,
    readDiskUsage: parts.storage.diskUsage.read,
    egress: parts.egress,
    readServiceUrl: parts.readServiceUrl,
    formatHttpsUrl: parts.formatHttpsUrl,
    readTailnetHostname: parts.readTailnetHostname,
    clock: deps.clock,
    ...boundaries,
    admission,
    pluggedSizes,
    swapActivity,
  };

  const imps = createImpService(serviceDeps, createsLink.removals.connect);

  holder.service = imps;

  const isBusy = (id: string) => imps.isImpBusy(id) || imps.tracker.count(id) > 0;

  const readings = createMemoryReadings({
    db: deps.db,
    dataDir: config.dataDir,
    host,
    vms,
    groups,
    readVmStartTicks: (pid) => runner.readVmStartTicks(pid, true),
    listParked: () => findRunner().listParked(),
    findImpHandle,
    getPoolChargeMib,
  });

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

        const booted = readVmIdentity(buildImpPaths(config.dataDir, imp.id));

        return [
          {
            id: imp.id,
            name: imp.name,
            handle,
            memoryMib: imp.memoryMib,
            maxMemoryMib: imp.maxMemoryMib,
            agentVersion: booted?.agentVersion,
            isOnPool: booted?.hugePages === '2M',
          },
        ];
      });
    },
    hotplug: vms.hotplug ?? NO_HOTPLUG,
    isLocked: (id) => imps.isImpBusy(id),
    isBusy,
    tryWhileRunning: imps.tryWhileRunning,
    admitGrow: deferred.admitGrow,
    raiseGrow: deferred.raiseGrow,
    releaseGrow: deferred.releaseGrow,
    keepGrow: deferred.keepGrow,
    pool: { isStale: deferred.isPoolStale, beginReading: deferred.beginPoolReading },
    limit: host.memoryLimit ?? NO_MEMORY_LIMIT,
    readRamMib: readings.readRamMib,
    setPluggedMib: pluggedSizes.write,
    shrinkAfterMs: config.memoryShrinkAfterMs,
    swapInMibPerS: config.memorySwapInMibPerS,
    swapActivity,
    now: deps.clock.now,
  });

  const governor = createRamGovernor({
    budgetMib: config.ramBudgetMib,
    background: deps.background,
    priority: config.priorityRam,
    ...readings,
    host,
    readLockedMib: () => imps.bootTemplates?.readLockedMib() ?? 0,
    isBusy,
    trySleep: createMemorySleep(imps.trySleepImp),
    readDiskFullError: imps.readDiskFullError,
    tryUnplug: memory.tryUnplug,
    reclaimPool: memory.reclaimIdlePool,
    events: imps.events,
    now: deps.clock.now,
    monotonicNow: boundaries.sleepTiming.now,
    wait: deps.clock.sleep,
  });

  deferred.attach(governor);

  if (config.isElasticPoolPages && host.poolCap === null) {
    getImpdLogger('governor').warning(
      'no hugetlb cgroup controller to cap a VM with, so each elastic imp on the huge page pool counts its maximum',
    );
  }

  return {
    stopMetrics: parts.startTelemetry({
      events: imps.events,
      subscribeResources: imps.subscribeResources,
      readDiskUsedBytes: parts.storage.diskUsage.readExclusiveTotal,
      readStateCounts: () => countImpsByState(deps.db),
      readRebootReason: imps.readRebootReason,
      readRam: async () => {
        const usage = await governor.readUsage();

        return { usedMib: usage.usedMib, budgetMib: config.ramBudgetMib };
      },
    }),
    imps,
    creates: createsLink.connect(imps),
    boots,
    vms,
    operations: findRunner(),
    capture,
    templateOperation,
    governor,
    readVmInventory: readings.readInventory,
    artifacts,
    artifactSealer,
    writeImageTree,
    artifactSets,
    memory,
    identity,
    peerRepositories,
    moveStart: { ...moveStart, attach: startParts.attach },
    moveReceive: { ...moveReceive, attach: receiveParts.attach },
  };
}
