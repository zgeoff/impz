import { formatImpRef } from '@impz/api';
import { formatPrincipal } from '../../platform/caller/format-principal';
import type { Principal } from '../../platform/caller/types';
import type { ImageRecord } from '../../platform/db/image-record';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { buildForbiddenError } from '../../platform/errors/build-not-found-error';
import { decide } from './principal/decide';
import { isImpVisible } from './principal/is-imp-visible';

interface TemplateCopy {
  readonly principal: Readonly<Principal>;
  readonly nowMs: number;
  readonly image: Readonly<Pick<ImageRecord, 'name' | 'source' | 'sourceImpID'>>;
}

// The principal needs `manage` on the template's source imp while that imp exists. Once it is gone,
// or when nobody knows which imp it was, no grant can speak for it, so the principal needs `manage`
// on the host.
export async function requireTemplateSource(
  queries: ImpQueries,
  copy: Readonly<TemplateCopy>,
): Promise<void> {
  if (copy.image.source !== 'imp') {
    return;
  }

  const sourceID = copy.image.sourceImpID;
  const source = sourceID === null ? undefined : await readImpById(queries, sourceID);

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
    const isSourceVisible =
      source !== undefined &&
      source.claim?.isHidden !== true &&
      isImpVisible(copy.principal, toImpAttributes(source), 'read', copy.nowMs);

    const shownSource = isSourceVisible ? `imp ${formatImpRef(source)}` : 'the imp';
    const template = copy.image.name;

    // the closest grant to a hidden imp would tell the caller where that imp is
    const shown =
      source?.claim?.isHidden === true
        ? { reason: null, closest: null }
        : { reason: decision.reason, closest: decision.closest };

    throw buildForbiddenError(
      `${formatPrincipal(copy.principal)} may not use template ${template}: that needs manage on ${shownSource} it was made from`,
      shown.reason,
      shown.closest,
    );
  }
}
