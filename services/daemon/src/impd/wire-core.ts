import { formatSubnet } from '@impz/shared/addresses/parse-ipv4';
import type { Config } from '../config';
import { createCore } from '../core/create-core';
import type { CoreDrivers } from '../core/create-core';
import type { ImpActivity } from '../core/create-imp-activity';
import type { Ipv6Plan } from '../core/drivers/network/types';
import { findImpHandle } from '../core/drivers/vm/find-imp-handle';
import { createLifeParts } from '../core/life/create-life-parts';
import { getPoolChargeMib } from '../core/life/start/get-pool-charge-mib';
import { toJsonValue } from '../platform/db/to-json-value';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { startRealTimer } from '../platform/process/start-real-timer';
import { writeTarRootfs } from '../services/images/rootfs/write-tar-rootfs';
import { readImageArtifact } from '../services/images/storage/create-image';
import { createFirecrackerBackend } from '../vm/backends/firecracker/create-firecracker-backend';
import { createUsageStarts } from '../vm/host/create-usage-starts';
import { createVmRuntime } from '../vm/runtime/create-vm-runtime';
import { readHostIdentity } from '../vm/sleep/vm-identity';
import { writeDiskPart } from '../vm/storage/write-disk-part';
import { buildCheckpointStore } from './build-checkpoint-store';
import type { ImpdHost } from './create-impd-host';
import { createImpdNetwork } from './create-impd-network';
import type { ImpdStorage } from './create-impd-storage';
import { createImpdVmRunner } from './create-impd-vm-runner';
import { createMemoryReadings } from './create-memory-readings';
import {
  appendCapturedCheckpoint,
  createBackupOperations,
  createCleanUpOperation,
  createTemplateOperation,
  writeImageUse,
} from './create-parts';
import type { ImpdDeps } from './impd-deps';
import { makeImageCall } from './make-image-call';
import type { ImpdTables } from './open-impd-tables';
import { readImpdErrorCode } from './read-impd-error-code';
import { resolveImpBoundaries } from './resolve-imp-boundaries';
import { wireBootTemplates } from './wire-boot-templates';
import { wireVmDriver } from './wire-vm-driver';

interface CoreSources {
  readonly tables: Pick<
    ImpdTables,
    'encodeClaim' | 'files' | 'readClaimToken' | 'requireCheck' | 'transactions'
  >;
  readonly activity: ImpActivity;
  readonly storage: Pick<ImpdStorage, 'diskBudget' | 'publishingKeys'>;
  readonly host: ImpdHost;
  readonly ipv6: Ipv6Plan | null;
  readonly secretFiles: Parameters<typeof createCore>[0]['parts']['secretFiles'];
  readonly stopping: AbortSignal;
}

export type WiredCore = ReturnType<typeof wireCore>;

// Gives the core this host's drivers, and what it needs of the parts before they are made
export function wireCore(config: Config, deps: Readonly<ImpdDeps>, sources: Readonly<CoreSources>) {
  const tables = sources.tables;
  const host = sources.host.host;
  const groups = sources.host.groups;
  const cgroups = sources.host.cgroups;
  const storage = deps.storage;

  warnMissingControllers(config, host);

  // With namespaces on, a guest's own address is the fixed inside link, whatever the subnet.
  const identity = {
    ...(
      deps.readIdentity ??
      ((files, prefix) => readHostIdentity(deps.spawnSync, config.firecrackerBin, files, prefix))
    )(deps.systemFiles, sources.ipv6?.prefix.text ?? null),
    subnet: config.guestNetns === null ? formatSubnet(config.subnet) : null,
  };

  const runner = deps.vms ?? createImpdVmRunner(config, deps, sources.host);
  const boundaries = resolveImpBoundaries(deps.imps ?? {}, deps.clock.now, deps.runCommand);
  const life = createLifeParts(deps.clock.schedule);

  const slotPlan = {
    subnet: config.subnet,
    portBase: config.portBase,
    prefix6: sources.ipv6?.prefix ?? null,
  };

  const network = createImpdNetwork(config, deps, slotPlan, life.startHooks);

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

  const templateOperation = createTemplateOperation(() => Bun.randomUUIDv7());

  const backupOperations = createBackupOperations({
    newID: () => Bun.randomUUIDv7(),
    readErrorCode: readImpdErrorCode,
  });

  const cleanUpOperation = createCleanUpOperation(async (ask, signal) => {
    const report = await core.gc.runGc(ask, signal);

    return toJsonValue(report);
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

  const core = createCore({
    db: deps.db,
    clock: deps.clock,
    sleep: boundaries.sleep,
    sleepTiming: boundaries.sleepTiming,
    operationIds: deps.operationIds,
    background: deps.background,
    stopping: sources.stopping,
    settings: config,
    slotPlan,
    activity: sources.activity,
    publishingKeys: sources.storage.publishingKeys,
    startReconcilerTimer: deps.reconcilerTimer ?? startRealTimer,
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
          diskBudget: sources.storage.diskBudget,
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
      life,
      requireCheck: tables.requireCheck,
      encodeClaim: tables.encodeClaim,
      readClaimToken: tables.readClaimToken,
      readImage: (filesID) => readImageArtifact(deps.db, filesID),
      writeImageUse,
      diskBudget: sources.storage.diskBudget,
      captures: {
        files: tables.files,
        transactions: tables.transactions,
        onPublished: (trx, atMs, id) =>
          appendCapturedCheckpoint(buildCheckpointStore(trx), atMs, id),
        freezer: deps.freezer,
      },
      definitions: [
        templateOperation.definition,
        cleanUpOperation.definition,
        ...Object.values(backupOperations.definitions),
      ],
      secretFiles: sources.secretFiles,
    },
  });

  return {
    ...core,
    vms,
    identity,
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
