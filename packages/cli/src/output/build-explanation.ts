import type { Fallback, Imp } from '@impz/api';
import type { LastBoot } from './pick-last-boot';

export interface Explanation {
  readonly name: string;
  readonly state: Imp['state'];
  readonly lastBoot: Omit<LastBoot, 'fallback'>;
  readonly fallback?: Fallback;

  // why a sleeping imp's next wake will be cold
  readonly nextBootReason?: string;
}

export function buildExplanation(imp: Imp, lastBoot: LastBoot): Explanation {
  const { fallback, ...boot } = lastBoot;

  return {
    name: imp.name,
    state: imp.state,
    lastBoot: boot,
    ...(fallback !== undefined && { fallback }),
    ...(imp.state === 'sleeping' &&
      imp.coldBootReason !== undefined && {
        nextBootReason: imp.coldBootReason,
      }),
  };
}
