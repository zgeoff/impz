import type { ImpAttributes, ImpRef } from '@impz/api';
import { buildUnknownImp } from '../../platform/caller/build-unknown-imp';
import type { ImpRecord } from '../../platform/db/list-imps';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';

// An imp that no reference reaches is checked as one with the reference's project and name; an ID
// has neither, so it is checked as the empty name.
export function buildNamedAttributes(
  text: string,
  ref: Readonly<ImpRef> | null,
  record: Readonly<ImpRecord> | undefined,
): ImpAttributes {
  if (record !== undefined) {
    return toImpAttributes(record);
  }

  if (ref === null) {
    return buildUnknownImp(text);
  }

  return ref.kind === 'id' ? buildUnknownImp('') : buildUnknownImp(ref.name, ref.project);
}
