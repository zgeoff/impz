import type { SavedFiles } from '../files';
import type { ImpID } from '../types';

// Whether a disk that comes back holds the identity of another imp. An unknown origin counts as
// another one, as does a disk whose own guest had no identity yet.
export function shouldMakeIdentity(
  files: Pick<SavedFiles, 'origin' | 'wasPending'>,
  impID: ImpID,
): boolean {
  return files.wasPending || files.origin !== impID;
}
