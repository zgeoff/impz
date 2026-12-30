import { formatImpRef, parseImpRef } from '@impz/api';
import { formatPrincipal } from '../../platform/caller/format-principal';
import type { Principal } from '../../platform/caller/types';
import type { ImageRecord } from '../../platform/db/image-record';
import { isImpHidden } from '../../platform/db/is-imp-hidden';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { buildForbiddenError } from '../../platform/errors/build-not-found-error';
import { decide } from './principal/decide';
import { isImpVisible } from './principal/is-imp-visible';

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
  const source = record !== undefined && isTemplateSource(record, copy.image) ? record : undefined;

  const decision = decide({
    principal: copy.principal,
    scope: 'manage',
    target:
      source === undefined
        ? { on: 'host' }
        : { on: 'imps', imps: [toImpAttributes(source)], becomes: null },
    now: copy.nowMs,
  });

  if (!decision.allowed) {
    const sourceID = copy.image.sourceImpID;

    // the stored name leaves out the source's project, and the source may have another name by now
    const named = sourceID === null ? source : await readImpById(queries, sourceID);

    const isSourceVisible =
      named !== undefined &&
      !isImpHidden(named) &&
      isImpVisible(copy.principal, toImpAttributes(named), 'read', copy.nowMs);

    const shownSource = isSourceVisible ? `imp ${formatImpRef(named)}` : 'the imp';
    const template = copy.image.name;

    throw buildForbiddenError(
      `${formatPrincipal(copy.principal)} may not use template ${template}: that needs manage on ${shownSource} it was made from`,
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
