import { parseImpRef } from '@impz/api';
import { formatPrincipal } from '../../platform/caller/format-principal';
import type { Principal } from '../../platform/caller/types';
import type { ImageRecord } from '../../platform/db/image-record';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { buildForbiddenError } from '../../platform/errors/build-not-found-error';
import { decide } from './principal/decide';

interface TemplateCopy {
  readonly principal: Readonly<Principal>;
  readonly nowMs: number;
  readonly image: Readonly<Pick<ImageRecord, 'name' | 'sourceImp' | 'sourceImpID' | 'createdAt'>>;
}

// The principal needs `manage` on the template's source imp while that imp still holds its name.
// When another imp has taken the name since, or none has, no grant can speak for the original,
// so the principal needs `manage` on the host.
export async function requireTemplateSource(
  queries: ImpQueries,
  copy: Readonly<TemplateCopy>,
): Promise<void> {
  const sourceName = copy.image.sourceImp;

  if (sourceName === null) {
    return;
  }

  const ref = parseImpRef(sourceName);
  const record = ref === null ? undefined : await readImpByRef(queries, ref);

  const decision = decide({
    principal: copy.principal,
    scope: 'manage',
    target:
      record !== undefined && isTemplateSource(record, copy.image)
        ? { on: 'imps', imps: [toImpAttributes(record)], becomes: null }
        : { on: 'host' },
    now: copy.nowMs,
  });

  if (!decision.allowed) {
    throw buildForbiddenError(
      `${formatPrincipal(copy.principal)} may not copy imp ${sourceName}, the source of template ${copy.image.name}`,
      decision.reason,
      decision.closest,
    );
  }
}

// A template made before impd recorded its source's ID falls back to the times. Such a template
// was built from its imp's disk, so it was made strictly after that imp.
function isTemplateSource(
  imp: Readonly<Pick<ImpRecord, 'id' | 'createdAt'>>,
  image: Readonly<Pick<ImageRecord, 'sourceImpID' | 'createdAt'>>,
): boolean {
  return image.sourceImpID === null
    ? imp.createdAt.getTime() < image.createdAt.getTime()
    : imp.id === image.sourceImpID;
}
