import type { OperationIdSource } from '@impz/durable';
import type { BackgroundWork, Clock } from '@zgeoff/std';
import type { Repeat } from '../api/run-image-op';
import type { DiskOperations } from '../core/drivers/disk/types';
import type { AgentDial } from '../core/drivers/vm/types';
import type { StartPart } from '../core/life/hooks/types';
import type { StopPart } from '../core/life/stop/types';
import type { ExtraTablePart } from '../core/tables/open-table-core';
import type { ClaimsSpec } from '../core/write-imp/claim';
import type { NftablesDeps } from '../drivers/enforcement/create-nftables-driver';
import type { BrokerDeps } from '../features/credential-broker/broker-service';
import type { LogStore } from '../features/sessions/types';
import type { Ipv6Plan } from '../host-net/net/ipv6-plan';
import type { NetnsDevices } from '../host-net/net/netns-devices';
import type { ReachBoundaries } from '../host-net/net/reach-policy';
import type { TapDevices } from '../host-net/net/tap-devices';
import type { ImpService, ImpServiceDeps } from '../imps/imps/imp-service';
import type { ImpDatabase, OpenImpDatabase } from '../platform/db/open-database';
import type {
  CommandRunner,
  StreamRunner,
  StreamedRunner,
} from '../platform/process/command-runner';
import type { StartTimer } from '../platform/process/start-timer';
import type { TickerTimer } from '../platform/process/ticker';
import type { SpawnProcess, SpawnProcessSync } from '../platform/process/types';
import type { TestRegistryBoundaries } from '../resolve-test-registry';
import type { TailnetPeer } from '../services/access/auth/create-tailnet-identities';
import type { TailscaleStatus } from '../services/access/auth/tailscale-status';
import type { EgressDeps } from '../services/network-policy/egress-service';
import type { ExecBackend } from '../services/programs/types';
import type { AppDeps } from '../surface/create-app';
import type { CpuCgroups } from '../vm/backends/firecracker/cpu-cgroups';
import type { VmRunner } from '../vm/backends/firecracker/vm-runner';
import type { HostResources } from '../vm/host/host-resources';
import type { HostIdentity } from '../vm/sleep/vm-identity';
import type { SystemFiles } from '../vm/storage/setup-system-files';
import type { StorageBackend } from '../vm/storage/storage-backend';
import type { ImageServiceDeps } from './create-image-service';
import type { SecretsAndGrantsDeps } from './create-parts';
import type { ImpdStartupStep } from './impd-startup-steps';
import type { ImpdShutdown } from './types';

type BrokerBoundaries = Partial<
  Pick<BrokerDeps, 'installBundle' | 'fetch' | 'now' | 'resolveTunnelTarget' | 'dialTunnel'> &
    Pick<SecretsAndGrantsDeps, 'oauthFetch'>
>;

type EgressBoundaries = Partial<
  NftablesDeps & Pick<EgressDeps, 'forward' | 'resolveExact' | 'now' | 'repeat'>
>;

export type ImpBoundaries = Partial<
  Pick<
    ImpServiceDeps,
    | 'probeUffdDevice'
    | 'probeTransparentHugePages'
    | 'growFilesystem'
    | 'sleep'
    | 'sleepTiming'
    | 'execStartTimer'
    | 'kernelOops'
    | 'readNetBytes'
  > &
    Pick<LogStore, 'createLog'>
>;

interface MoveBoundaries {
  // answers a call of this host in place of the network
  readonly fetch?: (request: Request) => Promise<Response>;

  // starts the deadline of a call, which is a real timer unless a test fires it
  readonly startTimer?: StartTimer;

  // How long a retry really waits for the delay it names, which is the delay itself unless a test
  // shortens it. A deadline reads the clock, never this wait.
  readonly pickWaitMs?: (delayMs: number) => number;
  readonly readTapMac?: (tap: string) => string | null;
  readonly readNetnsTapMac?: (netns: string, tap: string) => Promise<string | null>;
}

export interface ImpdDeps {
  readonly db: ImpDatabase;
  readonly openDatabase: OpenImpDatabase;
  readonly rootToken: string;
  readonly disk: DiskOperations;
  readonly storage: StorageBackend;
  readonly systemFiles: SystemFiles;
  readonly logRpcFailure?: AppDeps['logRpcFailure'];
  readonly clock: Clock;

  // owns the work that nothing awaits, which impd waits for before it closes the database
  readonly background: Pick<BackgroundWork, 'run'>;

  // where the operation runner takes the ID of a new operation
  readonly operationIds: OperationIdSource;

  // Bun's fetch, which takes the `tls` and `unix` options that impd's HTTP calls pass
  readonly fetch: typeof fetch;
  readonly readDiskSpace?: StorageBackend['readUsage'];
  readonly resolveIpv6?: () => Promise<Ipv6Plan | null>;
  readonly readTailscale?: () => Promise<TailscaleStatus>;
  readonly whois?: (address: string) => Promise<TailnetPeer | null>;
  readonly cgroups?: CpuCgroups;

  // the host readings that a test replaces; the Linux readers answer for the rest
  readonly host?: Partial<HostResources>;
  readonly readIdentity?: (
    systemFiles: Readonly<SystemFiles>,
    ipv6Prefix: string | null,
  ) => HostIdentity;
  readonly vms?: VmRunner;

  // the subprocess powers, which start-impd takes from @impz/process-bun
  readonly runCommand: CommandRunner;
  readonly runStreamed: StreamedRunner;
  readonly createStreamRunner: () => StreamRunner;

  // Bun's spawn functions, which start impd's long-lived processes and its one-off probes
  readonly spawn: SpawnProcess;
  readonly spawnSync: SpawnProcessSync;
  readonly taps?: TapDevices;

  // the devices of a guest's namespace, when IMP_GUEST_NETNS is true
  readonly netns?: NetnsDevices;
  readonly broker?: BrokerBoundaries;
  readonly egress?: EgressBoundaries;
  readonly reach?: Partial<ReachBoundaries>;
  readonly testRegistry?: Partial<TestRegistryBoundaries>;
  readonly imps?: ImpBoundaries;
  readonly images?: Pick<ImageServiceDeps, 'builderImagePullMs' | 'seedRef'>;
  readonly moves?: MoveBoundaries;
  readonly agent?: Partial<ExecBackend & Pick<ImpService, 'openBuilderExec'>>;
  readonly freezer?: {
    readonly freeze: (dial: AgentDial, timeoutMs: number) => Promise<void>;
    readonly thaw: (dial: AgentDial) => Promise<void>;
  };
  readonly keepaliveMs?: number;
  readonly keepaliveRepeat?: Repeat;

  // why mke2fs -d cannot read a tar, or null; impd refuses to start on a failure
  readonly readMke2fsTarFailure?: () => Promise<string | null>;
  readonly tickerTimer?: TickerTimer;
  readonly buildUploadTimer?: StartTimer;
  readonly reconcilerTimer?: StartTimer;
  readonly proxyPorts?: { readonly proxy: number; readonly slot: (slot: number) => number };
  readonly apiHostname?: string;
}

export type ImpdBoundaries = Omit<
  ImpdDeps,
  'db' | 'rootToken' | 'storage' | 'systemFiles' | 'background' | 'disk'
> &
  Partial<Pick<ImpdDeps, 'db' | 'rootToken' | 'storage' | 'systemFiles'>> & {
    readonly openHostDatabase?: (
      path: string,
      now: () => number,
      parts?: 'none',
    ) => ReturnType<OpenImpDatabase>;
    readonly parts?: 'none';
    readonly startParts?: readonly StartPart[];
    readonly stopParts?: readonly StopPart[];
    readonly extraTablePart?: ExtraTablePart;
    readonly claimOwners?: readonly ClaimsSpec[];
    readonly shutdown?: ImpdShutdown;
    readonly onStartupStep?: (step: ImpdStartupStep) => void;
  };
