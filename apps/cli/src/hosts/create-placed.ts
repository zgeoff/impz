import { formatImpRef, isManageOnAll } from '@impz/api';
import type { Fit, Imp } from '@impz/api';
import { ORPCError, OperationError } from '@impz/client';
import { RefusedError } from '../cli/refused-error';
import type { ImpClient } from '../config/create-imp-client';
import type { HostAnswer } from './run-on-hosts';

export interface PlaceRequest {
  readonly input: Parameters<ImpClient['system']['fits']>[0];

  // the new imp is served to the internet too, which takes manage on the whole host
  readonly isPublic: boolean;
}

export interface HostProbe {
  readonly fit: Fit;

  // the token may serve an imp to the internet; true when the request doesn't ask for that
  readonly mayExpose: boolean;
}

export interface RankedHost {
  readonly host: string;
  readonly freeMib: number;
}

interface DroppedHost {
  readonly host: string;
  readonly reason: string;
}

export interface Ranking {
  readonly ranked: readonly RankedHost[];
  readonly dropped: readonly DroppedHost[];
}

export async function readHostProbe(
  client: ImpClient,
  signal: AbortSignal,
  request: PlaceRequest,
): Promise<HostProbe> {
  const options = { signal };

  const [fit, identity] = await Promise.all([
    client.system.fits(request.input, options),
    request.isPublic ? client.tokens.whoami(undefined, options) : null,
  ]);

  return { fit, mayExpose: identity === null || isManageOnAll(identity) };
}

// A host knows only its own imps, so a name that another saved host holds is found here. A host
// counts even when it can't take the imp, or can't say whether it can.
export function requireUnplacedName(
  answers: readonly HostAnswer<readonly Pick<Imp, 'project' | 'name'>[]>[],
  input: PlaceRequest['input'],
): void {
  if (input.name === undefined) {
    return;
  }

  const ref = formatImpRef({ project: input.project ?? null, name: input.name });

  const holder = answers.find(
    (answer) => 'value' in answer && answer.value.some((imp) => formatImpRef(imp) === ref),
  );

  if (holder !== undefined) {
    throw new RefusedError(
      'NAME_TAKEN',
      `${ref} exists on ${holder.host} already; pick another name`,
    );
  }
}

export function buildRanking(answers: readonly HostAnswer<HostProbe>[]): Ranking {
  const ranked: RankedHost[] = [];
  const dropped: DroppedHost[] = [];

  for (const answer of answers) {
    if ('error' in answer) {
      dropped.push({ host: answer.host, reason: answer.error });
      continue;
    }

    const reasons = collectReasons(answer.value);

    if (reasons.length === 0) {
      ranked.push({ host: answer.host, freeMib: answer.value.fit.freeMemoryMib });
    } else {
      dropped.push({ host: answer.host, reason: reasons.join('; ') });
    }
  }

  // a stable sort: a tie goes to the host first in name order
  return { ranked: ranked.toSorted((first, second) => second.freeMib - first.freeMib), dropped };
}

// impd removes the imp before a create ends because the governor turned the boot
// away, so only that refusal tries the next host; any other failure, a
// timeout too, may leave an imp behind
export async function createPlaced<T>(
  ranked: readonly RankedHost[],
  create: (host: string) => Promise<T>,
  onRefusal: (host: string, message: string) => void,
): Promise<{ readonly host: string; readonly value: T }> {
  for (const candidate of ranked) {
    const host = candidate.host;

    try {
      return { host, value: await create(host) };
    } catch (error) {
      if (!isRamRefusal(error)) {
        throw error;
      }

      onRefusal(host, error.message);
    }
  }

  throw new RefusedError(
    'RAM_BUDGET_EXCEEDED',
    'every host that could take the imp turned it away for RAM',
  );
}

function collectReasons(probe: HostProbe): string[] {
  const reasons = probe.fit.reasons.map((reason) => reason.message);

  if (!probe.mayExpose) {
    reasons.push('its token is limited to some imps, which --public needs it not to be');
  }

  return reasons;
}

function isRamRefusal(error: unknown): error is OperationError | ORPCError<string, unknown> {
  return (
    (error instanceof OperationError || error instanceof ORPCError) &&
    error.code === 'RAM_BUDGET_EXCEEDED'
  );
}
