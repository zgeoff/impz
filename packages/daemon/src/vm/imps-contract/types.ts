import type { Vmm } from './vm-handle';

// What a restore must match, read from the memory's snapshot metadata.
export interface MemoryIdentity {
  readonly vmm: Vmm;
  readonly arch: 'x86_64' | 'arm64';
  readonly vmmVersion: string;
  readonly formatVersion: string;
  readonly hostBuild: string;
  readonly cpuTemplate: string;

  // an empty model or flags string means the metadata never recorded it, and no check compares it
  readonly cpu: { readonly model: string; readonly flags: string };
  readonly guestKernel: string;
  readonly systemDrive: string;

  // empty when the metadata is from an older impd
  readonly systemDrivePath: string;
  readonly agentVersion: string;

  // empty when the host had no IPv6 prefix, or the metadata never recorded one
  readonly ipv6Prefix: string;
  readonly pages: 'host' | 'huge' | 'transparent';
}

export type UnusableMemory =
  | { readonly code: 'none' }
  | {
      readonly code: 'incompatible';
      readonly part: keyof MemoryIdentity;
      readonly was: string;
      readonly now: string;
    }
  | { readonly code: 'no-room'; readonly detail: string }
  | { readonly code: 'load-failed'; readonly detail: string; readonly isOomKill: boolean }
  | { readonly code: 'wrong-guest'; readonly detail: string };

export interface Fallback {
  readonly reason: UnusableMemory;
  readonly atMs: number;

  // the sleep memory is still on disk after the fallback
  readonly isMemoryKept: boolean;
}
