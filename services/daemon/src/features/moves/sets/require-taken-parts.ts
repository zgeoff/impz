import type { ArtifactKind } from '../../../core/files/artifacts/types';
import type { PartName } from '../../../vm/storage/types';
import { ArtifactSetError } from './artifact-set-error';
import { collectPartFiles } from './collect-part-files';

// Refuses an artifact whose parts this fetch does not take. A fetch that takes a stream takes each
// move-disk as one `zfs-stream` part and nothing else; any other fetch takes no `zfs-stream`, and
// every artifact's parts are its kind's.
export function requireTakenParts(
  artifactId: string,
  kind: ArtifactKind,
  parts: readonly PartName[],
  isStreamTaken: boolean,
): void {
  const isStream = parts.includes('zfs-stream');

  if (isStream && !isStreamTaken) {
    throw new ArtifactSetError(
      'SET_INVALID',
      `artifact ${artifactId} carries a zfs-stream part, which this fetch does not take`,
    );
  }

  if (isStream) {
    if (kind !== 'move-disk' || parts.length !== 1) {
      throw new ArtifactSetError(
        'SET_INVALID',
        `artifact ${artifactId} of kind ${kind} names parts [${parts.join(', ')}], and only a move-disk carries a zfs-stream, alone`,
      );
    }

    return;
  }

  collectPartFiles(artifactId, kind, parts);

  if (kind === 'move-disk' && isStreamTaken) {
    throw new ArtifactSetError(
      'SET_INVALID',
      `artifact ${artifactId} carries its disk as a file, where this fetch takes a zfs-stream`,
    );
  }
}
