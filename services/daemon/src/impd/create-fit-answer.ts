import type { Fit, FitInput } from '@impz/api';
import type { ApiPart, LiveCredential } from '../api/types';
import type { createFitReader } from '../core/fits/create-fit-reader';
import type { CheckFit, FitAsk } from '../core/fits/types';
import { withRefusal } from '../core/fits/with-refusal';
import { resolveMaxMemoryMib } from '../core/host-memory/elastic/resolve-max-memory-mib';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { ImpDatabase } from '../platform/db/open-database';
import { requireCreateAccess } from '../services/access/require-create-access';
import { toCallerError } from '../services/access/to-caller-error';
import type { ImageRecord } from '../services/images/storage/image-record';
import { makeSourceReader } from './make-source-reader';

interface FitAnswerDeps {
  readonly db: ImpDatabase;
  readonly defaultMemoryMib: number;
  readonly readFit: ReturnType<typeof createFitReader>;
  readonly parts: readonly Pick<ApiPart, 'checkFit'>[];
  readonly checks: readonly CheckFit[];
  readonly readImage: (name?: string) => Promise<ImageRecord>;
}

export function createFitAnswer(
  deps: FitAnswerDeps,
): (input: FitInput, live: LiveCredential) => Promise<Fit> {
  const checks = [
    ...deps.parts.flatMap((part) => (part.checkFit === undefined ? [] : [part.checkFit])),
    ...deps.checks,
  ];

  return async (input, live) => {
    const ask = buildFitAsk(input, deps.defaultMemoryMib);

    const denied = await readCallerRefusal(deps, input, live);

    return deps.readFit({
      ask,
      denied,
      checks,
      showError: (failure) => toCallerError(failure, live),
    });
  };
}

function buildFitAsk(input: FitInput, defaultMemoryMib: number): FitAsk {
  const memoryMib = input.memoryMib ?? defaultMemoryMib;

  return {
    name: input.name ?? null,
    project: input.project ?? null,
    image: input.image ?? null,
    memoryMib,
    maxMemoryMib: resolveMaxMemoryMib(memoryMib, input.maxMemoryMib),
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
  const found = await withRefusal(() => deps.readImage(input.image));

  const image = isRefused(found) ? null : found;

  return withRefusal(async () => {
    await requireCreateAccess(makeSourceReader(deps.db), { input, image, live });

    return null;
  });
}
