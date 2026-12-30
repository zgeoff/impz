import { existsSync, mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import { withContext } from '@logtape/logtape';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import type { TapDevices } from '../../host-net/net/tap-devices';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { CommandRunner } from '../../platform/process/command-runner';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSemaphore } from '../../platform/process/semaphore';
import { createSingleFlight } from '../../platform/process/single-flight';
import type { CpuCgroups } from '../backends/firecracker/cpu-cgroups';
import type { JailUser } from '../backends/firecracker/create-jails';
import type { TemplateBuildPlan, TemplateFault } from '../backends/firecracker/create-template-vm';
import type { HugePages } from '../backends/firecracker/firecracker-client';
import type { MemoryAdmission } from '../imps-contract/memory-admission';
import { buildVmId } from '../imps-contract/vm-handle';
import type { VmRuntime } from '../runtime/vm-runtime';
import type { HostIdentity } from '../sleep/vm-identity';
import { readBootTemplates } from '../storage/artifacts/read-boot-templates';
import type { Artifact, ArtifactService } from '../storage/artifacts/types';
import { buildTemplateWorkDirectory } from '../storage/build-imp-paths';
import { buildTemplateStageKey } from '../storage/build-template-stage-key';
import { BUILD_JAIL_ID, TEMPLATE_PLACEHOLDER_NAME } from '../storage/constants';
import type { DiskBudget } from '../storage/disk-budget';
import type { StorageBackend } from '../storage/storage-backend';
import type { StorageGate } from '../storage/storage-gate';
import { buildTemplateBootArgs, buildTemplateKey } from './build-template-key';
import type { TemplateShape } from './build-template-key';
import { buildTemplateTag } from './build-template-tag';
import { createTemplateBuildRecovery } from './create-template-build-recovery';
import { BuildRefusedError, createTemplateRecords } from './create-template-records';
import { pickLeastUsedKeys } from './pick-least-used-keys';
import { pickRestoreFailureOutcome } from './pick-restore-failure-outcome';
import { setupTemplateNetwork } from './setup-template-network';
import type { TemplateNetworkDeps } from './setup-template-network';
import { createTemplateLocks } from './template-locks';
import type { TemplateLockDeps } from './template-locks';
import { parseTemplateMeta } from './template-meta';
import type { TemplateMeta } from './template-meta';

const TEMPLATE_ADDRESS: SlotAddress = {
  slot: -1,
  tap: 'imp-tpl',
  hostIp: '169.254.255.253',
  guestIp: '169.254.255.254',
  prefixLength: 30,
  netmask: '255.255.255.252',
  guestMac: '06:00:a9:fe:ff:fe',
  hostMac: '06:01:a9:fe:ff:fd',
  guestIp6: null,
  tailnetPort: 0,
};

const BUILD_CPU = { limit: null, weight: 100 };
const PLACEHOLDER_BYTES = 1024 * 1024;
const MIB = 1024 * 1024;
const MIN_MISSES = 2;
const MAX_TEMPLATES = 4;

export interface TemplateFiles {
  readonly key: string;

  // the artifact whose `mem` part a restored guest maps
  readonly artifactId: string;
  readonly buildId: string;
  readonly vmstate: string;
  readonly memFile: string;
  readonly hugePages: HugePages;

  // A Firecracker restore reopens the system drive the snapshot booted and the placeholder it saw
  // as its disk.
  readonly systemDrivePath: string;
  readonly placeholderPath: string;
}

interface RestoreFailure {
  readonly fault: TemplateFault;
  readonly restoredBefore: number;
}

export interface BootTemplates {
  readonly requestTemplate: (shape: Readonly<TemplateShape>) => Promise<TemplateFiles | null>;

  // Keeps the template for an imp whose guest maps its memory, until the imp's next sleep or stop
  // commits. It returns false when the template is gone, and the imp boots the kernel.
  readonly hold: (files: Readonly<TemplateFiles>, impId: string) => Promise<boolean>;
  readonly release: (files: Readonly<TemplateFiles>, impId: string) => Promise<void>;
  readonly buildTemplate: (shape: Readonly<TemplateShape>) => Promise<TemplateFiles>;

  // restoredBefore is the build's restore count when the failed restore began,
  // so an agent timeout beside a restore that succeeded reads as a busy host
  readonly reportFailure: (
    files: Readonly<TemplateFiles>,
    failure: Readonly<RestoreFailure>,
  ) => Promise<void>;
  readonly reportRestored: (files: Readonly<TemplateFiles>) => void;
  readonly countRestored: (files: Readonly<TemplateFiles>) => number;
  readonly removeStale: () => Promise<string[]>;
  readonly listDrivePaths: () => Promise<string[]>;
  readonly lockKept: () => Promise<void>;
  readonly readLockedMib: () => number;
  readonly readReadyCount: () => Promise<number>;
  readonly stop: () => Promise<void>;
}

export interface BootTemplateDeps {
  readonly dataDir: string;
  readonly db: ImpDatabase;
  readonly artifacts: Pick<
    ArtifactService,
    'commitStaged' | 'readTagged' | 'holdArtifact' | 'releaseArtifact'
  >;
  readonly storage: Pick<StorageBackend, 'openPart'>;

  // a build's work folder is storage that no row names yet, so a build runs in the gate's `join`
  readonly gate: Pick<StorageGate, 'join'>;
  readonly identity: HostIdentity;
  readonly firecrackerBin: string;
  readonly kernelPath: string;
  readonly minGuestUptimeMs: number;
  readonly bootReservePercent: number;
  readonly ramBudgetMib: number;
  readonly buildVm: (plan: Readonly<TemplateBuildPlan>) => Promise<void>;
  readonly lockMemory: TemplateLockDeps['lockMemory'];
  readonly taps: TapDevices;
  readonly netns?: TemplateNetworkDeps['netns'];
  readonly jail: JailUser | null;
  readonly cgroups: Pick<CpuCgroups, 'setup' | 'remove' | 'isEnforced' | 'probeExclusive'>;
  readonly admission: Pick<
    MemoryAdmission,
    'admit' | 'release' | 'observeLaunch' | 'observeSurvivor'
  >;
  readonly probeBuildGone: NonNullable<VmRuntime['templates']>['probeBuildGone'];
  readonly removeBuildJail: () => Promise<void>;
  readonly diskBudget?: Pick<DiskBudget, 'withRoom'> | undefined;
  readonly now: () => number;
  readonly run: CommandRunner;
}

export function createBootTemplates(deps: BootTemplateDeps): BootTemplates {
  const root = join(deps.dataDir, 'templates');
  const recovery = createTemplateBuildRecovery(deps);

  // A Firecracker snapshot records its drive paths, so every template shares this one.
  const placeholder = join(root, TEMPLATE_PLACEHOLDER_NAME);
  const building = createSingleFlight<TemplateFiles>();
  const records = createTemplateRecords(deps.now);

  const lastUsed = new Map<string, number>();
  const restoredByBuild = new Map<string, number>();

  const lane = createSemaphore(1);

  const starting = new Set<Promise<void>>();

  // the build that each tagged template is, for a lock that finishes after its template was replaced
  const currentBuilds = new Map<string, string>();

  const readFiles = async (
    key: string,
    artifact: Readonly<Artifact>,
  ): Promise<TemplateFiles | null> => {
    const meta = parseTemplateMeta(artifact.meta);

    if (meta === null) {
      return null;
    }

    const vmstate = await deps.storage.openPart(artifact.storageKey, 'vmstate');
    const memFile = await deps.storage.openPart(artifact.storageKey, 'mem');

    if (!existsSync(vmstate) || !existsSync(memFile)) {
      return null;
    }

    currentBuilds.set(key, meta.buildId);

    return {
      key,
      artifactId: artifact.id,
      buildId: meta.buildId,
      vmstate,
      memFile,
      hugePages: meta.hugePages,
      systemDrivePath: meta.systemDrivePath,
      placeholderPath: placeholder,
    };
  };

  const readReady = async (key: string): Promise<TemplateFiles | null> => {
    const tagged = await deps.artifacts.readTagged(buildTemplateTag(key));

    return tagged === undefined ? null : readFiles(key, tagged);
  };

  // A restore maps the memory file until its guest exits, and an imp's hold on the artifact keeps
  // retention from removing the files until then, so dropping the tag is the whole removal.
  const removeTemplate = async (key: string): Promise<void> => {
    templateLocks.release(key);
    lastUsed.delete(key);
    currentBuilds.delete(key);

    const tagged = await deps.artifacts.readTagged(buildTemplateTag(key));

    if (tagged !== undefined) {
      await deps.artifacts.releaseArtifact(tagged.id, { tag: buildTemplateTag(key) });
    }
  };

  const templateLocks = createTemplateLocks({
    lockMemory: deps.lockMemory,
    probeCurrent: (target) => currentBuilds.get(target.key) === target.buildId,
    ramBudgetMib: deps.ramBudgetMib,
    logger: getImpdLogger('boot'),
  });

  const removeLeastUsed = async (keep: string): Promise<void> => {
    const tagged = await readBootTemplates(deps.db);

    const templates = tagged.map((template) => ({
      key: template.key,
      lastUsedMs: lastUsed.get(template.key) ?? template.artifact.lastUsedAt.getTime(),
    }));

    for (const key of pickLeastUsedKeys(templates, keep, MAX_TEMPLATES)) {
      await removeTemplate(key);

      getImpdLogger('boot').info('removed boot template {key}: least recently used', {
        key: key.slice(0, 12),
      });
    }
  };

  const writeTemplate = async (
    shape: Readonly<TemplateShape>,
    key: string,
    buildId: string,
    vmId: string,
  ): Promise<TemplateFiles> => {
    const work = buildTemplateWorkDirectory(deps.dataDir, buildId);
    const runDir = join(work, 'run');

    mkdirSync(runDir, { recursive: true });

    const poolMib = shape.hugePages === '2M' ? shape.memoryMib : 0;

    recovery.begin(vmId, work, shape.memoryMib, poolMib);

    if (!existsSync(placeholder)) {
      writeFileSync(placeholder, '');
      truncateSync(placeholder, PLACEHOLDER_BYTES);
    }

    const started = performance.now();

    const network = await setupTemplateNetwork(deps, TEMPLATE_ADDRESS);

    const snapshotDir = join(work, 'snapshot');

    try {
      const cgroup = deps.cgroups.setup(BUILD_JAIL_ID, BUILD_CPU, shape.memoryMib);

      if (cgroup === null && deps.jail !== null) {
        throw new Error('a jailed template build needs its own cgroup, and it has none');
      }

      deps.admission.observeLaunch(vmId);

      await deps.buildVm({
        vmId,
        firecrackerBin: deps.firecrackerBin,
        kernelPath: deps.kernelPath,
        systemDrivePath: deps.identity.systemDrivePath,
        bootArgs: buildTemplateBootArgs(deps.identity.arch),
        vcpus: shape.vcpus,
        memoryMib: shape.memoryMib,
        hugePages: shape.hugePages ?? 'None',
        workDir: work,
        paths: {
          runDir,
          apiSocket: join(runDir, 'api.sock'),
          vsockSocket: join(runDir, 'vsock.sock'),
          logFile: join(runDir, 'firecracker.log'),
          pidFile: join(runDir, 'pid'),
        },
        placeholderPath: placeholder,
        tap: network.tap,
        netns: network.netns,
        guestMac: TEMPLATE_ADDRESS.guestMac,
        jailId: BUILD_JAIL_ID,
        jail: deps.jail,
        cgroup,
        minGuestUptimeMs: deps.minGuestUptimeMs,
        snapshotDir,
        vmstate: join(snapshotDir, 'vmstate'),
        memFile: join(snapshotDir, 'mem'),
      });
    } catch (error) {
      recovery.recordFailure(work, error);
      throw error;
    } finally {
      // A throw from finally would replace the build's own error, so these are only logged.
      await network.remove();

      await deps.cgroups.remove(BUILD_JAIL_ID).catch((error: unknown) => {
        getImpdLogger('cgroup').warning('cgroup {id}: {error}', {
          id: BUILD_JAIL_ID,
          error: getErrorMessage(error),
        });
      });
    }

    // Digging holes in the mem file is safe only before any VM maps it.
    await deps.run(['fallocate', '--dig-holes', join(snapshotDir, 'mem')]);

    const meta: TemplateMeta = {
      buildId,
      vcpus: shape.vcpus,
      memoryMib: shape.memoryMib,
      hugePages: shape.hugePages ?? 'None',
      systemDrivePath: deps.identity.systemDrivePath,
    };

    // a rebuild of a key whose files are unusable replaces the tag that still names them
    await removeTemplate(key);

    const artifact = await deps.artifacts.commitStaged({
      kind: 'boot-template',
      origin: null,
      operationId: buildId,
      stageKey: buildTemplateStageKey(buildId),
      parts: ['vmstate', 'mem'],
      meta,
      tag: buildTemplateTag(key),
    });

    lastUsed.set(key, deps.now());

    await removeLeastUsed(key);

    const durationMs = Math.round(performance.now() - started);

    getImpdLogger('boot').info('boot template {key} built in {durationMs}ms', {
      key: key.slice(0, 12),
      durationMs: String(durationMs),
    });

    const files = await readFiles(key, artifact);

    invariant(files, `the boot template ${key} was committed and is not whole`);

    ignoreRejection(
      templateLocks.lock(files),
      'the lock logs its own failure, and stop waits for it',
    );

    return files;
  };

  const runBuild = async (shape: Readonly<TemplateShape>, key: string): Promise<TemplateFiles> => {
    await recovery.recover();

    const buildId = Bun.randomUUIDv7();
    const vmId = buildVmId();
    const work = buildTemplateWorkDirectory(deps.dataDir, buildId);
    const id = `template-${key.slice(0, 12)}`;
    const progress = { isBuilding: false };
    const poolMib = shape.hugePages === '2M' ? shape.memoryMib : 0;

    const writeAdmitted = (): Promise<TemplateFiles> => {
      progress.isBuilding = true;

      return deps.gate.join(() => writeTemplate(shape, key, buildId, vmId));
    };

    try {
      await deps.admission.admit({
        vmId,
        id,
        name: null,
        reserveMib: Math.ceil((shape.memoryMib * deps.bootReservePercent) / 100),
        memoryMib: shape.memoryMib,
        hugePagesMib: poolMib,
        maySleepImps: false,
        isBackground: true,
      });

      return await (deps.diskBudget === undefined
        ? writeAdmitted()
        : deps.diskBudget.withRoom(shape.memoryMib * MIB, writeAdmitted));
    } catch (error) {
      if (progress.isBuilding) {
        throw error;
      }

      throw new BuildRefusedError(getErrorMessage(error), { cause: error });
    } finally {
      await recovery.finishBuild(vmId, work, shape.memoryMib, poolMib);
    }
  };

  const createTemplateFiles = async (shape: Readonly<TemplateShape>): Promise<TemplateFiles> => {
    const key = buildTemplateKey(deps.identity, shape);
    const record = records.getRecord(key);

    if (record.isOff) {
      throw new Error('boot templates of this shape are off until impd restarts');
    }

    const ready = await readReady(key);

    if (ready !== null) {
      return ready;
    }

    const inFlight = building.findRun(key);

    if (inFlight !== undefined) {
      return inFlight;
    }

    if (deps.now() < record.retryAt) {
      throw new Error('boot template builds of this shape back off; try again later');
    }

    return building.run(key, async () => {
      try {
        return await lane.run(() => runBuild(shape, key));
      } catch (error) {
        records.setBuildFailed(key, error);
        throw error;
      }
    });
  };

  const createInBackground = async (shape: Readonly<TemplateShape>): Promise<void> => {
    try {
      await createTemplateFiles(shape);
    } catch {
      // the build's failure is already logged
    }
  };

  // the builds that a miss started, which stop waits for from the moment the miss counted
  const runStart = async (shape: Readonly<TemplateShape>): Promise<void> => {
    const started = withContext({ imp: undefined }, () => createInBackground(shape));

    starting.add(started);

    try {
      await started;
    } finally {
      starting.delete(started);
    }
  };

  return {
    requestTemplate: async (shape) => {
      const key = buildTemplateKey(deps.identity, shape);
      const record = records.getRecord(key);

      if (record.isOff) {
        return null;
      }

      const ready = await readReady(key);

      if (ready !== null) {
        lastUsed.set(key, deps.now());

        return ready;
      }

      record.misses += 1;

      if (record.misses >= MIN_MISSES && deps.now() >= record.retryAt) {
        // the build serves every imp of the shape, so its lines leave out the imp whose boot
        // started it, which LogTape's implicit context would otherwise add
        ignoreRejection(runStart(shape), 'a failed build is already logged, and stop waits for it');
      }

      return null;
    },
    buildTemplate: createTemplateFiles,
    hold: async (files, impId) => {
      const held = await deps.artifacts.holdArtifact(files.artifactId, { holder: `imp:${impId}` });

      return held.kind === 'held';
    },
    release: (files, impId) =>
      deps.artifacts.releaseArtifact(files.artifactId, { holder: `imp:${impId}` }),
    reportFailure: async (files, failure) => {
      const record = records.getRecord(files.key);

      const tagged = await deps.artifacts.readTagged(buildTemplateTag(files.key));

      const outcome = pickRestoreFailureOutcome({
        fault: failure.fault,
        isCurrentBuild:
          tagged !== undefined && parseTemplateMeta(tagged.meta)?.buildId === files.buildId,
        restoredBefore: failure.restoredBefore,
        restoredNow: restoredByBuild.get(files.buildId) ?? 0,
        failuresBefore: record.restoreFailures,
        isOff: record.isOff,
      });

      const removeFailed = async (): Promise<void> => {
        record.restoreFailures += 1;

        await removeTemplate(files.key);
      };

      await match(outcome)
        .with('ignore', () => Promise.resolve())
        .with('keep', () => {
          getImpdLogger('boot').info(
            'boot template {key} kept: its agent timed out while another restore of it succeeded',
            { key: files.key.slice(0, 12) },
          );

          return Promise.resolve();
        })
        .with('remove', removeFailed)
        .with('disable', async () => {
          await removeFailed();

          record.isOff = true;

          getImpdLogger('boot').warning(
            'boot template {key} off until impd restarts: {restoreFailures} restores failed',
            { key: files.key.slice(0, 12), restoreFailures: String(record.restoreFailures) },
          );
        })
        .exhaustive();
    },
    reportRestored: (files) => {
      records.getRecord(files.key).restoreFailures = 0;

      restoredByBuild.set(files.buildId, (restoredByBuild.get(files.buildId) ?? 0) + 1);
    },
    countRestored: (files) => restoredByBuild.get(files.buildId) ?? 0,
    removeStale: async () => {
      await recovery.removeStale();

      const stale: string[] = [];

      const tagged = await readBootTemplates(deps.db);

      for (const template of tagged) {
        const meta = parseTemplateMeta(template.artifact.meta);

        if (meta === null || buildTemplateKey(deps.identity, meta) !== template.key) {
          await removeTemplate(template.key);

          stale.push(template.key);
        }
      }

      return stale;
    },
    listDrivePaths: async () => {
      const tagged = await readBootTemplates(deps.db);

      return tagged.flatMap((template) => {
        const meta = parseTemplateMeta(template.artifact.meta);

        return meta === null ? [] : [meta.systemDrivePath];
      });
    },
    lockKept: async () => {
      const tagged = await readBootTemplates(deps.db);

      for (const template of tagged) {
        const ready = await readFiles(template.key, template.artifact);

        if (ready !== null) {
          await templateLocks.lock(ready);
        }
      }
    },
    readLockedMib: templateLocks.readLockedMib,
    readReadyCount: async () => {
      const tagged = await readBootTemplates(deps.db);

      const ready = await Promise.all(
        tagged.map((template) => readFiles(template.key, template.artifact)),
      );

      return ready.filter((files) => files !== null).length;
    },

    // the locks stop first, so a build that finishes during the wait starts no lock
    stop: async () => {
      await Promise.all([templateLocks.stop(), building.waitForAll(), ...starting]);
    },
  };
}
