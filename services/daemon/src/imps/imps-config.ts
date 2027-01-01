import type { HostMemoryConfig } from '../core/host-memory/types';
import type { VmConfig } from '../vm/vm-config';

interface BuildConfig {
  readonly memoryMib: number;
  readonly maxMemoryMib: number | null;
  readonly diskBytes: number;
  readonly imageMaxBytes: number;
  readonly imageMaxFiles: number;
  readonly image: string;
  readonly testRegistry: TestRegistryConfig | null;
}

export interface TestRegistryConfig {
  readonly name: string;
  readonly port: number;
  readonly caPath: string;
}

export interface ImageEvictionConfig {
  readonly highPercent: number;
  readonly lowPercent: number;
}

export interface ImpHttpsConfig {
  readonly domain: string;
  readonly apiHost: string;
  readonly httpsPort: number;
}

export interface ImpsConfig extends VmConfig, HostMemoryConfig {
  readonly sessionLog: {
    readonly generationMaxBytes: number;
    readonly impMaxBytes: number;
    readonly impMaxLive: number;
    readonly maxAgeMs: number;
  };
  readonly proxyPort: number;
  readonly bootReservePercent: number;
  readonly wakeReserveMib: number;

  // a guest slept too young loses its clock on the next wake
  readonly sleepMinGuestUptimeMs: number;
  readonly bootTemplates: boolean;
  readonly memoryForks: boolean;
  readonly defaultVcpus: number;
  readonly defaultMemoryMib: number;
  readonly defaultDiskBytes: number;
  readonly diskReserveBytes: number | null;
  readonly buildContextMaxBytes: number;
  readonly build: BuildConfig;
  readonly imageEviction: ImageEvictionConfig | null;
  readonly defaultImage: string;

  // a node with no key is still on the tailnet when the entrypoint started tailscaled from
  // saved node state after bootstrap blanked the spent key
  readonly tailscaleEnabled: boolean;

  // Tailscale gives the node another name while an older node holds this one
  readonly tailscaleHostname: string;
  readonly https: ImpHttpsConfig | null;
}
