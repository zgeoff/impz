import { isStorageKey } from '../../vm/storage/is-storage-key';
import { parseStorageKey } from '../../vm/storage/parse-storage-key';

// A fetched artifact's ID is its storage key. An ID that reads as a legacy key, such as `imp-` and
// a name, would name the files of an image that this host already holds, so a set never brings one.
export function isFetchableArtifactID(id: string): boolean {
  return isStorageKey(id) && parseStorageKey(id).kind === 'artifact';
}
