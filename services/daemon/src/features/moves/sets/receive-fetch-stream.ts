import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { StorageBackend } from '../../../vm/storage/storage-backend';
import { ArtifactSetError } from './artifact-set-error';
import { toFetchStagePrefix } from './to-fetch-stage-prefix';
import { toGatedStream } from './to-gated-stream';
import type { ArtifactRepository } from './types';

interface FetchStream {
  readonly operationId: string;
  readonly artifactId: string;
  readonly layer: Readonly<{ mediaType: string; digest: string; size: number }> | undefined;

  // the quota of the staging dataset, and the length the stream's disk image must have
  readonly bounds: Readonly<{ quotaBytes: number; diskBytes: number }> | null;
}

// Receives a fetch's move-disk stream into the staging dataset that the operation names. The
// stream reaches `zfs recv` through its gate, so no byte past its length, and no end that fails
// its digest, reaches the pool whole.
export async function receiveFetchStream(
  streams: StorageBackend['streams'],
  fetch: Readonly<FetchStream>,
  source: Readonly<{ signal: AbortSignal; repository: Pick<ArtifactRepository, 'openBlob'> }>,
): Promise<void> {
  const layer = fetch.layer;

  if (streams === undefined || fetch.bounds === null || layer === undefined) {
    throw new ArtifactSetError(
      'SET_INVALID',
      `this host takes no zfs-stream of ${fetch.artifactId}`,
    );
  }

  // the gate holds the stream to its declared length, so that length holds it to the ticket's bound
  if (layer.size > fetch.bounds.quotaBytes) {
    throw new ArtifactSetError(
      'SET_INVALID',
      `the zfs-stream of ${fetch.artifactId} declares ${String(layer.size)} bytes, over the ${String(fetch.bounds.quotaBytes)} bytes its ticket allows`,
    );
  }

  const blob = { mediaType: layer.mediaType, digest: layer.digest, sizeBytes: layer.size };

  getImpdLogger('artifact').info(
    'receiving artifact {artifactId} as a zfs-stream of {bytes} bytes',
    {
      artifactId: fetch.artifactId,
      bytes: layer.size,
    },
  );

  const body = await source.repository.openBlob(blob, source.signal);

  await streams.receive(
    {
      stageKey: toFetchStagePrefix(fetch.operationId),
      artifactId: fetch.artifactId,
      quotaBytes: fetch.bounds.quotaBytes,
      diskBytes: fetch.bounds.diskBytes,
    },
    toGatedStream(blob, body),
  );
}
