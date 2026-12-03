import * as z from 'zod';

// the kind of the durable operation that puts a VM to sleep
export const SLEEP_KIND = 'vm.sleep';

// What a sleep that puts the imp to sleep commits with its row, which the imps layer reads before
// the sleep. A sleep that only writes a snapshot, such as the watchdog's, has none and commits no
// row.
const SleepCommitSchema = z.object({
  trigger: z.string(),
  prepareMs: z.number(),

  // the snapshot meta as JSON, without its createdAt, which the last step stamps
  meta: z.record(z.string(), z.json()),
});

// What a sleep's steps need to rebuild the plan after a restart. Every field is JSON: the steps
// make the cgroup and the jail from it, and no live object sits here.
export const SleepParamsSchema = z.object({
  vmId: z.string(),
  impId: z.string(),
  slot: z.number(),
  cpu: z.object({ limit: z.number().nullable(), weight: z.number() }),
  memoryMib: z.number(),
  jailUid: z.number().nullable(),

  // where the snapshot goes
  target: z.object({
    snapshotDir: z.string(),
    vmstate: z.string(),
    memFile: z.string(),
    memTouched: z.string(),
    snapshotMeta: z.string(),
  }),

  // what the guest holds plugged, which the memory limit of its cgroup allows; null leaves the
  // limit to the snapshot's own record
  pluggedMib: z.number().nullable(),

  commit: SleepCommitSchema.nullable(),
});

export type SleepParams = z.infer<typeof SleepParamsSchema>;
