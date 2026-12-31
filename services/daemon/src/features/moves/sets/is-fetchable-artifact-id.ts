import { isArrivalFinalKey } from '../../../platform/build-arrival-keys';
import {
  CREATE_STAGE_PREFIX,
  FETCH_STAGE_PREFIX,
  RETIRED_DIRECTORY,
} from '../../../vm/storage/artifacts/constants';
import { isStorageKey } from '../../../vm/storage/is-storage-key';
import { parseStorageKey } from '../../../vm/storage/parse-storage-key';

// A fetched artifact's ID is its storage key, so a set never brings an ID that reads as a legacy
// key, starts like an operation's staging or names the folder of the retired checkpoints: each
// would share files with what this host already holds.
export function isFetchableArtifactID(id: string): boolean {
  return (
    isStorageKey(id) &&
    parseStorageKey(id).kind === 'artifact' &&
    !id.startsWith(CREATE_STAGE_PREFIX) &&
    !id.startsWith(FETCH_STAGE_PREFIX) &&
    !isArrivalFinalKey(id) &&
    id !== RETIRED_DIRECTORY
  );
}
