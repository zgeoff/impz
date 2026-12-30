import { formatImpRef, isManageOnAll } from '@impz/api';
import type { Fit } from '@impz/api';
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
  readonly imps: readonly string[];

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

  const [fit, imps, identity] = await Promise.all([
    client.system.fits(request.input, options),
    client.imps.list(undefined, options),
    request.isPublic ? client.tokens.whoami(undefined, options) : null,
  ]);

  return {
    fit,
    imps: imps.map((imp) => formatImpRef(imp)),
    mayExpose: identity === null || isManageOnAll(identity),
  };
}

export function buildRanking(
  answers: readonly HostAnswer<HostProbe>[],
  request: PlaceRequest,
): Ranking {
  const ranked: RankedHost[] = [];
  const dropped: DroppedHost[] = [];
  const name = request.input.name;

  const ref =
    name === undefined ? null : formatImpRef({ project: request.input.project ?? null, name });

  for (const answer of answers) {
    if ('error' in answer) {
      dropped.push({ host: answer.host, reason: answer.error });
      continue;
    }

    // a host knows only its own imps, so a name that another host holds is found here
    if (ref !== null && answer.value.imps.includes(ref)) {
      throw new RefusedError(
        'NAME_TAKEN',
        `${ref} exists on ${answer.host} already; pick another name`,
      );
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
