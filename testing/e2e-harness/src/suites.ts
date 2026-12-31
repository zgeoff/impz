import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { readHugePagePool } from '@impz/daemon/host/vm/backends/firecracker/read-huge-page-pool';
import { SEAWEEDFS_IMAGE, readBackupSuiteSettings, readLocalBackupSettings } from './backup-drill';
import { buildHugePageSettings, checkHostHasHugePagePool } from './build-huge-page-settings';
import { config } from './config';
import { E2E_IMAGES } from './e2e-images';
import { REPO_ROOT, SUITES_DIR } from './instance';
import type { DevInstance } from './instance';
import { checkHostRunsKsm } from './is-ksm-supported';
import { buildMoveSettings, readMoveOptions } from './move-hosts';
import type { HostBFixtureName } from './move-hosts';
import { buildRegistryPlan, buildRegistrySettings } from './registry-plan';
import { buildRouteOrigin } from './run-sign-in';

export type FixtureImage =
  | 'base'
  | 'e2e-tiny'
  | 'e2e-bare'
  | 'e2e-ws'
  | 'e2e-git'
  | 'e2e-ra'
  | 'e2e-busybox';

export interface Suite {
  readonly name: string;

  readonly prefix: string;
  readonly images: readonly FixtureImage[];

  // the Docker images a journey starts on the runner, pulled before the first journey so a cold
  // pull never runs inside a test's time limit
  readonly hostImages?: readonly string[];

  readonly journeys?: readonly string[];

  readonly settings?: (target: Readonly<DevInstance>) => Readonly<Record<string, string>> | null;

  readonly fixtures?: readonly HostBFixtureName[];

  // the time a ZFS suite adds to its CI shard, which splits the ZFS lane into shards: the suite's
  // own time, and the build of any image no other suite in the lane needs
  readonly seconds?: number;
}

// Cloudflare's second resolver address: the egress suite lists it as a host address, and reaches
// its first, 1.1.1.1, as the control.
export const LISTED_HOST_ADDRESS = '1.0.0.1';

// The order is the acceptance numbering (results.json `section1` is
// lifecycle), and restart runs after scale so it re-adopts a full house.
export const SUITES: readonly Suite[] = [
  {
    name: 'lifecycle',
    prefix: 'e2e-life-',
    images: [],
    journeys: ['lifecycle', 'vm-driver'],
  },
  { name: 'docker', prefix: 'e2e-dock-', images: ['base'] },
  {
    name: 'images',
    prefix: 'e2e-img-',
    images: ['base'],
    journeys: ['images-build', 'images-refusals', 'images-isolation', 'long-call-idle'],
  },

  {
    name: 'registry',
    prefix: 'e2e-reg-',
    images: [],
    journeys: ['registry-moved-tag', 'registry-copy-from', 'registry-multi-platform'],

    // pulled in setup, so no journey's timer runs through a pull and its retries
    hostImages: [E2E_IMAGES.busybox],

    // A builder may not reach a private address, so impd opens this one registry to it.
    settings: (target) =>
      buildRegistrySettings(buildRegistryPlan(target, config.registryName, REPO_ROOT)),
  },
  { name: 'checkpoints', prefix: 'e2e-cp-', images: ['e2e-tiny', 'e2e-git'] },
  { name: 'disks', prefix: 'e2e-disk-', images: ['e2e-tiny'] },
  {
    name: 'sleep',
    prefix: 'e2e-slp-',
    images: ['e2e-bare', 'e2e-ws'],
    journeys: ['sleep-memory', 'sleep-websocket'],

    // Its journeys wait out the idle timeout again and again, so a short one cuts the suite.
    settings: () => ({ IMP_IDLE_TIMEOUT_S: '5' }),
  },
  {
    name: 'scale',
    prefix: 'e2e-scale-',
    images: ['e2e-tiny'],

    // Long enough that only the governor sleeps imps, or the budget never fills.
    settings: () => ({ IMP_IDLE_TIMEOUT_S: '600' }),
  },
  {
    name: 'restart',
    prefix: 'e2e-rs-',
    images: ['e2e-tiny', 'e2e-bare'],
    journeys: ['restart', 'restart-removal'],
  },
  {
    name: 'tailscale',
    prefix: 'e2e-ts-',
    images: ['e2e-tiny'],
    journeys: ['tailscale-reach', 'tailscale-identities'],

    // impd reads this rule at start, and the reboot keeps the node.
    settings: () => ({
      IMP_TAILNET_IDENTITIES: JSON.stringify([{ match: '*', scope: 'read' }]),
    }),
  },
  { name: 'mcp', prefix: 'e2e-mcp-', images: ['e2e-tiny'] },
  {
    name: 'mcp-oauth',
    prefix: 'e2e-oa-',
    images: ['e2e-tiny'],
    settings: (target) => ({ IMP_MCP_PUBLIC_URL: buildRouteOrigin(target) }),
  },
  { name: 'sessions', prefix: 'e2e-ses-', images: ['e2e-bare'] },
  { name: 'session-logs', prefix: 'e2e-slog-', images: ['e2e-bare'] },
  { name: 'services', prefix: 'e2e-svc-', images: ['e2e-bare'] },
  { name: 'ssh', prefix: 'e2e-ssh-', images: ['e2e-tiny'], journeys: ['ssh', 'ssh-wake'] },
  { name: 'ssh-agent', prefix: 'e2e-ssha-', images: ['e2e-git'] },
  {
    name: 'reverse',
    prefix: 'e2e-rev-',
    images: ['e2e-git'],
    journeys: ['reverse', 'forward-contract'],
  },
  { name: 'proxy-wake', prefix: 'e2e-pxw-', images: ['e2e-tiny'] },
  { name: 'cp', prefix: 'e2e-copy-', images: ['e2e-git'] },
  {
    name: 'connectors',
    prefix: 'e2e-conn-',
    images: ['base'],
    journeys: ['connectors-github', 'connectors-custom'],
  },
  {
    name: 'identity',
    prefix: 'e2e-id-',
    images: ['base'],

    // Without an issuer impd runs the broker with identity off.
    settings: () => ({ IMP_IDENTITY_ISSUER: 'e2e-host' }),
  },
  { name: 'dashboard', prefix: 'e2e-dash-', images: ['e2e-tiny'] },
  { name: 'https', prefix: 'e2e-tls-', images: ['e2e-tiny'] },
  { name: 'tokens', prefix: 'e2e-tok-', images: ['e2e-tiny'] },
  {
    name: 'egress',
    prefix: 'e2e-eg-',
    images: ['e2e-tiny'],
    journeys: ['egress-box', 'egress-public'],

    // A public address that impd refuses only because the list holds it, as it holds a host's own.
    settings: () => ({ IMP_HOST_ADDRESSES: `${LISTED_HOST_ADDRESS}/32` }),
  },
  {
    name: 'ipv6',
    prefix: 'e2e-v6-',
    images: ['e2e-tiny', 'e2e-ra'],
    journeys: [
      'ipv6-nat66',
      'ipv6-policy',
      'ipv6-isolation',
      'ipv6-spoof',
      'ipv6-router-advert',
      'ipv6-routed',
    ],
  },
  { name: 'networks', prefix: 'e2e-net-', images: ['e2e-tiny'] },
  { name: 'cpu', prefix: 'e2e-cpu-', images: ['e2e-tiny'] },
  {
    name: 'guest-link',
    prefix: 'e2e-gl-',
    images: ['e2e-tiny'],
  },
  { name: 'templates', prefix: 'e2e-tpl-', images: ['e2e-git'] },
  { name: 'boot-templates', prefix: 'e2e-bt-', images: ['e2e-ws'] },
  {
    name: 'inner',
    prefix: 'e2e-in-',
    images: ['e2e-tiny'],
    journeys: ['inner-isolation', 'inner-restart', 'inner-agent', 'inner-wipe', 'inner-files'],
  },

  {
    name: 'socket',
    prefix: 'e2e-sock-',
    images: [],
    journeys: ['socket-none'],
  },

  // The Podman proof runs it beside socket, on a dev container that podman runs.
  { name: 'podman', prefix: 'e2e-podman-', images: [], journeys: ['podman-build'] },

  {
    name: 'moves',
    prefix: 'e2e-mv-',
    images: ['e2e-tiny', 'base'],
    journeys: [
      'moves-backend',
      'moves-cold',
      'moves-leases',
      'moves-warm-open',
      'moves-warm-box',
      'moves-warm-pair',
    ],
    fixtures: ['host-b'],
    settings: (target) => buildMoveSettings(readMoveOptions('host-b'), target.portOffset),

    // 83 s of journeys and 57 s for the base image, which only this lane suite builds
    seconds: 140,
  },

  // A move over a set: both hosts take the setting, and each trusts the other with its address.
  {
    name: 'moves-sets',
    prefix: 'e2e-mvs-',
    images: ['e2e-busybox'],
    journeys: ['moves-sets'],
    fixtures: ['host-b-sets'],
    settings: (target) => buildMoveSettings(readMoveOptions('host-b-sets'), target.portOffset),

    // three moves of a 4 GiB disk took 63 s on the ZFS lane, then a warm move; the kill journeys
    // write 768 MiB and the abort journey 1.5 GiB into a 4 GiB disk, and cut a move mid-fetch; one
    // more moves two checkpoints and boots each on the target
    seconds: 260,
  },
  {
    name: 'moves-tailnet',
    prefix: 'e2e-mvt-',
    images: ['e2e-tiny'],
    journeys: ['moves-tailnet-peer'],
    fixtures: ['host-b-tailnet'],
    settings: (target) => buildMoveSettings(readMoveOptions('host-b-tailnet'), target.portOffset),
  },

  // Per-imp names need Tailscale itself, so the suite joins it only with
  // IMP_E2E_TAILNET_NAMES=1, and skips without it.
  {
    name: 'tailnet-names',
    prefix: 'e2e-tsn-',
    images: ['e2e-tiny'],
    journeys: ['tailscale-names', 'moves-tailnet-names'],
    fixtures: process.env['IMP_E2E_TAILNET_NAMES'] === '1' ? ['host-b-tailnet-names'] : [],
    settings: (target) =>
      process.env['IMP_E2E_TAILNET_NAMES'] === '1'
        ? buildMoveSettings(readMoveOptions('host-b-tailnet-names'), target.portOffset)
        : null,
  },

  {
    name: 'chaos',
    prefix: 'e2e-chaos-',
    images: ['e2e-bare'],
    journeys: ['chaos', 'chaos-watchdog'],
  },

  {
    name: 'jail',
    prefix: 'e2e-jail-',
    images: ['e2e-bare'],
    journeys: ['jail', 'jail-rollback', 'jail-oom', 'jail-remove'],
  },

  // A fork of a running imp takes its memory, which needs the jail and the namespaces the
  // instance runs with by default.
  {
    name: 'memory-forks',
    prefix: 'e2e-mf-',
    images: ['e2e-bare'],
    journeys: ['memory-forks'],
  },
  {
    name: 'admission',
    prefix: 'e2e-admit-',
    images: ['e2e-tiny'],
    settings: () => buildAdmissionSettings(readHugePagePool()?.totalMib ?? 0),
  },
  {
    name: 'memory',
    prefix: 'e2e-mem-',
    images: ['e2e-tiny'],

    // Its journey waits out one shrink, which impd starts after a minute by default.
    settings: () => ({ IMP_MEMORY_SHRINK_AFTER_S: '10' }),
  },

  // Skips unless KSM runs on this host, as CI turns it on: elsewhere impd cannot
  // start with IMP_KSM, so the run's settings stay.
  {
    name: 'ksm',
    prefix: 'e2e-ksm-',
    images: ['e2e-tiny'],
    settings: () => buildKsmSettings(checkHostRunsKsm()),
  },

  // Skips unless the host reserved a pool of huge pages, as CI does on one runner.
  {
    name: 'huge-pages',
    prefix: 'e2e-hp-',
    images: ['e2e-tiny'],
    settings: () => buildHugePageSettings(checkHostHasHugePagePool()),
  },

  // Last, because they reboot the instance with backups on, then off again.
  {
    name: 'backups-asleep',
    prefix: 'e2e-bka-',
    images: ['e2e-tiny'],
    settings: readLocalBackupSettings,
  },

  // Each test starts the S3 server afresh for an empty repository, which impd backs up to with no reboot.
  {
    name: 'backups',
    prefix: 'e2e-bk-',
    images: ['e2e-tiny'],
    hostImages: [SEAWEEDFS_IMAGE],
    settings: readBackupSuiteSettings,
    seconds: 205,
  },
  {
    name: 'backups-repo',
    prefix: 'e2e-bkr-',
    images: ['e2e-tiny'],
    hostImages: [SEAWEEDFS_IMAGE],
    settings: readBackupSuiteSettings,
    seconds: 113,
  },
];

// One list per CI runner, split by the times in .cache/e2e/results.json so the jobs end together;
// group 1 builds four fixture images and group 2 runs the host tests, so they hold less work.
export const FAST_GROUPS: readonly (readonly string[])[] = [
  [
    'lifecycle',
    'registry',
    'checkpoints',
    'disks',
    'restart',
    'sessions',
    'session-logs',
    'services',
    'ssh',
    'ssh-agent',
    'dashboard',
    'https',
    'templates',
    'boot-templates',
    'socket',
  ],
  ['sleep', 'reverse', 'cp', 'jail', 'memory-forks', 'huge-pages'],
  [
    'mcp',
    'mcp-oauth',
    'proxy-wake',
    'connectors',
    'identity',
    'tokens',
    'inner',
    'admission',
    'memory',
    'ksm',
  ],

  // Its one fixture image keeps the first upload of backups-asleep small.
  ['tailscale', 'egress', 'cpu', 'guest-link', 'moves-tailnet', 'backups-asleep'],
];

export const SUITE_SETS: Readonly<Record<string, readonly string[]>> = {
  acceptance: SUITES.map((suite) => suite.name),
  fast: SUITES.map((suite) => suite.name).filter((name) =>
    FAST_GROUPS.some((group) => group.includes(name)),
  ),
};

export const HOST_TESTS_GROUP = 2;

export function listJourneys(suite: Readonly<Suite>): readonly string[] {
  return suite.journeys ?? [suite.name];
}

export function collectHostImages(names: readonly string[]): readonly string[] {
  const images = SUITES.filter((suite) => names.includes(suite.name)).flatMap(
    (suite) => suite.hostImages ?? [],
  );

  return [...new Set(images)];
}

export function getSuitePrefix(name: string): string {
  const suite = SUITES.find((candidate) => candidate.name === name);

  if (suite === undefined) {
    throw new Error(`no suite named ${name}`);
  }

  return suite.prefix;
}

export function readSuiteSettings(
  name: string,
  target: Readonly<DevInstance>,
): Readonly<Record<string, string>> | null {
  const suite = SUITES.find((candidate) => candidate.name === name);

  if (suite === undefined) {
    throw new Error(`no suite named ${name}`);
  }

  return suite.settings?.(target) ?? null;
}

export function buildJourneyEnv(
  settings: Readonly<Record<string, string>> | null,
): Readonly<Record<string, string>> {
  const idleTimeoutS = settings?.['IMP_IDLE_TIMEOUT_S'];

  return idleTimeoutS === undefined ? {} : { E2E_IDLE_TIMEOUT_S: idleTimeoutS };
}

export function buildAdmissionSettings(poolMib: number): Readonly<Record<string, string>> {
  // The governor subtracts reserved pages even when our guests use ordinary pages.
  return {
    IMP_RAM_BUDGET_MIB: String(512 + poolMib),
    IMP_HUGE_PAGES: 'off',
    IMP_BOOT_RESERVE_PERCENT: '100',
    IMP_BOOT_TEMPLATES: 'false',
    IMP_IDLE_TIMEOUT_S: '600',
  };
}

export function buildKsmSettings(isKsmRunning: boolean): Readonly<Record<string, string>> | null {
  if (!isKsmRunning) {
    return null;
  }

  return {
    IMP_KSM: '1',
    IMP_RAM_BUDGET_MIB: '512',
    IMP_BOOT_RESERVE_PERCENT: '20',
    IMP_IDLE_TIMEOUT_S: '600',
  };
}

// the e2e lane's limit on one journey test, as zgeoff/max-test-timeout declares it
export const JOURNEY_TIMEOUT_MS = 60_000;

// The root bunfig skips the e2e folder; a ./ path runs one file anyway, where a bare path is a name
// filter.
export function buildJourneyArgv(bunPath: string, journey: string): readonly string[] {
  return [
    bunPath,
    'test',
    `--config=${relative(REPO_ROOT, join(SUITES_DIR, 'bunfig.toml'))}`,
    '--bail',
    '--timeout',
    String(JOURNEY_TIMEOUT_MS),
    `./${relative(REPO_ROOT, join(SUITES_DIR, getJourneyFile(journey)))}`,
  ];
}

function getJourneyFile(journey: string): string {
  const file = JOURNEY_FILES.get(journey);

  if (file === undefined) {
    throw new Error(`no journey file for ${journey} in ${SUITES_DIR}`);
  }

  return file;
}

// A journey's file is <prefix>-<journey>.test.ts, where the prefix says what kind of end-to-end
// check it is. A file with the .zfs lane suffix belongs to the ZFS lane, which
// scripts/zfs-host-test.sh runs on a real pool, and a suite of such journeys runs nowhere else.
const JOURNEY_FILE_PATTERN =
  /^(?:start|stop|recover|cli|build|runtime|enforce|compat|journey)-(?<journey>.+?)(?:\.zfs)?\.test\.ts$/u;

const JOURNEY_FILES: ReadonlyMap<string, string> = new Map(
  readdirSync(SUITES_DIR).flatMap((file) => {
    const journey = JOURNEY_FILE_PATTERN.exec(file)?.groups?.['journey'];

    return journey === undefined ? [] : [[journey, file] as const];
  }),
);

const ZFS_JOURNEYS: ReadonlySet<string> = new Set(
  [...JOURNEY_FILES].flatMap(([journey, file]) => (file.endsWith('.zfs.test.ts') ? [journey] : [])),
);

export function listZfsSuites(): readonly Suite[] {
  return SUITES.filter((suite) =>
    listJourneys(suite).every((journey) => ZFS_JOURNEYS.has(journey)),
  );
}

interface ZfsShard {
  seconds: number;
  readonly suites: string[];
}

// Longest first into the shard that holds the least time, so a long suite never shares a shard
// with the other long ones.
export function pickZfsShard(index: number, count: number): readonly string[] {
  const shards = Array.from({ length: count }, (): ZfsShard => ({ seconds: 0, suites: [] }));

  const suites = listZfsSuites().toSorted(
    (first, second) => (second.seconds ?? 0) - (first.seconds ?? 0),
  );

  for (const suite of suites) {
    const shard = shards.reduce((least, candidate) =>
      candidate.seconds < least.seconds ? candidate : least,
    );

    shard.seconds += suite.seconds ?? 0;

    shard.suites.push(suite.name);
  }

  return shards[index - 1]?.suites ?? [];
}
