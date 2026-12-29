import { join } from 'node:path';
import { IdentityIssuerSchema, ImpPatternSchema } from '@impz/api';
import * as z from 'zod';
import { buildRangeMatcher } from './host-net/net/build-range-matcher';
import { checkNetnsSettings } from './host-net/net/check-netns-settings';
import { formatCidr6 } from './host-net/net/derive-guest-ip6';
import {
  countSlots,
  formatCidr4,
  isTailnetOverlap,
  parseSubnet,
} from './host-net/net/derive-slot-address';
import { parseIpv6Setting } from './host-net/net/ipv6-plan';
import { readNetnsInstance } from './host-net/net/read-netns-instance';
import { PublicMcpEnvSchema, parsePublicMcpConfig } from './identity/oauth/public-mcp-config';
import { ArtifactRegistrySchema } from './imp-ops/artifact-sets/artifact-registry-schema';
import { loadBackupConfig } from './imp-ops/backup/backup-config';
import { buildPeerRanges, parsePeerUrlAddress } from './imp-ops/moves/build-peer-ranges';
import {
  BUILD_IMAGE_PATTERN,
  DEFAULT_BUILD_IMAGE,
} from './imps/docker-contract/default-build-image';
import type { TestRegistryConfig } from './imps/imps-config';
import { isElasticPoolOn } from './is-elastic-pool-on';
import { checkPublicPorts } from './network/https/check-public-ports';
import { HttpsEnvSchema, listHttpsWarnings, readHttpsConfig } from './network/https/https-config';
import {
  TailnetNamesEnvSchema,
  parseTailnetNamesConfig,
} from './network/tailnet-names/tailnet-names-config';
import { parseImageEvictionConfig } from './parse-image-eviction-config';
import { readHostGuestArch } from './platform/arch/read-host-guest-arch';
import { parseTailnetRules } from './services/access/auth/parse-tailnet-rules';
import type { SurfaceConfig } from './surface/surface-config';
import { MAX_GROWTH_FACTOR } from './vm/runtime';
import type { KsmConfig, PriorityRam } from './vm/vm-config';

const PortSchema = z.coerce.number().pipe(z.int().min(1).max(65_535));

const HostTcpPortsSchema = z
  .string()
  .default('')
  .transform((value, ctx) => {
    const ports: number[] = [];
    const entries = value.trim() === '' ? [] : splitList(value);

    for (const entry of entries) {
      const port = /^\d+$/u.test(entry) ? Number(entry) : Number.NaN;

      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        ctx.addIssue({
          code: 'custom',
          message: `IMP_HOST_TCP_PORTS must list TCP ports from 1 to 65535, got ${JSON.stringify(entry)}`,
        });

        return z.NEVER;
      }

      if (ports.includes(port)) {
        ctx.addIssue({
          code: 'custom',
          message: `IMP_HOST_TCP_PORTS lists port ${String(port)} twice`,
        });

        return z.NEVER;
      }

      ports.push(port);
    }

    return ports;
  });

const CountSchema = z.coerce.number().pipe(z.int().positive());

// zero turns a budget off
const BudgetSchema = z.coerce.number().pipe(z.int().nonnegative());
const DnsServersSchema = z.array(z.ipv4()).min(1);
const PercentSchema = z.coerce.number().pipe(z.int().min(0).max(100));
const MarkSchema = z.coerce.number().pipe(z.int().min(1).max(99));

export const ImpDataDirSchema = z.string().default('/var/lib/imp');

const EnvSchema = z.object({
  IMP_DATA_DIR: ImpDataDirSchema,
  IMP_API_PORT: PortSchema.default(7070),
  IMP_PROXY_PORT: PortSchema.default(7080),
  IMP_PORT_BASE: PortSchema.default(20_000),
  IMP_SSH_PORT: z.coerce.number().pipe(z.int().min(0).max(65_535)).default(22),
  IMP_SSH_AUTHORIZED_KEYS: z.enum(['true', 'false']).default('true'),
  IMP_BROKER_PORT: PortSchema.default(7081),
  IMP_BROKER_TEST_UPSTREAMS: z.string().optional(),
  IMP_IDENTITY_ISSUER: IdentityIssuerSchema.optional(),
  IMP_EGRESS_DNS_PORT: PortSchema.default(7053),

  // TCP ports in imp-host's network namespace that imps reach, and nothing else does.
  // host/scripts/setup-net.sh opens them; impd listens on none of them.
  IMP_HOST_TCP_PORTS: HostTcpPortsSchema,
  IMP_EGRESS_DENY: z.string().default(''),

  // The unit and the NixOS module fill this at each start from `ip -o addr`, because the
  // Docker host's networks are invisible from impd's container.
  IMP_HOST_ADDRESSES: z.string().default(''),
  IMP_RAM_BUDGET_MIB: CountSchema.default(16_384),
  IMP_PRIORITY_RAM_MIB: CountSchema.optional(),
  IMP_PRIORITY_ORDINARY_RAM_MIB: z.coerce.number().pipe(z.int().nonnegative()).optional(),
  IMP_PRIORITY_IMPS: z.string().transform(splitList).pipe(z.array(ImpPatternSchema)).optional(),
  IMP_IDLE_TIMEOUT_S: CountSchema.default(60),
  IMP_IDLE_CPU_PERCENT: z.coerce.number().nonnegative().default(10),
  IMP_MEMORY_SHRINK_AFTER_S: CountSchema.default(60),
  IMP_MEMORY_SWAP_IN_MIB_PER_S: z.coerce.number().nonnegative().default(0.25),
  IMP_BOOT_RESERVE_PERCENT: CountSchema.pipe(z.int().max(100)).default(50),
  IMP_WAKE_RESERVE_MIB: CountSchema.default(256),
  IMP_SLEEP_MIN_GUEST_UPTIME_MS: z.coerce.number().pipe(z.int().nonnegative()).default(1500),
  IMP_BOOT_TEMPLATES: z.enum(['true', 'false']).default('true'),
  IMP_MEMORY_FORKS: z.enum(['true', 'false']).default('true'),
  IMP_WATCHDOG_TIMEOUT_S: CountSchema.default(60),
  IMP_WATCHDOG_ACTION: z.enum(['report', 'restart', 'snapshot']).default('report'),
  IMP_DEFAULT_VCPUS: CountSchema.default(2),
  IMP_DEFAULT_MEMORY_MIB: CountSchema.default(2048),
  IMP_DEFAULT_DISK_GIB: CountSchema.default(32),
  IMP_DISK_RESERVE_GIB: CountSchema.optional(),
  IMP_CHECKPOINT_MAX_COUNT: BudgetSchema.default(64),
  IMP_CHECKPOINT_MAX_BYTES: BudgetSchema.default(1024 ** 4),
  IMP_BUILD_CONTEXT_MAX_MIB: CountSchema.default(1024),
  IMP_BUILD_MEMORY_MIB: CountSchema.default(2048),
  IMP_BUILD_MAX_MEMORY_MIB: CountSchema.optional(),
  IMP_BUILD_DISK_GIB: CountSchema.default(20),
  IMP_BUILD_IMAGE_MAX_MIB: CountSchema.default(8192),
  IMP_BUILD_IMAGE_MAX_FILES: CountSchema.default(1_000_000),
  IMP_BUILD_IMAGE: z
    .string()
    .regex(BUILD_IMAGE_PATTERN, 'must name an image by digest, <ref>@sha256:<hex>')
    .default(DEFAULT_BUILD_IMAGE),
  IMP_BUILD_TEST_REGISTRY: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.\-]*:\d+$/v, 'must be <name>:<port>')
    .optional(),
  IMP_BUILD_TEST_REGISTRY_CA: z.string().optional(),
  IMP_IMAGE_EVICT_HIGH_PERCENT: MarkSchema.optional(),
  IMP_IMAGE_EVICT_LOW_PERCENT: MarkSchema.optional(),
  IMP_SESSION_LOG_MAX_MIB: CountSchema.default(16),
  IMP_SESSION_LOG_IMP_MAX_MIB: CountSchema.default(64),
  IMP_SESSION_LOG_IMP_MAX_LIVE: CountSchema.default(8),
  IMP_SESSION_LOG_MAX_AGE_DAYS: CountSchema.default(7),
  IMP_KSM: z.enum(['0', '1']).default('0'),
  IMP_KSM_EXEC: z.string().default('ksm-exec'),
  IMP_KSM_HEADROOM_PERCENT: z.string().default('100'),
  IMP_HUGE_PAGES: z.enum(['off', '2M']).default('off'),
  IMP_ELASTIC_TRANSPARENT_HUGE_PAGES: z.enum(['on', 'off']).default('on'),
  IMP_ELASTIC_POOL_PAGES: z.enum(['on', 'off']).default('off'),
  IMP_UFFD_HANDLER: z.string().default('uffd-handler'),
  IMP_WARM_CAP_MIB: CountSchema.default(2048),
  IMP_DNS: z.string().default('1.1.1.1,8.8.8.8').transform(splitList).pipe(DnsServersSchema),
  IMP_SUBNET: z.cidrv4().default('10.66.0.0/16'),
  IMP_SUBNET6: z.string().default('auto'),
  IMP_FIRECRACKER_BIN: z.string().default('firecracker'),
  IMP_GUEST_NETNS: z.enum(['true', 'false']).default('true'),
  IMP_JAILER: z.enum(['true', 'false']).default('true'),
  IMP_JAILER_BIN: z.string().default('jailer'),
  IMP_KERNEL: z.string().optional(),
  IMP_SYSTEM_DRIVE: z.string().optional(),
  IMP_DEFAULT_IMAGE: z.string().default('base'),
  IMP_STORAGE_BACKEND: z.enum(['xfs', 'zfs']).default('xfs'),
  IMP_ZFS_ROOT: z.string().optional(),
  IMP_ZFS_ALLOW_UIOMOVE_BUG: z.enum(['0', '1']).default('0'),
  TAILSCALE_AUTHKEY: z.string().optional(),
  IMP_TAILSCALE_NODE: z.literal('1').optional(),
  IMP_TAILSCALE_HOSTNAME: z.string().default('imp'),
  IMP_DASHBOARD_DIR: z.string().optional(),
  IMP_TAILNET_IDENTITIES: z.string().optional(),
  IMP_PEER_URL: z.url().optional(),
  IMP_ARTIFACT_REGISTRY: ArtifactRegistrySchema.optional(),
  IMP_MOVE_TEST_CIDR: z.cidrv4().optional(),
  IMP_MOVE_SETS: z.enum(['true', 'false']).default('true'),
  ...HttpsEnvSchema.shape,
  ...TailnetNamesEnvSchema.shape,
  ...PublicMcpEnvSchema.shape,
});

// A host port that is the broker's or the resolver's would give a guest that listener's rules.
function refineHostTcpPorts(
  parsed: Pick<
    z.output<typeof EnvSchema>,
    'IMP_HOST_TCP_PORTS' | 'IMP_BROKER_PORT' | 'IMP_EGRESS_DNS_PORT'
  >,
  ctx: z.core.$RefinementCtx,
): void {
  for (const [name, port] of [
    ['IMP_BROKER_PORT', parsed.IMP_BROKER_PORT],
    ['IMP_EGRESS_DNS_PORT', parsed.IMP_EGRESS_DNS_PORT],
  ] as const) {
    if (parsed.IMP_HOST_TCP_PORTS.includes(port)) {
      ctx.addIssue({
        code: 'custom',
        message: `IMP_HOST_TCP_PORTS lists port ${String(port)}, which is ${name}`,
      });
    }
  }
}

const CheckedEnvSchema = EnvSchema.superRefine(refineHostTcpPorts);

// `impd --network-env` runs before the host joins the tailnet, so it parses only these
// settings: the rest may need the tailnet.
export const NetworkEnvSchema = EnvSchema.pick({
  IMP_SUBNET: true,
  IMP_BROKER_PORT: true,
  IMP_EGRESS_DNS_PORT: true,
  IMP_HOST_TCP_PORTS: true,
  IMP_GUEST_NETNS: true,
}).superRefine(refineHostTcpPorts);

export interface Config extends SurfaceConfig {
  readonly brokerTestUpstreams: string | null;
  readonly warnings: readonly string[];
}

// A host address keeps its prefix: the host's LAN (a global /64, a VPS's public subnet)
// is in none of imp-host's own netns's connected prefixes.
function parseCidrList(value: string): string[] {
  return splitList(value)
    .filter((entry) => entry !== '')
    .map((entry) => {
      const cidr = formatCidr4(entry) ?? formatCidr6(entry);

      if (cidr === null) {
        throw new Error(
          `IMP_EGRESS_DENY or IMP_HOST_ADDRESSES: ${entry} is not an IPv4 or IPv6 address or CIDR`,
        );
      }

      return cidr;
    });
}

function splitList(value: string): string[] {
  return value.split(',').map((item) => item.trim());
}

const isPrivate4 = buildRangeMatcher(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']);

// The peer URL is checked against the ranges a source sends to here, so a source never
// refuses it late.
function checkMoveSettings(
  testCidr: string | undefined,
  peerUrl: string | undefined,
  isE2e: boolean,
): void {
  if (testCidr !== undefined) {
    if (!isE2e) {
      throw new Error(
        'IMP_MOVE_TEST_CIDR opens moves off the tailnet, and only an e2e host may set it',
      );
    }

    const [address = '', prefix = ''] = testCidr.split('/');

    if (Number(prefix) < 16 || !isPrivate4(address)) {
      throw new Error(`IMP_MOVE_TEST_CIDR must be a private range of /16 or narrower: ${testCidr}`);
    }
  }

  if (peerUrl === undefined) {
    return;
  }

  const address = parsePeerUrlAddress(peerUrl);

  if (address === null) {
    throw new Error(`IMP_PEER_URL must name a literal address, not a name: ${peerUrl}`);
  }

  if (!buildPeerRanges(testCidr ?? null).isAllowed(address)) {
    throw new Error(
      `IMP_PEER_URL must name a tailnet address${isE2e ? ' or one in IMP_MOVE_TEST_CIDR' : ''}: ${peerUrl}`,
    );
  }
}

export function loadConfig(env: Readonly<Record<string, string | undefined>>): Config {
  // an empty variable (`TAILSCALE_AUTHKEY=` in an env file) means unset
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const parsed = CheckedEnvSchema.parse(present);
  const subnet = parseSubnet(parsed.IMP_SUBNET);
  const lastPort = parsed.IMP_PORT_BASE + countSlots(subnet) - 1;

  if (lastPort > 65_535) {
    throw new Error(
      `IMP_PORT_BASE ${String(parsed.IMP_PORT_BASE)} leaves no port for every slot of ${parsed.IMP_SUBNET}`,
    );
  }

  if (isTailnetOverlap(subnet)) {
    throw new Error(`IMP_SUBNET ${parsed.IMP_SUBNET} overlaps Tailscale's 100.64.0.0/10`);
  }

  if (parsed.IMP_GUEST_NETNS === 'true') {
    checkNetnsSettings(parsed, subnet);
  }

  for (const [name, port] of [
    ['IMP_API_PORT', parsed.IMP_API_PORT],
    ['IMP_PROXY_PORT', parsed.IMP_PROXY_PORT],
  ] as const) {
    if (port >= parsed.IMP_PORT_BASE && port <= lastPort) {
      throw new Error(
        `${name} ${String(port)} falls in the imp ports ${String(parsed.IMP_PORT_BASE)}-${String(lastPort)}`,
      );
    }
  }

  if (parsed.IMP_STORAGE_BACKEND === 'zfs' && parsed.IMP_ZFS_ROOT === undefined) {
    throw new Error(
      'IMP_STORAGE_BACKEND=zfs needs IMP_ZFS_ROOT, the dataset mounted on IMP_DATA_DIR',
    );
  }

  const hostAddresses = [...new Set(parseCidrList(parsed.IMP_HOST_ADDRESSES))];
  const isTailnetNode = parsed.TAILSCALE_AUTHKEY !== undefined || parsed.IMP_TAILSCALE_NODE === '1';
  const https = readHttpsConfig(parsed);

  if (https !== null && https.public !== null) {
    checkPublicPorts(
      https.public,
      [
        ['IMP_API_PORT', parsed.IMP_API_PORT],
        ['IMP_PROXY_PORT', parsed.IMP_PROXY_PORT],
        ['IMP_BROKER_PORT', parsed.IMP_BROKER_PORT],
        ['IMP_EGRESS_DNS_PORT', parsed.IMP_EGRESS_DNS_PORT],
        ['IMP_SSH_PORT', parsed.IMP_SSH_PORT],
        ['IMP_HTTPS_PORT', https.httpsPort],
        ['IMP_HTTP_PORT', https.httpPort],
      ],
      [parsed.IMP_PORT_BASE, lastPort],
    );
  }

  const takenPorts: (readonly [string, number])[] = [
    ['IMP_API_PORT', parsed.IMP_API_PORT],
    ['IMP_PROXY_PORT', parsed.IMP_PROXY_PORT],
    ['IMP_BROKER_PORT', parsed.IMP_BROKER_PORT],
    ['IMP_EGRESS_DNS_PORT', parsed.IMP_EGRESS_DNS_PORT],
    ['IMP_SSH_PORT', parsed.IMP_SSH_PORT],
  ];

  if (https !== null) {
    takenPorts.push(['IMP_HTTPS_PORT', https.httpsPort], ['IMP_HTTP_PORT', https.httpPort]);

    if (https.public !== null) {
      takenPorts.push(
        ['IMP_PUBLIC_HTTPS_PORT', https.public.httpsPort],
        ['IMP_PUBLIC_HTTP_PORT', https.public.httpPort],
      );
    }
  }

  const publicMcp = parsePublicMcpConfig(parsed, takenPorts, [parsed.IMP_PORT_BASE, lastPort]);

  checkMoveSettings(parsed.IMP_MOVE_TEST_CIDR, parsed.IMP_PEER_URL, parsed.IMP_E2E === '1');

  return {
    dataDir: parsed.IMP_DATA_DIR,
    apiPort: parsed.IMP_API_PORT,
    proxyPort: parsed.IMP_PROXY_PORT,
    portBase: parsed.IMP_PORT_BASE,
    sshPort: parsed.IMP_SSH_PORT === 0 ? null : parsed.IMP_SSH_PORT,
    sshAuthorizedKeys: parsed.IMP_SSH_AUTHORIZED_KEYS === 'true',
    brokerPort: parsed.IMP_BROKER_PORT,
    egressDnsPort: parsed.IMP_EGRESS_DNS_PORT,
    hostTcpPorts: parsed.IMP_HOST_TCP_PORTS,
    egressDeny: [
      ...new Set([
        ...parseCidrList(parsed.IMP_EGRESS_DENY),
        ...hostAddresses,
        ...parseCidrList(https?.public?.ip ?? ''),
      ]),
    ],
    hostAddresses,
    brokerTestUpstreams: parsed.IMP_BROKER_TEST_UPSTREAMS ?? null,
    identityIssuer: parsed.IMP_IDENTITY_ISSUER ?? null,
    ramBudgetMib: parsed.IMP_RAM_BUDGET_MIB,
    priorityRam: parsePriorityRam(parsed),
    idleTimeoutS: parsed.IMP_IDLE_TIMEOUT_S,
    idleCpuPercent: parsed.IMP_IDLE_CPU_PERCENT,
    memoryShrinkAfterMs: parsed.IMP_MEMORY_SHRINK_AFTER_S * 1000,
    memorySwapInMibPerS: parsed.IMP_MEMORY_SWAP_IN_MIB_PER_S,
    bootReservePercent: parsed.IMP_BOOT_RESERVE_PERCENT,
    wakeReserveMib: parsed.IMP_WAKE_RESERVE_MIB,
    sleepMinGuestUptimeMs: parsed.IMP_SLEEP_MIN_GUEST_UPTIME_MS,
    bootTemplates: parsed.IMP_BOOT_TEMPLATES === 'true',
    memoryForks: parsed.IMP_MEMORY_FORKS === 'true',
    watchdogTimeoutS: parsed.IMP_WATCHDOG_TIMEOUT_S,
    watchdogAction: parsed.IMP_WATCHDOG_ACTION,
    defaultVcpus: parsed.IMP_DEFAULT_VCPUS,
    defaultMemoryMib: parsed.IMP_DEFAULT_MEMORY_MIB,
    defaultDiskBytes: parsed.IMP_DEFAULT_DISK_GIB * 1024 ** 3,
    diskReserveBytes:
      parsed.IMP_DISK_RESERVE_GIB === undefined ? null : parsed.IMP_DISK_RESERVE_GIB * 1024 ** 3,
    checkpointMaxCount: parsed.IMP_CHECKPOINT_MAX_COUNT,
    checkpointMaxBytes: parsed.IMP_CHECKPOINT_MAX_BYTES,
    buildContextMaxBytes: parsed.IMP_BUILD_CONTEXT_MAX_MIB * 1024 ** 2,
    build: {
      memoryMib: parsed.IMP_BUILD_MEMORY_MIB,
      maxMemoryMib: parseBuildMaxMemoryMib(parsed),
      diskBytes: parsed.IMP_BUILD_DISK_GIB * 1024 ** 3,
      imageMaxBytes: parsed.IMP_BUILD_IMAGE_MAX_MIB * 1024 ** 2,
      imageMaxFiles: parsed.IMP_BUILD_IMAGE_MAX_FILES,
      image: parsed.IMP_BUILD_IMAGE,
      testRegistry: parseTestRegistry(parsed),
    },
    imageEviction: parseImageEvictionConfig(
      parsed.IMP_IMAGE_EVICT_HIGH_PERCENT,
      parsed.IMP_IMAGE_EVICT_LOW_PERCENT,
    ),
    sessionLog: {
      generationMaxBytes: parsed.IMP_SESSION_LOG_MAX_MIB * 1024 ** 2,
      impMaxBytes: parsed.IMP_SESSION_LOG_IMP_MAX_MIB * 1024 ** 2,
      impMaxLive: parsed.IMP_SESSION_LOG_IMP_MAX_LIVE,
      maxAgeMs: parsed.IMP_SESSION_LOG_MAX_AGE_DAYS * 86_400_000,
    },
    dns: parsed.IMP_DNS,
    subnet,
    ipv6: parseIpv6Setting(parsed.IMP_SUBNET6),
    guestNetns: parsed.IMP_GUEST_NETNS === 'true' ? { instance: readNetnsInstance() } : null,
    guestArch: readHostGuestArch(),
    firecrackerBin: parsed.IMP_FIRECRACKER_BIN,
    jailerBin: parsed.IMP_JAILER === 'true' ? parsed.IMP_JAILER_BIN : null,
    jailDir: join(parsed.IMP_DATA_DIR, 'jail'),
    ksm: parseKsmConfig(parsed),
    hugePages:
      parsed.IMP_HUGE_PAGES === '2M'
        ? { handlerBin: parsed.IMP_UFFD_HANDLER, warmCapMib: parsed.IMP_WARM_CAP_MIB }
        : null,
    isElasticTransparentHugePages: parsed.IMP_ELASTIC_TRANSPARENT_HUGE_PAGES === 'on',
    isElasticPoolPages: isElasticPoolOn(parsed),
    kernelPath: join(parsed.IMP_DATA_DIR, 'system', 'vmlinux'),
    kernelSource: parsed.IMP_KERNEL ?? null,
    systemDriveSource:
      parsed.IMP_SYSTEM_DRIVE ?? join(parsed.IMP_DATA_DIR, 'system', 'imp-system.squashfs'),
    defaultImage: parsed.IMP_DEFAULT_IMAGE,
    storageBackend: parsed.IMP_STORAGE_BACKEND,
    zfsRoot: parsed.IMP_ZFS_ROOT ?? null,
    isUiomoveBugAllowed: parsed.IMP_ZFS_ALLOW_UIOMOVE_BUG === '1',
    tailscaleEnabled: isTailnetNode,
    tailscaleHostname: parsed.IMP_TAILSCALE_HOSTNAME,
    tailnetRules: parseTailnetRules(parsed.IMP_TAILNET_IDENTITIES),
    dashboardDir: parsed.IMP_DASHBOARD_DIR ?? null,
    backup: loadBackupConfig(present),
    https,
    publicMcp,
    tailnetNames: parseTailnetNamesConfig(parsed, parsed.IMP_DATA_DIR, isTailnetNode),
    artifactRegistry: parsed.IMP_ARTIFACT_REGISTRY ?? null,
    moves: {
      peerUrl: parsed.IMP_PEER_URL ?? null,
      testCidr: parsed.IMP_MOVE_TEST_CIDR ?? null,
      sets: parsed.IMP_MOVE_SETS === 'true',
    },
    warnings: listHttpsWarnings(parsed),
  };
}

function parsePriorityRam(parsed: z.infer<typeof EnvSchema>): PriorityRam | null {
  const mib = parsed.IMP_PRIORITY_RAM_MIB;
  const patterns = parsed.IMP_PRIORITY_IMPS;
  const ordinaryMib = parsed.IMP_PRIORITY_ORDINARY_RAM_MIB;

  if (mib === undefined && patterns === undefined) {
    if (ordinaryMib !== undefined) {
      throw new Error(
        'IMP_PRIORITY_ORDINARY_RAM_MIB needs IMP_PRIORITY_RAM_MIB and IMP_PRIORITY_IMPS',
      );
    }

    return null;
  }

  if (mib === undefined || patterns === undefined) {
    throw new Error('IMP_PRIORITY_RAM_MIB and IMP_PRIORITY_IMPS go together; set both or neither');
  }

  if (mib >= parsed.IMP_RAM_BUDGET_MIB) {
    throw new Error(
      `IMP_PRIORITY_RAM_MIB ${String(mib)} leaves no room for other imps in the ${String(parsed.IMP_RAM_BUDGET_MIB)} MiB IMP_RAM_BUDGET_MIB`,
    );
  }

  if (ordinaryMib !== undefined && ordinaryMib > mib) {
    throw new Error(
      `IMP_PRIORITY_ORDINARY_RAM_MIB ${String(ordinaryMib)} is more than the ${String(mib)} MiB IMP_PRIORITY_RAM_MIB`,
    );
  }

  return { mib, patterns, ...(ordinaryMib !== undefined && { ordinaryMib }) };
}

function parseBuildMaxMemoryMib(parsed: z.infer<typeof EnvSchema>): number | null {
  const memoryMib = parsed.IMP_BUILD_MEMORY_MIB;
  const maxMemoryMib = parsed.IMP_BUILD_MAX_MEMORY_MIB;

  if (maxMemoryMib === undefined) {
    return null;
  }

  if (maxMemoryMib <= memoryMib) {
    throw new Error(
      `IMP_BUILD_MAX_MEMORY_MIB ${String(maxMemoryMib)} is not above the ${String(memoryMib)} MiB IMP_BUILD_MEMORY_MIB`,
    );
  }

  if (maxMemoryMib > memoryMib * MAX_GROWTH_FACTOR) {
    throw new Error(
      `IMP_BUILD_MAX_MEMORY_MIB ${String(maxMemoryMib)} is more than ${String(MAX_GROWTH_FACTOR)} × the ${String(memoryMib)} MiB IMP_BUILD_MEMORY_MIB`,
    );
  }

  return maxMemoryMib;
}

function parseTestRegistry(parsed: z.infer<typeof EnvSchema>): TestRegistryConfig | null {
  const registry = parsed.IMP_BUILD_TEST_REGISTRY;
  const caPath = parsed.IMP_BUILD_TEST_REGISTRY_CA;

  if (registry === undefined && caPath === undefined) {
    return null;
  }

  if (parsed.IMP_E2E !== '1') {
    throw new Error(
      'IMP_BUILD_TEST_REGISTRY opens a private address to builders, and only an e2e host may set it',
    );
  }

  if (registry === undefined || caPath === undefined) {
    throw new Error(
      'IMP_BUILD_TEST_REGISTRY and IMP_BUILD_TEST_REGISTRY_CA go together; set both or neither',
    );
  }

  const colon = registry.lastIndexOf(':');
  const port = Number(registry.slice(colon + 1));

  if (port < 1 || port > 65_535) {
    throw new Error(`IMP_BUILD_TEST_REGISTRY has no valid port: ${registry}`);
  }

  return { name: registry.slice(0, colon), port, caPath };
}

function parseKsmConfig(
  parsed: Readonly<
    Pick<z.infer<typeof EnvSchema>, 'IMP_KSM' | 'IMP_KSM_EXEC' | 'IMP_KSM_HEADROOM_PERCENT'>
  >,
): KsmConfig | null {
  if (parsed.IMP_KSM === '0') {
    return null;
  }

  const headroom = PercentSchema.safeParse(parsed.IMP_KSM_HEADROOM_PERCENT);

  if (!headroom.success) {
    throw new Error(
      `IMP_KSM_HEADROOM_PERCENT ${parsed.IMP_KSM_HEADROOM_PERCENT} is not a whole number from 0 to 100`,
    );
  }

  return { execBin: parsed.IMP_KSM_EXEC, headroomPercent: headroom.data };
}
