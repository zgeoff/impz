import * as z from 'zod';

// The part of a memory snapshot's identity that the host no longer matches.
export const MemoryIdentityPartSchema = z.enum([
  'vmm',
  'arch',
  'vmmVersion',
  'formatVersion',
  'hostBuild',
  'cpuTemplate',
  'cpuModel',
  'cpuFlags',
  'guestKernel',
  'systemDrive',
  'systemDrivePath',
  'agentVersion',
  'ipv6Prefix',
  'pages',
]);

export const UnusableMemorySchema = z.discriminatedUnion('code', [
  // there was no memory to load; events call this a cold boot
  z.object({ code: z.literal('none') }),

  z.object({
    code: z.literal('incompatible'),
    part: MemoryIdentityPartSchema,
    was: z.string(),
    now: z.string(),
  }),

  // admission refused the restore's RAM
  z.object({ code: z.literal('no-room'), detail: z.string() }),

  z.object({ code: z.literal('load-failed'), detail: z.string(), isOomKill: z.boolean() }),

  // another agent answered after the load
  z.object({ code: z.literal('wrong-guest'), detail: z.string() }),
]);

export type UnusableMemory = z.infer<typeof UnusableMemorySchema>;

export const FallbackSchema = z.object({
  reason: UnusableMemorySchema,
  atMs: z.int().nonnegative(),

  // the sleep memory is still on disk after the fallback
  isMemoryKept: z.boolean(),
});

export type Fallback = z.infer<typeof FallbackSchema>;
