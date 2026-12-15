import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { MoveSource } from '../../vm/storage/storage-backend';

const CLOSE_TRIES = 3;

// Closes a move's source, trying again while a close leaves something behind. A source that still
// fails leaves its clones to impd's next start, which destroys every clone in the staging dataset,
// so the history the source was read for stands.
export async function closeMoveSource(source: MoveSource, impId: string): Promise<void> {
  for (const attempt of Array.from({ length: CLOSE_TRIES }, (_, index) => index + 1)) {
    try {
      await source.close();

      return;
    } catch (error) {
      getImpdLogger('move').warning(
        '{impId}: close {attempt} of {tries} of the checkpoints read for the history failed: {error}',
        { impId, attempt, tries: CLOSE_TRIES, error: getErrorMessage(error) },
      );
    }
  }
}
