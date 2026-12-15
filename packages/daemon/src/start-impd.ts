import { systemClock } from '@zgeoff/std';
import type { Config } from './config';
import { createImpd } from './impd/create-impd';
import type { Impd } from './impd/create-impd';

// The composition root: the one place that builds impd's real powers and hands them down.
export function startImpd(config: Config): Promise<Impd> {
  return createImpd(config, { clock: systemClock });
}
