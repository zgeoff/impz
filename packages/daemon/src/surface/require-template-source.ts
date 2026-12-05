import type { ImageRecord } from '../platform/db/image-record';
import type { ImpRecord } from '../platform/db/list-imps';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildForbiddenError } from '../platform/errors/build-not-found-error';
import { formatCaller } from '../platform/principal/caller';
import type { Caller } from '../platform/principal/caller';
import { decide } from '../platform/principal/decide';
import type { Principal } from '../platform/principal/types';
import type { RouterDeps } from './create-router';

interface TemplateCopy {
  readonly caller: Readonly<Caller>;
  readonly principal: Readonly<Principal>;
  readonly image: Readonly<Pick<ImageRecord, 'name' | 'sourceImp' | 'sourceImpID' | 'createdAt'>>;
}

// A template names the imp it was made from, and records that imp's ID. The caller needs `manage`
// on the imp of that name while it is the one the template came from. When another imp has taken the name since,
// or none has, no grant can speak for the original, so the caller needs `manage` on the host.
export async function requireTemplateSource(
  deps: Pick<RouterDeps, 'imps' | 'now'>,
  copy: Readonly<TemplateCopy>,
): Promise<void> {
  const sourceName = copy.image.sourceImp;

  if (sourceName === null) {
    return;
  }

  const record = await deps.imps.readImpRecord(sourceName);

  const decision = decide({
    principal: copy.principal,
    scope: 'manage',
    target:
      record !== undefined && isTemplateSource(record, copy.image)
        ? { on: 'imps', imps: [toImpAttributes(record)], becomes: null }
        : { on: 'host' },
    now: deps.now(),
  });

  if (!decision.allowed) {
    throw buildForbiddenError(
      `${formatCaller(copy.caller)} may not copy imp ${sourceName}, the source of template ${copy.image.name}`,
      decision.reason,
      decision.closest,
    );
  }
}

// A template made before impd recorded its source's ID falls back to the times: an imp made after
// the template cannot be its source.
function isTemplateSource(
  imp: Readonly<Pick<ImpRecord, 'id' | 'createdAt'>>,
  image: Readonly<Pick<ImageRecord, 'sourceImpID' | 'createdAt'>>,
): boolean {
  return image.sourceImpID === null
    ? imp.createdAt.getTime() <= image.createdAt.getTime()
    : imp.id === image.sourceImpID;
}
