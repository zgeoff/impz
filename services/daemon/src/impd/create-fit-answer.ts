import type { Fit, FitInput } from '@impz/api';
import type { ApiPart, LiveCredential } from '../api/types';
import type { createFitReader } from '../core/fits/create-fit-reader';
import type { CheckFit, FitAsk } from '../core/fits/types';
import { resolveMaxMemoryMib } from '../core/host-memory/elastic/resolve-max-memory-mib';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { ImpDatabase } from '../platform/db/open-database';
import { checkCreateAccess } from '../services/access/check-create-access';
import { showRefusal } from '../services/access/show-refusal';
import type { ImageRecord } from './images/image-record';
import { makeSourceReader } from './make-source-reader';
import { toCallerError } from './to-caller-error';

interface FitAnswerDeps {
  readonly db: ImpDatabase;
  readonly defaultMemoryMib: number;
  readonly readFit: ReturnType<typeof createFitReader>;
  readonly parts: readonly Pick<ApiPart, 'checkFit'>[];
  readonly checks: readonly CheckFit[];
  readonly readImage: (name?: string) => Promise<ImageRecord | Refused>;
}

export function createFitAnswer(
  deps: FitAnswerDeps,
): (input: FitInput, live: LiveCredential) => Promise<Fit | Refused> {
  const checks = [
    ...deps.parts.flatMap((part) => (part.checkFit === undefined ? [] : [part.checkFit])),
    ...deps.checks,
  ];

  return async (input, live) => {
    const ask = buildFitAsk(input, deps.defaultMemoryMib);

    if (isRefused(ask)) {
      return ask;
    }

    const denied = await readCallerRefusal(deps, input, live);

    return deps.readFit({
      ask,
      denied,
      checks,
      showRefusal: (refused) => showRefusal(refused, live),
      showError: (failure) => toCallerError(failure, live),
    });
  };
}

function buildFitAsk(input: FitInput, defaultMemoryMib: number): FitAsk | Refused {
  const memoryMib = input.memoryMib ?? defaultMemoryMib;
  const maxMemoryMib = resolveMaxMemoryMib(memoryMib, input.maxMemoryMib);

  if (isRefused(maxMemoryMib)) {
    return maxMemoryMib;
  }

  return {
    name: input.name ?? null,
    project: input.project ?? null,
    image: input.image ?? null,
    memoryMib,
    maxMemoryMib,
    diskMib: input.diskMib ?? null,
    cpuLimit: input.cpuLimit ?? null,
    policy: input.policy ?? null,
    networks: input.networks ?? [],
  };
}

async function readCallerRefusal(
  deps: Pick<FitAnswerDeps, 'db' | 'readImage'>,
  input: FitInput,
  live: LiveCredential,
): Promise<Refused | null> {
  // the images part gives the reason for an image that isn't there
  const found = await deps.readImage(input.image);

  const image = isRefused(found) ? null : found;

  return checkCreateAccess(makeSourceReader(deps.db), { input, image, live });
}
