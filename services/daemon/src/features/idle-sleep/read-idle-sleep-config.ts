import * as z from 'zod';

export const IdleSleepEnvSchema = z.object({
  IMP_IDLE_TIMEOUT_S: z.coerce.number().pipe(z.int().positive()).default(60),

  // percent of one core, so a VM with several vCPUs can exceed 100
  IMP_IDLE_CPU_PERCENT: z.coerce.number().nonnegative().default(10),
});

export interface IdleSleepSettings {
  readonly idleTimeoutS: number;
  readonly idleCpuPercent: number;
}

export function readIdleSleepConfig(env: z.infer<typeof IdleSleepEnvSchema>): IdleSleepSettings {
  return { idleTimeoutS: env.IMP_IDLE_TIMEOUT_S, idleCpuPercent: env.IMP_IDLE_CPU_PERCENT };
}
