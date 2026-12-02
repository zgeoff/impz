import type { HugePages } from '../backends/firecracker/firecracker-client';
import type { Fallback, MemoryIdentity } from '../imps-contract/types';
import type { RunningVm, VmPlacement } from './vm-runtime';

export type WakeOutcome =
  | { readonly kind: 'restored'; readonly vm: RunningVm }
  | { readonly kind: 'booted'; readonly vm: RunningVm; readonly fallback: Fallback };

// What admission says to a wake that asks for its RAM.
export type WakeAdmission =
  | { readonly kind: 'admitted' }
  | { readonly kind: 'no-room'; readonly detail: string };

// A wake of one imp's sleep memory. The runtime decides every fallback: the callbacks hold what
// only the caller can do, at the point in the wake that each names.
export interface WakeRequest extends VmPlacement {
  readonly readOnlyFiles: readonly string[];

  // 2M restores through a page handler, None restores a 2 MiB snapshot on the host's pages, and a
  // request without it restores on the page size the snapshot recorded
  readonly hugePages?: HugePages;

  // the memory to restore; undefined has nothing to restore, so the wake is a fallback with code
  // 'none'
  readonly memory: MemoryIdentity | undefined;
  readonly onUnusableMemory: 'boot' | 'fail';

  // the version the agent of the restored guest must answer with; another one is another guest
  readonly expectedAgentVersion: string | undefined;

  // runs once the memory is compatible, before anything launches: it makes the imp's cgroup and
  // asks for the RAM. A refusal that the caller reports as no-room is a fallback; one it throws
  // reaches the wake's caller.
  readonly admit: () => Promise<WakeAdmission>;

  // boots the guest fresh once the wake has given up on its memory, and the runtime has settled what
  // becomes of that memory; the caller holds the imp it boots, and a boot may start from a template,
  // whose folders sit above this one
  readonly bootFresh: (fallback: Fallback) => Promise<RunningVm>;

  // runs after admission and before the launch, to make the network ready; a throw is a failed load
  readonly connect: () => Promise<void>;

  // whether the memory limit killed the VM since the caller began watching; it reads the cgroup
  readonly probeOomKill: () => boolean;
}
