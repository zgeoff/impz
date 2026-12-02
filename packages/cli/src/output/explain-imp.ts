import type { Fallback, Imp } from '@impz/api';

// A running imp's coldBootReason says why its last boot was cold. A sleeping
// imp's says why its next wake will be.
interface ImpBoot {
  readonly when: 'last' | 'next';
  readonly cause: 'restored' | 'cold' | 'unknown';
  readonly reason?: string;
}

export interface Explanation {
  readonly name: string;
  readonly state: Imp['state'];
  readonly boot: ImpBoot;
  readonly fallback?: Fallback;
}

export function explainImp(imp: Imp): Explanation {
  return {
    name: imp.name,
    state: imp.state,
    boot: pickBoot(imp),
    ...(imp.fallback !== undefined && { fallback: imp.fallback }),
  };
}

function pickBoot(imp: Imp): ImpBoot {
  const when = imp.state === 'sleeping' ? 'next' : 'last';

  if (imp.state !== 'running' && imp.state !== 'sleeping') {
    return { when, cause: 'unknown' };
  }

  return imp.coldBootReason === undefined
    ? { when, cause: 'restored' }
    : { when, cause: 'cold', reason: imp.coldBootReason };
}
