import * as z from 'zod';

// the kind of the durable operation that puts a VM to sleep
export const SLEEP_KIND = 'vm.sleep';
export const FORCED_SLEEP_KIND = 'vm.forced-sleep';

// What a sleep that puts the imp to sleep commits with its row, which the imps layer reads before
// the sleep. A sleep that only writes a snapshot, such as the watchdog's, has none and commits no
// row.
const SleepCommitSchema = z.object({
  trigger: z.string(),
  prepareMs: z.number(),

  // the snapshot meta as JSON, without its createdAt, which the last step stamps
  meta: z.record(z.string(), z.json()),
});

const OptionalSleepHowSchema = z.enum(['asked', 'shutdown', 'ifUnused']);

export type OptionalSleepHow = z.infer<typeof OptionalSleepHowSchema>;

// What a sleep's steps need to rebuild the plan after a restart. Every field is JSON: the steps
// make the cgroup and the jail from it, and no live object sits here.
export const SleepParamsSchema = z.object({
  vmId: z.string(),
  impId: z.string(),
  slot: z.number(),
  cpu: z.object({ limit: z.number().nullable(), weight: z.number() }),
  memoryMib: z.number(),
  jailUid: z.number().nullable(),

  // Where a sleep that commits no artifact writes its snapshot. A sleep that commits one writes
  // into a staging folder that its operation ID names.
  target: z
    .object({
      snapshotDir: z.string(),
      vmstate: z.string(),
      memFile: z.string(),
      memTouched: z.string(),
      snapshotMeta: z.string(),
    })
    .nullable(),

  // The sleep artifact that the guest woke from, which the diff builds on; null for a guest that
  // booted cold, whose snapshot is a Full one. A sleep that an older impd queued has none, and its
  // recovery builds on nothing.
  base: z.object({ artifactId: z.string(), storageKey: z.string() }).nullable().default(null),

  // what the guest holds plugged, which the memory limit of its cgroup allows; null leaves the
  // limit to the snapshot's own record
  pluggedMib: z.number().nullable(),

  commit: SleepCommitSchema.nullable(),
  stopHow: OptionalSleepHowSchema.exactOptional(),
});

export type SleepParams = z.infer<typeof SleepParamsSchema>;

const RequiredSchema = z.array(z.string().min(1));

export const ForcedSleepParamsSchema = SleepParamsSchema.omit({ stopHow: true }).extend({
  target: z.null(),
  commit: SleepCommitSchema,
  notice: z.object({
    to: z.literal('sleeping'),
    how: z.literal('forced'),
    required: RequiredSchema,
  }),
});
