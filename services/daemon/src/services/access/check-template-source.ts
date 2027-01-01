import { formatImpRef } from '@impz/api';
import type { Principal } from '../../api/types';
import type { Refused } from '../../core/tables/refused';
import { toImpAttributes } from '../../core/write-imp/to-imp-attributes';
import { decide } from './principal/decide';
import { formatPrincipal } from './principal/format-principal';
import { isImpVisible } from './principal/is-imp-visible';
import { toAccessRefusal } from './to-access-refusal';
import type { CopiedImage, ReadSourceImp } from './types';

interface TemplateCopy {
  readonly principal: Readonly<Principal>;
  readonly nowMs: number;
  readonly image: CopiedImage;
}

// The principal needs `manage` on the template's source imp while that imp exists. Once it is gone,
// or when nobody knows which imp it was, no grant can speak for it, so the principal needs `manage`
// on the host.
export async function checkTemplateSource(
  readSourceImp: ReadSourceImp,
  copy: Readonly<TemplateCopy>,
): Promise<Refused | null> {
  if (copy.image.source !== 'imp') {
    return null;
  }

  const sourceID = copy.image.sourceImpID;
  const source = sourceID === null ? null : await readSourceImp(sourceID);

  const decision = decide({
    principal: copy.principal,
    scope: 'manage',
    target:
      source === null
        ? { on: 'host' }
        : { on: 'imps', imps: [toImpAttributes(source)], becomes: null },
    now: copy.nowMs,
  });

  if (decision.allowed) {
    return null;
  }

  const isSourceVisible =
    source !== null &&
    source.claim?.isHidden !== true &&
    isImpVisible(copy.principal, toImpAttributes(source), 'read', copy.nowMs);

  const shownSource = isSourceVisible ? `imp ${formatImpRef(source)}` : 'the imp';
  const template = copy.image.name;

  // the closest grant to a hidden imp would tell the caller where that imp is
  const shown =
    source?.claim?.isHidden === true
      ? { reason: null, closest: null }
      : { reason: decision.reason, closest: decision.closest };

  return toAccessRefusal({
    allowed: false,
    message: `${formatPrincipal(copy.principal)} may not use template ${template}: that needs manage on ${shownSource} it was made from`,
    ...shown,
  });
}
