import { formatSubnet } from '@impz/shared/addresses/parse-ipv4';
import type { Config } from '../config';
import { createCore } from '../core/create-core';
import type { Core, CoreDrivers } from '../core/create-core';
import type { Ipv6Plan } from '../core/drivers/network/types';
import { findImpHandle } from '../core/drivers/vm/find-imp-handle';
import type { LifeDeps } from '../core/life/create-life';
import type { LifeContextDeps } from '../core/life/create-life-context';
import type { StartHookCalls } from '../core/life/hooks/types';
import { getPoolChargeMib } from '../core/life/start/get-pool-charge-mib';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { startRealTimer } from '../platform/process/start-real-timer';
import { writeTarRootfs } from '../services/images/rootfs/write-tar-rootfs';
import { readImageArtifact } from '../services/images/storage/create-image';
import { createFirecrackerBackend } from '../vm/backends/firecracker/create-firecracker-backend';
import { createUsageStarts } from '../vm/host/create-usage-starts';
import { createVmRuntime } from '../vm/runtime/create-vm-runtime';
import { readHostIdentity } from '../vm/sleep/vm-identity';
import { writeDiskPart } from '../vm/storage/write-disk-part';
import type { ImpdHost } from './create-impd-host';
import { createImpdNetwork } from './create-impd-network';
import type { ImpdStorage } from './create-impd-storage';
import { createImpdVmRunner } from './create-impd-vm-runner';
import { createMemoryReadings } from './create-memory-readings';
import {
  createBackupOperations,
  createCleanUpOperation,
  createTemplateOperation,
} from './create-parts';
import type { ImpdDeps } from './impd-deps';
import { makeImageCall } from './make-image-call';
import { readImpdErrorCode } from './read-impd-error-code';
import { resolveImpBoundaries } from './resolve-imp-boundaries';
import { wireBootTemplates } from './wire-boot-templates';
import { wireVmDriver } from './wire-vm-driver';

interface CoreWiring extends Pick<LifeContextDeps, 'egress' | 'inners'> {
  readonly impParts: { readonly stop: LifeDeps['stopParts'] };
  readonly checks: Pick<LifeContextDeps, 'requireCheck'>;
  readonly sessions: Pick<LifeDeps, 'countSessions'> & {
    readonly readLegacySessions: LifeDeps['readLegacySessions'] | undefined;
  };
  readonly encodeClaim: LifeDeps['encodeClaim'];
  readonly readClaimToken: LifeDeps['readClaimToken'];
  readonly writeImageUse: LifeDeps['writeImageUse'];
  readonly startHooks: StartHookCalls;
  readonly storage: ImpdStorage;
  readonly host: ImpdHost;
  readonly ipv6: Ipv6Plan | null;

  // wakes the seal reconciler, which starts after the core
  readonly triggerSeal: () => void;
  readonly stopping: AbortSignal;
}

// Gives the core this host's drivers, and what the parts of impd bring to an imp's life
export function wireCore(config: Config, deps: Readonly<ImpdDeps>, parts: Readonly<CoreWiring>) {
  const host = parts.host.host;
  const groups = parts.host.groups;
  const cgroups = parts.host.cgroups;
  const storage = deps.storage;

  warnMissingControllers(config, host);

  // With namespaces on, a guest's own address is the fixed inside link, whatever the subnet.
  const identity = {
    ...(
      deps.readIdentity ??
      ((files, prefix) => readHostIdentity(deps.spawnSync, config.firecrackerBin, files, prefix))
    )(deps.systemFiles, parts.ipv6?.prefix.text ?? null),
    subnet: config.guestNetns === null ? formatSubnet(config.subnet) : null,
  };

  const runner = deps.vms ?? createImpdVmRunner(config, deps, parts.host);
  const boundaries = resolveImpBoundaries(deps.imps ?? {}, deps.clock.now, deps.runCommand);

  const slotPlan = {
    subnet: config.subnet,
    portBase: config.portBase,
    prefix6: parts.ipv6?.prefix ?? null,
  };

  const network = createImpdNetwork(config, deps, slotPlan, parts.startHooks);

  const vms = createVmRuntime({
    createDriver: wireVmDriver(config, {
      network,
      identity,
      cgroups,
      createTemplateVm: runner.createTemplateVm,
      run: deps.runCommand,
    }),
    clock: deps.clock,
    runner,
    backend: createFirecrackerBackend(identity),
    groups,
    cgroups,
    firecrackerBin: config.firecrackerBin,
    isJailed: config.jailerBin !== null,
    dataDir: config.dataDir,
    findPaths: (impId) => storage.resolveImpPaths(impId),

    // Another imp needs a jail and a namespace to reuse the drive and socket paths in the memory.
    hasMemoryCapture: config.memoryForks && config.guestNetns !== null && config.jailerBin !== null,
  });

  // The features' operations and the host's readings ask the core when they run, never before
  const capture = parts.storage.createCapture(
    () => core.operations,
    () => core.memoryCapture,
  );

  const templateOperation = createTemplateOperation({
    findRunner: () => core.operations,
    newID: () => Bun.randomUUIDv7(),
    noteStored: (id) => {
      core.beginner.noteStored(id);
    },
  });

  const cleanUpOperation = createCleanUpOperation();

  const backupOperations = createBackupOperations({
    newID: () => Bun.randomUUIDv7(),
    readErrorCode: readImpdErrorCode,
  });

  const { readInventory, ...readings } = createMemoryReadings({
    db: deps.db,
    dataDir: config.dataDir,
    host,
    vms,
    groups,
    readVmStartTicks: (pid) => runner.readVmStartTicks(pid, true),
    listParked: () => core.operations.listParked(),
    findImpHandle,
    getPoolChargeMib,
  });

  const writeImageTree: CoreDrivers['writeImageTree'] = makeImageCall(
    (tarPath, directory, ociConfig) =>
      writeTarRootfs(
        tarPath,
        directory,
        { maxBytes: config.build.imageMaxBytes, maxFiles: config.build.imageMaxFiles },
        {
          run: deps.runCommand,
          spawn: deps.spawn,
          startTimer: startRealTimer,
          config: ociConfig,
        },
      ),
  );

  const core: Core = createCore({
    db: deps.db,
    clock: deps.clock,
    sleep: boundaries.sleep,
    sleepTiming: boundaries.sleepTiming,
    operationIds: deps.operationIds,
    background: deps.background,
    stopping: parts.stopping,
    settings: config,
    slotPlan,
    publishingKeys: parts.storage.publishingKeys,
    triggerSeal: parts.triggerSeal,
    drivers: {
      vms,
      disk: deps.disk,
      storage,
      guestNetwork: network.guestNetwork,
      host,
      cgroups,
      identity,
      readings,
      writeImageTree,
      writeDiskFiles: writeDiskPart,
      createTemplates: (shared) =>
        wireBootTemplates(config, deps, {
          ...shared,
          identity,
          cgroups,
          diskBudget: parts.storage.diskBudget,
          vms,
        }),
      usageStarts: createUsageStarts({
        groups,
        findPaths: (impID) => storage.resolveImpPaths(impID),
      }),
      readVMStart: (impID, vmID) => {
        const record = groups.read(vmID);

        return record?.impId === impID ? record.launchedAtMs : undefined;
      },
      kernelOops: boundaries.kernelOops,
      readNetBytes: boundaries.readNetBytes,
      probeUffdDevice: boundaries.probeUffdDevice,
      probeTransparentHugePages: boundaries.probeTransparentHugePages,
      growFilesystem: boundaries.growFilesystem,
      runCommand: deps.runCommand,
    },
    parts: {
      stopParts: parts.impParts.stop,
      requireCheck: parts.checks.requireCheck,
      inners: parts.inners,
      countSessions: parts.sessions.countSessions,
      readLegacySessions: parts.sessions.readLegacySessions ?? (() => []),
      encodeClaim: parts.encodeClaim,
      readClaimToken: parts.readClaimToken,
      writeImageUse: parts.writeImageUse,
      readImage: (filesID) => readImageArtifact(deps.db, filesID),
      startHooks: parts.startHooks,
      egress: parts.egress,
      diskBudget: parts.storage.diskBudget,
      capture,
      definitions: [
        templateOperation.definition,
        cleanUpOperation.definition,
        ...Object.values(backupOperations.definitions),
      ],
    },
  });

  return {
    ...core,
    vms,
    identity,
    capture,
    templateOperation,
    cleanUpOperation,
    backupOperations,
    readVmInventory: readInventory,
    writeImageTree,
  };
}

function warnMissingControllers(config: Config, host: ImpdHost['host']): void {
  if (host.cgroups?.isEnforced !== true) {
    const effect =
      config.jailerBin === null
        ? 'CPU limits are kept, not applied'
        : 'no jailed VM can start (IMP_JAILER=false runs them unjailed, with no limits)';

    getImpdLogger('cgroup').info('no cpu controller under /sys/fs/cgroup/imps; {effect}', {
      effect,
    });
  }

  if (config.isElasticPoolPages && host.poolCap === null) {
    getImpdLogger('governor').warning(
      'no hugetlb cgroup controller to cap a VM with, so each elastic imp on the huge page pool counts its maximum',
    );
  }
}
