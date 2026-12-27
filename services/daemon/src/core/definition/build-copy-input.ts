import { buildDefinition } from './build-definition';
import type { ImpCopy } from './export-imp';
import type { Given } from './field-rules';

type Source =
  | { readonly path: 'same'; readonly copy: ImpCopy<'same'> }
  | { readonly path: 'twin'; readonly copy: ImpCopy<'twin'>; readonly given: Given<'twin'> }
  | { readonly path: 'kept'; readonly copy: ImpCopy<'kept'>; readonly given: Given<'kept'> };

export function buildCopyInput(source: Source) {
  const definition = buildDefinition({ ...source, from: source.copy.definition });
  const { imageName, coldBoots, diskBytes, needsNewIdentity, needsDiskGrow, ...input } = definition;

  return {
    ...input,
    isIdentityResetPending: needsNewIdentity,
    isDiskGrowPending: needsDiskGrow,
  };
}
