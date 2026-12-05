import type { SystemInfo } from '@impz/api';
import type { HostResources } from '../vm/host/host-resources';
import { UNKNOWN_CPU, parseCpuInfo } from '../vm/sleep/cpu-identity';

export interface HostInfoSources {
  readonly isHugePages: boolean;
  readonly host: Pick<HostResources, 'readKernel' | 'readCpuInfo' | 'hugePages'>;
  readonly readBootTemplateCount: (() => Promise<number>) | null;
}

export async function readHostInfo(
  sources: Readonly<HostInfoSources>,
): Promise<NonNullable<SystemInfo['host']>> {
  const cpuInfo = readCpuInfoIfPresent(sources);

  const bootTemplates = await sources.readBootTemplateCount?.();

  return {
    kernel: sources.host.readKernel(),
    cpuModel: cpuInfo === null ? UNKNOWN_CPU : parseCpuInfo(cpuInfo).cpuModel,
    isNested: cpuInfo !== null && isNestedCpu(cpuInfo),
    hugePages: sources.isHugePages ? '2M' : 'off',
    hugePool: sources.host.hugePages?.readPool() ?? null,
    bootTemplates: bootTemplates ?? null,
  };
}

function readCpuInfoIfPresent(sources: Readonly<HostInfoSources>): string | null {
  try {
    return sources.host.readCpuInfo();
  } catch {
    return null;
  }
}

// A CPU that runs under a hypervisor sets the `hypervisor` flag, so every guest
// impd boots on it is a nested VM.
/* @internal */
export function isNestedCpu(cpuInfo: string): boolean {
  return /^flags\s*:.*\bhypervisor\b/mu.test(cpuInfo);
}
