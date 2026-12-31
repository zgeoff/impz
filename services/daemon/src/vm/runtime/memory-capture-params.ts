import * as z from 'zod';

// What the steps of a capture with memory need to settle its guest after a restart. Every field is
// JSON: the steps make the cgroup and the jail from it, and no live object sits here.
export const MemoryCaptureParamsSchema = z.object({
  // the guest: its VM, its imp and the placement that its cgroup comes from
  vmId: z.string(),
  impId: z.string(),
  slot: z.number(),
  cpu: z.object({ limit: z.number().nullable(), weight: z.number() }),
  memoryMib: z.number(),
  jailUid: z.number().nullable(),

  // the sleep artifact that the guest woke from, which the diff builds on; null for one that booted
  // cold
  base: z.object({ artifactId: z.string(), storageKey: z.string() }).nullable(),
  pluggedMib: z.number().nullable(),

  // what asked for the memory, for the event of the imp that is made with it
  trigger: z.string(),

  // The snapshot meta as JSON without its createdAt. It holds the machine ID that another imp's
  // guest takes, minted once so a repeated claim gives the same one.
  meta: z.record(z.string(), z.json()),
});

export type MemoryCaptureParams = z.infer<typeof MemoryCaptureParamsSchema>;

const CaptureParamsSchema = z.object({ memory: MemoryCaptureParamsSchema });

// the memory work in the params of a stored capture, or undefined for one that takes only a disk
export function parseCapturedMemory(captureParams: unknown): MemoryCaptureParams | undefined {
  return CaptureParamsSchema.safeParse(captureParams).data?.memory;
}
