import type { ImpAttributes, ImpRef } from '@impz/api';
import { toImpAttributes } from '../../core/write-imp/to-imp-attributes';
import { buildUnknownImp } from './build-unknown-imp';

// An imp that no reference reaches is checked as one with the reference's project and name; an ID
// has neither, so it is checked as the empty name.
export function buildNamedAttributes(
  text: string,
  ref: Readonly<ImpRef> | null,
  imp: Readonly<ImpAttributes> | null,
): ImpAttributes {
  if (imp !== null) {
    return toImpAttributes(imp);
  }

  if (ref === null) {
    return buildUnknownImp(text);
  }

  return ref.kind === 'id' ? buildUnknownImp('') : buildUnknownImp(ref.name, ref.project);
}
