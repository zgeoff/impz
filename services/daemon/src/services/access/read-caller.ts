import type { Principal } from '../../platform/caller/types';
import type { AuthAnswer, Authenticator } from './auth/types';

interface CallerLookup {
  readonly listener: Authenticator['on'][number];
  readonly inProcess: Principal | null;
  readonly waysIn: readonly Authenticator[];
}

export async function readCaller(
  request: Request,
  lookup: Readonly<CallerLookup>,
): Promise<AuthAnswer> {
  if (lookup.inProcess !== null) {
    return { kind: 'principal', principal: lookup.inProcess };
  }

  for (const way of lookup.waysIn) {
    if (!way.on.includes(lookup.listener)) {
      continue;
    }

    const answer = await way.authenticate(request);

    if (answer.kind !== 'absent') {
      return answer;
    }
  }

  return { kind: 'absent' };
}
