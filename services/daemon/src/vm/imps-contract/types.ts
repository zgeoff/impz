import type { Vmm } from './vm-handle';

// How far a dial got when it failed: connecting to the VM's socket, or waiting for the answer to
// its CONNECT.
export type AgentDialStage = 'connecting' | 'awaiting-ok';

// What a restore must match, read from the memory's snapshot metadata.
export interface MemoryIdentity {
  readonly vmm: Vmm;
  readonly arch: 'x86_64' | 'arm64';
  readonly vmmVersion: string;
  readonly formatVersion: string;
  readonly hostBuild: string;
  readonly cpuTemplate: string;

  // null when the metadata never recorded it, and no check compares it
  readonly cpu: { readonly model: string | null; readonly flags: string | null };
  readonly guestKernel: string;
  readonly systemDrive: string;

  // null when the metadata is from an older impd
  readonly systemDrivePath: string | null;
  readonly agentVersion: string;

  // null when the host had no IPv6 prefix, or the metadata never recorded one
  readonly ipv6Prefix: string | null;

  // null with namespaces on, where the guest's own address stays when the subnet changes; empty when
  // the metadata never recorded it, so a host tap cannot tell whether the address still fits
  readonly subnet: string | null;
  readonly pages: 'host' | 'huge' | 'transparent';
}

export type IncompatiblePart = keyof MemoryIdentity;

export type UnusableMemory =
  | { readonly code: 'none' }
  | {
      readonly code: 'incompatible';
      readonly part: IncompatiblePart;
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
