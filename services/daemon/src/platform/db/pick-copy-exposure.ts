import { defineCopyPart } from '../../core/definition/define-copy-part';
import type { CopyPath } from '../../core/definition/define-copy-part';

export const exposureCopyPart = defineCopyPart('exposure', {
  twin: 'drop',
  same: 'refuse',
  kept: 'drop',
});

export function pickCopyExposure(path: CopyPath, isPublic: boolean) {
  const value = isPublic ? true : null;
  const choice = exposureCopyPart.pick(path, value);

  return {
    kind: choice.kind,
    left:
      choice.kind === 'drop'
        ? {
            what: exposureCopyPart.name,
            why: path === 'twin' ? 'A fork starts private.' : 'A restored imp starts private.',
          }
        : null,
  };
}
