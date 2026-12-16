import * as z from 'zod';

// the kind of the durable operation that forks a running VM's memory into a new imp
export const FORK_KIND = 'vm.fork-memory';

// What a memory fork's steps need to rebuild the plan after a restart. Every field is JSON: the
// steps make the cgroup and the jail from it, and no live object sits here.
export const ForkParamsSchema = z.object({
  // the source guest: its VM, its imp and the placement that its cgroup comes from
  vmId: z.string(),
  impId: z.string(),
  slot: z.number(),
  cpu: z.object({ limit: z.number().nullable(), weight: z.number() }),
  memoryMib: z.number(),
  jailUid: z.number().nullable(),

  // the imp that the fork makes, and the jail group that its memory files belong to
  forkId: z.string(),
  forkJailUid: z.number().nullable(),

  // the sleep artifact that the source woke from, which the diff builds on; null for a source that
  // booted cold
  base: z.object({ artifactId: z.string(), storageKey: z.string() }).nullable(),
  pluggedMib: z.number().nullable(),

  // the machine ID that the fork's guest takes on its first wake, minted once so a repeated claim
  // gives the same one
  machineId: z.string(),

  // the root drive path that the memory names, which is the source's disk
  sourceDiskPath: z.string(),

  // what asked for the fork, for the event, and the snapshot meta as JSON without its createdAt
  trigger: z.string(),
  meta: z.record(z.string(), z.json()),
});

export type ForkParams = z.infer<typeof ForkParamsSchema>;
