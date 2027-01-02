import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { parseImpRef } from '@impz/api';
import type { GuestArch, ImpContract } from '@impz/api';
import { createImpClient } from '@impz/client';
import { loadConfig } from '@impz/daemon/host/config';
import type { Config } from '@impz/daemon/host/config';
import type { DirectImpDatabase, LoggedDatabase } from '@impz/daemon/host/core/imp-database';
import type { Ipv6Plan } from '@impz/daemon/host/core/network-driver';
import { buildRefused } from '@impz/daemon/host/core/refused';
import { readStoredImp } from '@impz/daemon/host/core/stored-imps';
import type { VmHandle } from '@impz/daemon/host/core/vm-handle';
import { createImpd } from '@impz/daemon/host/impd/create-impd';
import type { Impd } from '@impz/daemon/host/impd/create-impd';
import { createImage } from '@impz/daemon/host/impd/images/create-image';
import type { ImageRecord } from '@impz/daemon/host/impd/images/create-image';
import type { ImpdBoundaries } from '@impz/daemon/host/impd/impd-deps';
import { getImpdLogger } from '@impz/daemon/host/platform/process/get-impd-logger';
import { readHostLoad } from '@impz/daemon/host/platform/process/read-host-load';
import { readText } from '@impz/daemon/host/platform/process/read-text';
import type { Uplinks } from '@impz/daemon/host/services/network-policy/read-uplinks';
import type { OAuthFetch } from '@impz/daemon/host/services/secrets-and-grants/read-answer';
import { createCpuCgroups } from '@impz/daemon/host/vm/backends/firecracker/cpu-cgroups';
import type { CpuCgroups } from '@impz/daemon/host/vm/backends/firecracker/cpu-cgroups';
import type { Jails } from '@impz/daemon/host/vm/backends/firecracker/create-jails';
import type { HugePagePool } from '@impz/daemon/host/vm/backends/firecracker/read-huge-page-pool';
import type { KsmHostStats } from '@impz/daemon/host/vm/backends/firecracker/read-ksm-host-stats';
import { readThreadIds } from '@impz/daemon/host/vm/backends/firecracker/read-vm-memory';
import type { VmRunner } from '@impz/daemon/host/vm/backends/firecracker/vm-runner';
import { createKernelOopsWatch } from '@impz/daemon/host/vm/host/create-kernel-oops-watch';
import type {
  HostResources,
  HugePageReaders,
  PoolCap,
} from '@impz/daemon/host/vm/host/host-resources';
import type { HostIdentity } from '@impz/daemon/host/vm/sleep/vm-identity';
import {
  buildSystemDrivePath,
  buildSystemDrivesDir,
} from '@impz/daemon/host/vm/storage/build-imp-paths';
import type { ImpPaths } from '@impz/daemon/host/vm/storage/build-imp-paths';
import { createXfsBackend } from '@impz/daemon/host/vm/storage/create-xfs-backend';
import { EXTENT_FLAGS } from '@impz/daemon/host/vm/storage/read-extents';
import type { readExtents } from '@impz/daemon/host/vm/storage/read-extents';
import type { StorageBackend } from '@impz/daemon/host/vm/storage/storage-backend';
import { runCommand, runStreamed } from '@impz/process-bun';
import { formatSubnet } from '@impz/shared/addresses/parse-ipv4';
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { RouterContractClient } from '@orpc/contract';
import type { Clock } from '@zgeoff/std';
import { createFakeClock } from '@zgeoff/testing/clock';
import { claimFreePorts } from '@zgeoff/testing/process';
import { $ } from 'bun';
import invariant from 'tiny-invariant';
import { createGuestStorage } from '../guest/create-guest-storage';
import { createTestGuests } from '../guest/create-test-guests';
import type { TestGuests, TestGuestsOptions } from '../guest/create-test-guests';
import { TEST_TOKEN } from '../test-token';
import type { TestGuest, TestGuestOptions } from '../types';
import { buildImpsWithResolvedImages } from './build-imps-with-resolved-images';
import { buildProgramOpens } from './build-program-opens';
import { buildSettledClient } from './build-settled-client';
import type { SettledClient } from './build-settled-client';
import { buildStubKernelOopsWatch } from './build-stub-kernel-oops-watch';
import { buildThrowingCommands } from './build-throwing-commands';
import { createStubImageRegistry } from './images/create-stub-image-registry';
import { readNoTailscale } from './network/read-no-tailscale';
import { buildStubTickerTimer } from './platform/build-stub-ticker-timer';
import { formatRunPrefix } from './platform/format-run-prefix';
import { openDatabaseFile } from './platform/open-database-file';
import { openMigratedCopy } from './platform/open-migrated-copy';
import { readRunOwner } from './platform/read-run-owner';
import { startImpdLogCapture } from './platform/start-impd-log-capture';
import { writeTemplateBrokerCa } from './platform/write-template-broker-ca';
import type { SeedImps } from './types';
import { buildStubVmm } from './vm/build-stub-vmm';
import { createStubBindMounts } from './vm/create-stub-bind-mounts';
import { createStubUffdHandler } from './vm/create-stub-uffd-handler';

// a client whose every procedure takes any input
type UncheckedClient<Client> = Client extends (...rest: never[]) => infer Result
  ? (input: unknown) => Result
  : { readonly [Key in keyof Client]: UncheckedClient<Client[Key]> };

type NetnsDevices = NonNullable<ImpdBoundaries['netns']>;

export interface TestImpdOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly dataDir?: string;
  readonly vmm?: ReturnType<typeof buildStubVmm>;
  readonly survivingVM?: NonNullable<Parameters<ReturnType<typeof buildStubVmm>['spawnOrphan']>[0]>;

  // a plain copy by default, because the test tmpdir is not XFS
  readonly cloneDisk?: (source: string, target: string) => Promise<void>;
  readonly growFilesystem?: (disk: string) => Promise<boolean>;
  readonly onLog?: (message: string) => void;

  // runs when impd installs its CA bundle in a guest; the path is the socket where that guest's
  // agent listens
  readonly installBundle?: (vsockPath: string, input: string) => Promise<void>;
  readonly resolveTunnelTarget?: (host: string) => Promise<string>;
  readonly dialTunnel?: (address: string, port: number) => Socket;
  readonly oauthFetch?: OAuthFetch;
  readonly brokerNow?: () => number;
  readonly runNft?: (script: string) => Promise<void>;
  readonly forwardRules?: string;

  // the clock moves only when a test advances it and with a young guest's wait, which takes
  // no real time
  readonly frozenClockMs?: number;
  readonly createStorage?: (dataDir: string) => StorageBackend;
  readonly kernelFiles?: {
    readonly taintPath: string;
    readonly bootIdPath: string;
    readonly kmsgPath: string;
    readonly pidNamespacePath: string;
  };
  readonly procRoot?: string;
  readonly cgroups?: CpuCgroups;
  readonly hostCpus?: number;
  readonly ipv6?: Ipv6Plan;
  readonly readUplinks?: () => Promise<Uplinks>;
  readonly readUnsharedRamMib?: (pid: number) => number | null;
  readonly checkGuestMerge?: (pid: number) => Promise<boolean | null>;
  readonly readKsmProfitMib?: (pid: number) => Promise<number | null>;
  readonly readKsmHostStats?: () => KsmHostStats | null;
  readonly readHugePagePool?: () => HugePagePool | null;

  // the pool pages that a VM holds, none when left out
  readonly readHugetlbMib?: HugePageReaders['readHugetlbMib'];

  // the pool pages that a VM has mapped readable, unknown when left out
  readonly readMappedMib?: HugePageReaders['readMappedMib'];

  // the hugetlb cap of each VM's cgroup, none when left out
  readonly poolCap?: PoolCap;
  readonly jails?: Jails;
  readonly rootToken?: string;
  readonly wrapDatabase?: (db: LoggedDatabase) => LoggedDatabase;

  // hands each impd its namespace devices through the test, which can hold or cut a call
  readonly wrapNetns?: (devices: NetnsDevices) => NetnsDevices;

  // opens the database in place of a copy of the migrated template, such as an older one that
  // opening migrates
  readonly openDatabase?: (now: () => number) => Promise<DirectImpDatabase>;
  readonly boundaries?: Partial<ImpdBoundaries>;

  // answers the builders' Docker from a registry that `stubImage` fills, and impd's fetch of its
  // builder image, so an image add succeeds
  readonly hasStubRegistry?: boolean;

  // gives every imp a stand-in guest agent; with none, only the test's own stub agents answer impd
  readonly guest?: TestGuestOptions;
  readonly onGuestRequest?: TestGuestsOptions['onRequest'];
  readonly guestClock?: Pick<Clock, 'now' | 'schedule'>;
}

// the first agent release with every feature the stand-in guest has
const GUEST_AGENT_VERSION = '0.22.0';
const FAKE_VM_RAM_MIB = 300;
const FAKE_VM_RSS_MIB = 340;

// a real system drive takes the name of its bytes' SHA-256, and a host that receives one checks it
const TEST_DRIVE_BYTES = 'the system drive of a test impd';
const TEST_DRIVE = createHash('sha256').update(TEST_DRIVE_BYTES).digest('hex');

const TEST_SYSTEM_FILES = {
  guestKernel: { version: '6.1.188', sha256: 'a'.repeat(64) },
  systemDrive: { sha256: 'b'.repeat(64) },
};

// Tests that supply their own agent may implement only one request.
const NO_FREEZER = { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() };

// a kernel release that keeps KSM's merge flag
const KSM_KERNEL = '6.12.0';
const IDLE_KSM: KsmHostStats = { running: true, sharedMib: 0, profitMib: 0, zeroMib: 0 };

type SeededImpd = Omit<Impd, 'imps'> & {
  readonly imps: SeedImps<Impd['imps'] & Pick<Impd['views'], 'toApi'>> &
    ReturnType<typeof buildProgramOpens>;
};

type NamespacePlan = Parameters<NetnsDevices['setupNamespace']>[0];

// what a restart changes, as an operator's edit to impd's settings before a restart does
interface RestartChanges {
  readonly env?: Readonly<Record<string, string>>;
  readonly ipv6?: Ipv6Plan | null;
}

export async function startTestImpd(
  stack: Readonly<AsyncDisposableStack>,
  options: TestImpdOptions = {},
) {
  const dataDir =
    options.dataDir ?? mkdtempSync(`${tmpdir()}/${formatRunPrefix(readRunOwner())}impd-test-`);

  if (options.dataDir === undefined) {
    stack.defer(() => rm(dataDir, { recursive: true, force: true }));
  }

  // the stand-in VMs serve no pages, so impd runs the handler only for a warm
  const handlerDir = mkdtempSync(`${tmpdir()}/${formatRunPrefix(readRunOwner())}uffd-handler-`);

  stack.defer(() => rm(handlerDir, { recursive: true, force: true }));

  const uffdHandler = createStubUffdHandler(handlerDir);
  const timers = createFakeClock();

  const clock: { frozenAt: number | undefined; offsetMs: number } = {
    frozenAt: options.frozenClockMs,
    offsetMs: 0,
  };

  const readClock = () => (clock.frozenAt ?? Date.now()) + clock.offsetMs;

  // every move, by a test or by a sleep, fires each timer due by the new time, in due order; each
  // one reads the new time, so a periodic check that a long advance passes sees its deadline gone
  const moveClock = (durationMs: number): void => {
    clock.offsetMs += durationMs;

    timers.advance(durationMs);
  };

  // a pause of impd's own, such as the retry of a state probe, moves the clock by its whole wait and
  // returns at once, so no test has to advance the timers for it
  const sleepOnClock = (durationMs: number): Promise<void> => {
    moveClock(durationMs);

    return Promise.resolve();
  };

  const db = await (options.openDatabase ?? openMigratedCopy)(readClock);

  stack.defer(async () => {
    await db.destroy();

    options.onLog?.('test harness: database closed');
  });

  const ports = claimFreePorts(3, { cleanup: 'manual' });

  stack.defer(ports.release);

  // unjailed unless a test asks, because the fake VMs have no cgroups
  const env: Readonly<Record<string, string>> = {
    IMP_DATA_DIR: dataDir,
    IMP_BOOT_TEMPLATES: 'false',
    IMP_JAILER: 'false',
    IMP_API_PORT: String(ports.take()),
    IMP_BROKER_PORT: String(ports.take()),
    IMP_EGRESS_DNS_PORT: String(ports.take()),
    IMP_SSH_PORT: '0',

    // a test impd has no root to make namespaces; a test that wants them sets it back to true
    IMP_GUEST_NETNS: 'false',

    // the claimed ports run from 10000 to 32767, which the default imp ports overlap
    IMP_PORT_BASE: '40000',
    IMP_UFFD_HANDLER: uffdHandler.path,
    ...options.env,
  };

  // a new disk stays the size of its image, because the fake clone copies every byte
  const buildTestConfig = (changes: Readonly<Record<string, string>>): Config => ({
    ...loadConfig({ ...env, ...changes }),
    defaultDiskBytes: 0,
  });

  // a restart can change the settings, as an operator's edit before a restart does, and a later
  // restart keeps the edit
  const settings: { env: Record<string, string>; config: Config; ipv6: Ipv6Plan | null } = {
    env: {},
    config: buildTestConfig({}),
    ipv6: options.ipv6 ?? null,
  };

  const registry = options.hasStubRegistry === true ? createStubImageRegistry() : null;
  const fake = options.vmm ?? buildStubVmm();
  const tickers = buildStubTickerTimer();
  const taps: string[] = [];

  // the stub VMs load a snapshot only into a host tap that impd made
  fake.tapCheck.isPresent = (tap) => taps.includes(tap);
  fake.clock.now = readClock;

  // a test sets `on` to make each tap that impd creates fail, or `only` to fail just the tap it names
  const tapFailure: { on: boolean; only: string | null } = { on: false, only: null };
  const removedTaps: string[] = [];
  const namespaceFailure = { isArmed: false };
  const closedRulesetFailure = { isArmed: false, retries: 0 };

  // the namespaces that impd built and removed, by name
  const netnsBuilt: string[] = [];
  const netnsRemoved: string[] = [];

  // the plan of each namespace that a slot's setup built
  const netnsPlans: NamespacePlan[] = [];

  const netnsPresent = new Set<string>();

  // the table that each namespace holds now, as the last build or ruleset write left it
  const netnsRulesets = new Map<string, 'open' | 'claiming'>();

  const logs: string[] = [];
  const filesystemGrows: string[] = [];

  // cp keeps a disk's holes, which Bun's copy fills with zeros on a tmpfs, such as CI's TMPDIR
  const cloneDisk =
    options.cloneDisk ??
    (async (source: string, target: string) => {
      await $`cp --sparse=always ${source} ${target}`.quiet();
    });

  // The real FIEMAP call fails on tmpfs, so the test daemon reads each file's allocated blocks as one
  // extent. Each file gets its own physical range, so no two files share bytes.
  const physicalStarts = new Map<string, number>();

  const readAllocatedExtents: typeof readExtents = async (path) => {
    const stats = await stat(path);

    const physical = physicalStarts.get(path) ?? (physicalStarts.size + 1) * 2 ** 40;

    physicalStarts.set(path, physical);

    return {
      extents: [{ logical: 0, physical, length: stats.blocks * 512, flags: EXTENT_FLAGS.last }],
      isComplete: true,
    };
  };

  const createStorage = (): StorageBackend =>
    options.createStorage?.(dataDir) ??
    createXfsBackend({
      now: readClock,
      run: options.boundaries?.runCommand ?? runCommand,
      dataDir,
      cloneFile: cloneDisk,
      readFileExtents: readAllocatedExtents,
    });

  const diskUsage = { usedBytes: 0, availableBytes: 1024 ** 4 };

  const printTestLog = (line: string): void => {
    logs.push(line);
    options.onLog?.(line);
  };

  stack.defer(startImpdLogCapture(printTestLog));

  const rpcFailures: unknown[] = [];

  // a request still in flight when its test ends fails late, so the line stays with this
  // harness instead of reaching the capture of the next test
  const printRpcFailure = (failure: unknown): void => {
    rpcFailures.push(failure);

    printTestLog(`ERROR impd.api rpc failed: ${Bun.inspect(failure)}`);
  };

  const createSystemDrive = (drive: string, bytes = drive): HostIdentity => {
    const identity = buildTestIdentity(dataDir, drive);

    mkdirSync(buildSystemDrivesDir(dataDir), { recursive: true });
    writeFileSync(identity.systemDrivePath, bytes);

    return identity;
  };

  const host = { identity: createSystemDrive(TEST_DRIVE, TEST_DRIVE_BYTES) };
  const bundleInstalls: string[] = [];
  const nftScripts: string[] = [];
  const flushed: string[] = [];
  const flushedPairs: string[] = [];
  const memoryLimits: { impId: string; guestMib: number }[] = [];

  // one for each impd, as it keeps the boot ID and the fault that its process has read
  const buildKernelOopsWatch = () =>
    options.kernelFiles === undefined
      ? buildStubKernelOopsWatch()
      : createKernelOopsWatch(
          options.kernelFiles.taintPath,
          readClock,
          options.kernelFiles.bootIdPath,
          {
            kmsgPath: options.kernelFiles.kmsgPath,
            pidNamespacePath: options.kernelFiles.pidNamespacePath,
          },
        );

  const cgroups = options.cgroups ?? createCpuCgroups({ root: '/nonexistent' });
  const extra = options.boundaries ?? {};

  const commands = {
    runCommand: extra.runCommand ?? createStubBindMounts(runCommand),
    runStreamed: extra.runStreamed ?? runStreamed,
  };

  const procRoot = options.procRoot;
  const findPid = (handle: VmHandle): number | null => fake.findPid(handle.vmId);

  const isAlive = (handle: VmHandle): boolean => {
    const pid = findPid(handle);

    return pid !== null && fake.alive.has(pid);
  };

  const readProfitMib = async (handle: VmHandle): Promise<number> => {
    const pid = findPid(handle);
    const profitMib = pid === null ? null : await options.readKsmProfitMib?.(pid);

    return profitMib ?? 0;
  };

  const readFakeRam = async (handle: VmHandle) => {
    const hugetlbMib = await options.readHugetlbMib?.(handle);

    return fake.findMemoryPid(handle.vmId) === null
      ? null
      : { ramMib: FAKE_VM_RAM_MIB, hugetlbMib: hugetlbMib ?? 0 };
  };

  // the fake VMs hold fixed memory; a test replaces any reading through its boundaries
  const buildHost = (): Partial<HostResources> => ({
    setLimits: (id, vmID, cpu) =>
      Promise.try(() => {
        const pid = fake.findPid(vmID);

        if (pid === null || !fake.alive.has(pid)) {
          throw new Error(`No live VM for ${id}`);
        }

        cgroups.writeLimits(id, pid, cpu);
      }),
    readVmRam: readFakeRam,
    readResidentRam: readFakeRam,
    readUnsharedRamMib: (handle) => {
      const pid = findPid(handle);
      const unsharedMib = pid === null ? null : (options.readUnsharedRamMib?.(pid) ?? null);

      return Promise.resolve(unsharedMib);
    },
    readVmMemory: (handle) => {
      const memory = isAlive(handle)
        ? { ramMib: FAKE_VM_RAM_MIB, rssMib: FAKE_VM_RSS_MIB }
        : { ramMib: null, rssMib: null };

      return Promise.resolve(memory);
    },
    readCpuTicks: () => Promise.resolve(null),
    readHeadroomMib: async (handles) => {
      const percent = settings.config.ksm?.headroomPercent ?? null;

      if (percent === null) {
        return 0;
      }

      const profits = await Promise.all(handles.map((handle) => readProfitMib(handle)));

      const profitMib = profits.reduce((sum, mib) => sum + mib, 0);

      return Math.ceil((Math.max(profitMib, 0) * percent) / 100);
    },
    readKernel: () => KSM_KERNEL,
    hostCpus: options.hostCpus ?? 8,
    memoryLimit: {
      setGuestMib: (impId, guestMib) => {
        memoryLimits.push({ impId, guestMib });
        options.cgroups?.setGuestMib(impId, guestMib);
      },
    },
    hostLoad: {
      read: () =>
        readHostLoad({
          procRoot: procRoot ?? '/proc',
          readFile: readText,
          logger: getImpdLogger('imps'),
        }),
    },
    threads: {
      readThreadIds: (handle) => {
        const pid = findPid(handle);

        const ids =
          pid === null || procRoot === undefined ? [] : (readThreadIds(pid, procRoot) ?? []);

        return Promise.resolve(ids);
      },
    },
    poolCap: options.poolCap ?? null,
    hugePages: {
      readPool: options.readHugePagePool ?? (() => null),
      readHugetlbMib: options.readHugetlbMib ?? (() => Promise.resolve(0)),
      readMappedMib:
        options.readMappedMib ?? ((handle) => Promise.resolve(fake.findMappedPoolMib(handle.vmId))),
    },
    ksm: {
      readProfitMib,
      readHostStats: options.readKsmHostStats ?? (() => IDLE_KSM),
      checkGuestMerge: (handle) => {
        const pid = findPid(handle);

        return pid === null || options.checkGuestMerge === undefined
          ? Promise.resolve(null)
          : options.checkGuestMerge(pid);
      },
    },
  });

  const wrapNetns = options.wrapNetns ?? ((devices: NetnsDevices) => devices);
  const impdClock = { now: readClock, schedule: timers.schedule, sleep: sleepOnClock };

  const buildBoundaries = (
    identity: HostIdentity,
    runner: VmRunner,
    storage: StorageBackend,
  ): ImpdBoundaries => {
    const jails = options.jails;

    return {
      ...extra,
      ...(registry !== null && {
        agent: {
          openBuilderExec: (_name, request) => registry.openBuilderExec(request),
          ...extra.agent,
        },
      }),
      db: options.wrapDatabase?.(db) ?? db,
      openDatabase: extra.openDatabase ?? openDatabaseFile,
      rootToken: options.rootToken ?? TEST_TOKEN,
      storage,
      systemFiles: {
        arch: identity.arch,
        kernelPath: `${dataDir}/system/vmlinux`,
        systemDrivePath: identity.systemDrivePath,
        info: TEST_SYSTEM_FILES,
      },
      logRpcFailure: printRpcFailure,
      clock: impdClock,

      // a move's polls and retries wait real time, at most 10 ms here, so a test never waits out a
      // backoff; their deadlines read the clock
      moves: { pickWaitMs: (delayMs) => Math.min(delayMs, 10), ...extra.moves },
      operationIds: extra.operationIds ?? { next: (nowMs) => Bun.randomUUIDv7('hex', nowMs) },

      // the global fetch, which the test's HTTP stand-ins answer, unless the test passes its own
      fetch: extra.fetch ?? fetch,

      // the real subprocess adapter, because the stand-ins run real commands unless a test passes its own
      ...(registry?.buildFetchRunners(commands) ?? commands),

      // Bun's own spawn, because the stand-ins start real stub programs unless a test passes its own
      spawn: extra.spawn ?? Bun.spawn,
      spawnSync: extra.spawnSync ?? Bun.spawnSync,
      readMke2fsTarFailure: extra.readMke2fsTarFailure ?? (() => Promise.resolve(null)),
      readTailscale: extra.readTailscale ?? readNoTailscale,
      readDiskSpace: extra.readDiskSpace ?? (() => Promise.resolve({ ...diskUsage })),
      resolveIpv6: () => Promise.resolve(settings.ipv6),
      readIdentity: () => identity,
      cgroups,
      vms:
        jails === undefined
          ? runner
          : {
              ...runner,
              releaseVm: (paths: Pick<ImpPaths, 'impId'>) => jails.release(paths.impId),
              removeJail: (paths: Pick<ImpPaths, 'impId'>) => jails.remove(paths.impId),
            },
      ...(options.guest === undefined && { freezer: extra.freezer ?? NO_FREEZER }),
      host: { ...buildHost(), ...extra.host },
      tickerTimer: tickers.timer,
      reconcilerTimer: timers.schedule,
      proxyPorts: extra.proxyPorts ?? { proxy: 0, slot: () => 0 },

      // loopback unless a test names another address, because the fixed test token is root to
      // anyone who reaches the API
      apiHostname: extra.apiHostname ?? '127.0.0.1',
      images: { seedRef: null, ...extra.images },
      taps: extra.taps ?? {
        setupTap: (address) => {
          if (tapFailure.on || tapFailure.only === address.tap) {
            return Promise.reject(new Error(`cannot create tap ${address.tap}`));
          }

          taps.push(address.tap);

          return Promise.resolve();
        },
        removeTap: (tap) => {
          removedTaps.push(tap);

          return Promise.resolve();
        },
        readMac: () => null,
      },
      netns: wrapNetns({
        setupNamespace: (plan) => {
          if (namespaceFailure.isArmed) {
            namespaceFailure.isArmed = false;

            return Promise.reject(new Error(`cannot create namespace ${plan.netns}`));
          }

          const rules = plan.isOpen ? 'open' : 'claiming';

          netnsBuilt.push(plan.netns);
          netnsPlans.push(plan);
          netnsPresent.add(plan.netns);
          netnsRulesets.set(plan.netns, rules);

          return Promise.resolve();
        },
        setupStandalone: (plan) => {
          netnsBuilt.push(plan.netns);
          netnsPresent.add(plan.netns);

          return Promise.resolve();
        },
        removeNamespace: (netns) => {
          netnsRemoved.push(netns);
          netnsPresent.delete(netns);

          return Promise.resolve();
        },
        writeRuleset: (plan) => {
          const rules = plan.isOpen ? 'open' : 'claiming';

          if (!plan.isOpen && closedRulesetFailure.isArmed) {
            closedRulesetFailure.isArmed = closedRulesetFailure.retries > 0;
            closedRulesetFailure.retries = Math.max(0, closedRulesetFailure.retries - 1);

            return Promise.reject(new Error(`cannot load the closed ruleset of ${plan.netns}`));
          }

          netnsRulesets.set(plan.netns, rules);

          return Promise.resolve();
        },
        probeNamespace: (plan) => Promise.resolve(netnsPresent.has(plan.netns)),
      }),
      broker: {
        installBundle: (_dial, input, imp) => {
          const vsockPath = fake.findVsockPath(imp.id);

          invariant(vsockPath !== null, `no VM of imp ${imp.id} has a vsock socket`);

          if (options.installBundle !== undefined) {
            return options.installBundle(vsockPath, input);
          }

          bundleInstalls.push(vsockPath);

          return Promise.resolve();
        },
        resolveTunnelTarget:
          options.resolveTunnelTarget ??
          ((name) => Promise.resolve(buildRefused('FORBIDDEN', `${name}: no network in tests`))),
        ...(options.dialTunnel !== undefined && { dialTunnel: options.dialTunnel }),
        ...(options.oauthFetch !== undefined && { oauthFetch: options.oauthFetch }),
        now: options.brokerNow ?? Date.now,
        ...extra.broker,
      },
      egress: {
        runNft:
          options.runNft ??
          ((script) => {
            nftScripts.push(script);

            return Promise.resolve();
          }),
        flushConnections: (guestIp) => {
          flushed.push(guestIp);

          return Promise.resolve();
        },
        readForwardRules: () =>
          Promise.resolve(
            options.forwardRules ??
              '-A FORWARD -i imp+ -o imp+ -m mark --mark 0x1000000/0x1000000 -m comment --comment imp-network -j ACCEPT\n',
          ),
        flushPair: (first, second) => {
          flushedPairs.push(`${first} ${second}`);

          return Promise.resolve();
        },
        forward: () => Promise.reject(new Error('no upstream in tests')),
        resolveExact: () => Promise.resolve([]),
        ...extra.egress,
      },
      reach: {
        readConnected6: () => Promise.resolve(['2001:db8:a::/64']),
        readConnected4: () => Promise.resolve(['172.17.0.0/16', '172.17.0.2/32', '44.0.0.0/24']),
        readUplinks:
          options.readUplinks ?? (() => Promise.resolve({ ipv4: ['eth0'], ipv6: ['eth0'] })),
        ...extra.reach,
      },
      imps: {
        probeUffdDevice: () => true,
        probeTransparentHugePages: () => true,
        growFilesystem: (disk) => {
          filesystemGrows.push(disk);

          return options.growFilesystem?.(disk) ?? Promise.resolve(true);
        },
        kernelOops: buildKernelOopsWatch(),

        // a poll of impd's, such as the wait for a guest to unplug memory, reads its deadline from
        // the clock its sleeps move, so it ends after its whole wait with no real time passing
        sleep: sleepOnClock,
        ...(options.frozenClockMs !== undefined && {
          sleepTiming: {
            now: readClock,
            sleep: sleepOnClock,
          },
        }),
        ...extra.imps,
      },
    };
  };

  // An interrupted start never returns. Keep its stop handle as soon as it can own listeners.
  let stopCurrent: () => Promise<void>;

  const startImpd = async (identity: HostIdentity, runner: VmRunner): Promise<Impd> => {
    const storage = withGuests(createStorage());
    const boundaries = buildBoundaries(identity, runner, storage);
    const instance: { impd?: Impd } = {};

    // A template build can outlive the impd it belonged to. Wait before removing the
    // data dir unless a replacement parked the build, which then never ends.
    stack.defer(async () => {
      if (instance.impd !== undefined) {
        fake.releaseHangs();

        await Promise.race([
          instance.impd.imps.bootTemplates?.stop(),
          fake.whenTemplateBuildParks(runner),
        ]);
      }
    });

    const impd = await createImpd(settings.config, boundaries, (shutdown) => {
      const stop = async () => {
        fake.releaseHangs();

        await shutdown({ sleepImps: false, deadlineMs: 0 });

        if (instance.impd !== undefined) {
          await Promise.all([
            instance.impd.app.server?.stop(true),
            instance.impd.proxy.stop(),
            instance.impd.secrets.stopRefreshes(),
            instance.impd.broker.stop(),
          ]);
        }
      };

      stopCurrent = stop;

      stack.defer(async () => {
        if (stopCurrent === stop) {
          await stop();
        }
      });
    });

    instance.impd = impd;

    await impd.ready;

    return impd;
  };

  // a test that sets the broker's clock gets a CA dated by that clock, as impd makes it
  if (options.brokerNow === undefined && extra.broker?.now === undefined) {
    await writeTemplateBrokerCa(env['IMP_DATA_DIR'] ?? dataDir);
  }

  // the name of the imp a VM belongs to, when that imp takes a test guest
  const readGuestImpName = async (impId: string): Promise<string | null> => {
    const imp = await readStoredImp(db, impId);

    return imp === undefined || imp.isBuilder ? null : imp.name;
  };

  const startGuests = (guest: TestGuestOptions): TestGuests => {
    const started = createTestGuests(stack, {
      // Use one clock for elapsed time and scheduled retries, even when impd also reads wall time.
      onRequest: options.onGuestRequest,
      clock: options.guestClock ?? timers,
      readImpName: readGuestImpName,
      exec: guest.exec,
      dial: guest.dial,
      readAgentVersion: () => fake.agent.version,
    });

    fake.agent.version = GUEST_AGENT_VERSION;
    fake.hooks.onUp = started.startOnVm;
    fake.hooks.onDown = started.endOnVm;

    stack.defer(
      db.log.subscribe((event) => {
        if (event.ev === 'ImpChanged' && event.imp.state === 'stopped') {
          started.discardSleep(event.imp.id);
        }
      }),
    );

    // deferred before impd's own stop, so it runs after the last handler has ended with impd
    stack.defer(started.throwErrors);

    return started;
  };

  const guests = options.guest === undefined ? null : startGuests(options.guest);

  const withGuests =
    guests === null ? (storage: StorageBackend) => storage : createGuestStorage(guests);

  if (options.survivingVM !== undefined) {
    fake.spawnOrphan(options.survivingVM);
  }

  const current = { impd: await startImpd(host.identity, fake.startGeneration()) };

  const seededImpds = new WeakMap<Impd, SeededImpd>();

  // a test creates an imp from an image name, or from none for the default image
  const buildImpdWithResolvedImages = (impd: Impd): SeededImpd => {
    const seeded = seededImpds.get(impd) ?? {
      ...impd,
      imps: {
        ...buildImpsWithResolvedImages(
          { ...impd.imps, toApi: impd.views.toApi },
          { images: impd.images, creates: impd.governed.creates },
        ),
        ...buildProgramOpens({
          openProgram: (...opening) => impd.openProgram(null, ...opening),
          readImpID: async (name) => {
            const ref = parseImpRef(name);
            const imp = ref === null ? null : await impd.tableCore.imps.readImpByRef(ref);

            return imp?.id;
          },
        }),
      },
    };

    seededImpds.set(impd, seeded);

    return seeded;
  };

  const sendRequest = (url: string, init: RequestInit) =>
    current.impd.api.app.handle(new Request(url, init));

  const buildRawClient = (token: string): RouterContractClient<ImpContract> =>
    createImpClient({
      url: 'http://impd.test',
      token,
      fetch: (request) => current.impd.api.app.handle(request),
    });

  const buildClient = (token: string): SettledClient => buildSettledClient(buildRawClient(token));
  const client = buildClient(options.rootToken ?? TEST_TOKEN);

  // takes any input, to send what the contract refuses
  const uncheckedClient: UncheckedClient<RouterContractClient<ImpContract>> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: { authorization: `Bearer ${options.rootToken ?? TEST_TOKEN}` },
      fetch: sendRequest,
    }),
  );

  // the host's own architecture unless the test names another
  const createTestImage = async (name: string, arch?: GuestArch): Promise<ImageRecord> => {
    await Bun.write(`${dataDir}/images/${name}/rootfs.ext4`, 'rootfs');

    return createImage(db, {
      name,
      ref: `${name}:latest`,
      digest: `sha256:${name}`,
      sizeBytes: 6,
      ...(arch !== undefined && { arch }),
    });
  };

  // deferred after impd's own stop, so the running execs end before impd does
  if (guests !== null) {
    stack.defer(guests.stop);
  }

  return {
    findGuestFile: (impId: string, path: string) => {
      invariant(guests !== null, 'findGuestFile needs the guest option');

      return guests.findFile(impId, path);
    },
    startGuest: async (impName: string): Promise<TestGuest> => {
      invariant(guests !== null, 'startGuest needs the guest option');

      const imp = await client.imps.get({ name: impName });

      return guests.readGuest(imp.id);
    },

    // says what the registry holds
    stubImage: (ref: string, image: Readonly<{ digest: string }>): void => {
      invariant(registry !== null, 'stubImage needs hasStubRegistry');

      registry.stubImage(ref, image);
    },
    get config(): Config {
      return settings.config;
    },
    db,
    dataDir,
    fake,
    uffdHandler,
    tickers,
    taps,
    tapFailure,
    closedRulesetFailure,
    namespaceFailure,
    removedTaps,
    netnsBuilt,
    netnsPlans,
    netnsPresent,
    netnsRulesets,
    netnsRemoved,
    logs,
    rpcFailures,
    logRpcFailure: printRpcFailure,
    filesystemGrows,
    memoryLimits,
    nftScripts,
    flushed,
    flushedPairs,
    bundleInstalls,
    diskUsage,
    now: readClock,

    // the clock impd reads, schedules on and sleeps on
    clock: impdClock,
    advance: moveClock,
    setClock: (nowMs: number) => {
      invariant(options.frozenClockMs !== undefined, 'setClock needs a frozen clock');

      clock.frozenAt = nowMs;
      clock.offsetMs = 0;
    },
    createSystemDrive,
    createTestImage,

    // the identity a snapshot of the running impd records
    readIdentity: () => ({
      ...host.identity,
      subnet: settings.config.guestNetns === null ? formatSubnet(settings.config.subnet) : null,
    }),
    client,
    buildClient,

    // as a program outside the tests has it: a start, a sleep or a stop answers with its operation
    buildRawClient,
    uncheckedClient,
    get url(): string {
      return `http://127.0.0.1:${String(current.impd.app.server?.port)}`;
    },
    get impd(): SeededImpd {
      return buildImpdWithResolvedImages(current.impd);
    },
    get imps() {
      const imps = buildImpdWithResolvedImages(current.impd).imps;

      return { ...imps, ...buildThrowingCommands(imps) };
    },
    get governor() {
      return current.impd.governor;
    },
    get memory() {
      return current.impd.governed.memory;
    },
    get boots() {
      return current.impd.governed.boots;
    },
    get loads() {
      return current.impd.governed.loads;
    },
    get vms() {
      return current.impd.governed.vms;
    },
    get artifacts() {
      return current.impd.governed.artifacts;
    },
    get images() {
      return current.impd.images;
    },
    get broker() {
      return current.impd.broker;
    },
    get secrets() {
      return current.impd.secrets;
    },
    get egress() {
      return current.impd.egress;
    },
    get storage() {
      return current.impd.storage;
    },
    get diskBudget() {
      return current.impd.diskBudget;
    },
    get tokens() {
      return current.impd.tokens;
    },
    get revocations() {
      return current.impd.revocations;
    },
    get oauth() {
      return current.impd.oauth;
    },
    get moves() {
      return current.impd.moves;
    },

    // the old impd stops as a crash would leave it
    restartImpd: async (
      identity: HostIdentity = host.identity,
      changes: RestartChanges = {},
    ): Promise<SeededImpd> => {
      // first, so a hung call the stop releases parks instead of finishing
      const runner = fake.startGeneration();

      await stopCurrent();

      host.identity = identity;
      settings.env = { ...settings.env, ...changes.env };
      settings.config = buildTestConfig(settings.env);

      if (changes.ipv6 !== undefined) {
        settings.ipv6 = changes.ipv6;
      }

      current.impd = await startImpd(identity, runner);

      return buildImpdWithResolvedImages(current.impd);
    },
  };
}

export type TestImpd = Awaited<ReturnType<typeof startTestImpd>>;

function buildTestIdentity(dataDir: string, drive: string): HostIdentity {
  return {
    arch: 'x86_64',
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: 'test',
    guestKernel: 'k',
    systemDrive: drive,
    systemDrivePath: buildSystemDrivePath(dataDir, drive),
    cpuModel: 'Test CPU',
    cpuFlags: 'test-flags',
  };
}
