import * as z from 'zod';

export const WatchdogEnvSchema = z.object({
  IMP_WATCHDOG_TIMEOUT_S: z.coerce.number().pipe(z.int().positive()).default(60),
  IMP_WATCHDOG_ACTION: z.enum(['report', 'restart', 'snapshot']).default('report'),
});

export interface WatchdogSettings {
  readonly watchdogTimeoutS: number;
  readonly watchdogAction: 'report' | 'restart' | 'snapshot';
}

export function readWatchdogConfig(env: z.infer<typeof WatchdogEnvSchema>): WatchdogSettings {
  return { watchdogTimeoutS: env.IMP_WATCHDOG_TIMEOUT_S, watchdogAction: env.IMP_WATCHDOG_ACTION };
}
