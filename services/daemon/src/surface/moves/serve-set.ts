import type { PeerSigner } from '../../features/moves/peers/peer-signer';
import { signPeerStream } from '../../features/moves/peers/sign-peer-stream';
import type { SetReads } from '../../features/moves/sets/create-set-reads';
import { SET_READ_PATHS } from '../../features/moves/sets/set-read-paths';
import { MoveRequestError } from '../../imp-ops/moves/move-request-error';
import type { SetReader } from '../../imp-ops/moves/types';
import { createEndWatchedStream } from '../../platform/process/create-end-watched-stream';
import type { SetRoute, Verified } from './types';

interface ServeSetDeps {
  readonly sets: Readonly<{
    readonly recordRead: (ticketId: string, digest: string, signal?: AbortSignal) => Promise<void>;
    readonly reads: SetReads;
  }>;
  readonly signer: PeerSigner;
}

// The signed answer to a read of a set's index or of one of its blobs. A blob's answer is signed
// before its body, from the digest that the route names, and the body streams unread: its end
// is recorded once the receiver has read it to the last byte, and an index's at its answer.
export async function serveSet(
  deps: ServeSetDeps,
  route: SetRoute,
  reader: SetReader,
  auth: Verified,
): Promise<Response> {
  const setName = reader.setName;

  const message = {
    method: auth.request.method,
    targetUri: auth.targetUri,
    headers: auth.request.headers,
  };

  if (route.kind === 'index') {
    const stored = await deps.sets.reads.readIndex(setName);

    requireTrust(auth);

    if (stored === undefined) {
      throw new MoveRequestError('NOT_FOUND', 'this ticket has no set');
    }

    // the index read is a read of the ticket too, so a receiver that pauses before its first blob
    // is not taken for one that never came
    await deps.sets.recordRead(reader.ticketId, stored.digest, auth.trustEnd?.signal);

    requireTrust(auth);

    const body = createEndWatchedStream(new Blob([stored.text]).stream(), { stop: auth.trustEnd });

    // signed from the digest that the publish stored, so a read hashes nothing
    return signPeerStream(
      deps.signer,
      message,
      new Response(body, { headers: { 'content-type': 'application/json' } }),
      stored.digest.slice('sha256:'.length),
    );
  }

  const blob = SET_READ_PATHS.blobHex.test(route.hex)
    ? await deps.sets.reads.readBlob(setName, route.hex)
    : null;

  requireTrust(auth);

  if (blob === null) {
    throw new MoveRequestError('NOT_FOUND', 'the set holds no such blob');
  }

  const digest = `sha256:${route.hex}`;

  const body = createEndWatchedStream(blob.open(), {
    onEnd: () => deps.sets.recordRead(reader.ticketId, digest, auth.trustEnd?.signal),
    stop: auth.trustEnd,
  });

  return signPeerStream(
    deps.signer,
    message,
    new Response(body, { headers: { 'content-type': 'application/octet-stream' } }),
    route.hex,
  );
}

function requireTrust(auth: Verified): void {
  if (auth.trustEnd?.signal.aborted === true) {
    throw new MoveRequestError('UNAUTHORIZED', 'trust ended during the read');
  }
}
