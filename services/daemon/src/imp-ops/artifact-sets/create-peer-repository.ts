import { HostUrlSchema } from '@impz/api';
import { OciIndexSchema } from '../../features/moves/sets/oci-index-schema';
import { createEndWatchedStream } from '../../platform/process/create-end-watched-stream';
import type { PeerDeps } from '../moves/send-to-peer';
import { sendToPeer } from '../moves/send-to-peer';
import { ArtifactSetError } from './artifact-set-error';
import { SET_READ_PATHS } from './set-read-paths';
import type { ArtifactRepository } from './types';

// Where a request goes and what it presents, read again for each request so that a secret is never
// sent to an address that its record has left.
export interface PeerCall {
  // the peer's own URL, such as `http://100.64.0.2:3000`
  readonly url: string;

  // the issuer that must sign each answer
  readonly issuer: string;

  // the plaintext ticket of the peer's open send, which every read presents
  readonly ticket: string;
}

export interface PeerTarget {
  readonly issuer: string;
  readonly resolve: () => Promise<PeerCall>;
}

// A read fails when no byte arrives for this long, however many bytes it has read: a 32 GiB blob on
// a slow link never times out while bytes flow, and a stalled one ends.
const PEER_IDLE_MS = 60_000;

// Another host's store as an OCI layout, read through the host's signed GET routes. The set is the
// one that the ticket names, so a call's `name` picks nothing. A host never writes to a peer.
export function createPeerRepository(
  deps: Readonly<PeerDeps>,
  target: Readonly<PeerTarget>,
): ArtifactRepository {
  return {
    kind: 'peer',

    hasBlob: refuse,
    putBlob: refuse,
    putIndex: refuse,

    openBlob: async (blob, signal) => {
      const hex = blob.digest.slice('sha256:'.length);

      if (!blob.digest.startsWith('sha256:') || !SET_READ_PATHS.blobHex.test(hex)) {
        throw new ArtifactSetError('SET_INVALID', `${blob.digest} is not a sha256 digest`);
      }

      const read = openPeerRead(deps, target.issuer, signal);

      try {
        const call = await requirePeerCall(deps, target, read.signal);

        read.signal.throwIfAborted();

        const response = await sendToPeer(deps, {
          method: 'GET',
          peer: call.url,
          path: `${SET_READ_PATHS.blobPrefix}${hex}`,
          ticket: call.ticket,
          issuer: call.issuer,
          init: { signal: read.signal },
          stream: { sha256Hex: hex, idleMs: PEER_IDLE_MS },
        });

        if (response.status === 404) {
          throw new ArtifactSetError('BLOB_MISSING', `the peer has no blob ${blob.digest}`);
        }

        if (response.status !== 200 || response.body === null) {
          throw new Error(`the peer answered ${String(response.status)} for blob ${blob.digest}`);
        }

        return createEndWatchedStream(response.body, { stop: read, highWaterMark: 0 });
      } catch (error) {
        read.end();
        throw error;
      }
    },

    readIndex: async (_name, signal) => {
      const read = openPeerRead(deps, target.issuer, signal);

      try {
        const call = await requirePeerCall(deps, target, read.signal);

        read.signal.throwIfAborted();

        const response = await sendToPeer(deps, {
          method: 'GET',
          peer: call.url,
          path: SET_READ_PATHS.index,
          ticket: call.ticket,
          issuer: call.issuer,
          init: { signal: read.signal, deadlineMs: PEER_IDLE_MS },
        });

        if (response.status !== 200 && response.status !== 404) {
          throw new Error(`the peer answered ${String(response.status)} for the set's index`);
        }

        const body: unknown = response.status === 404 ? null : await response.json();

        read.signal.throwIfAborted();

        return body === null ? undefined : OciIndexSchema.parse(body);
      } finally {
        read.end();
      }
    },
  };
}

function refuse(): Promise<never> {
  return Promise.reject(
    new ArtifactSetError('REPOSITORY_MISSING', 'a host never writes to a peer'),
  );
}

function openPeerRead(deps: Readonly<PeerDeps>, issuer: string, signal: AbortSignal) {
  const trust = deps.readTrustEnd?.(issuer);

  return trust === undefined
    ? { signal, end: () => {} }
    : { signal: AbortSignal.any([signal, trust.signal]), end: trust.end };
}

async function requirePeerCall(
  deps: Readonly<PeerDeps>,
  target: Readonly<PeerTarget>,
  signal: AbortSignal,
): Promise<PeerCall> {
  signal.throwIfAborted();

  const call = await target.resolve();

  signal.throwIfAborted();

  if (call.issuer !== target.issuer) {
    throw new ArtifactSetError('REPOSITORY_MISSING', `the peer is no longer ${target.issuer}`);
  }

  // A caller can arrive with an address it selected before the read subscribed to revocation.
  const trusted = await deps.signer.readIssuer(call.issuer);

  if (trusted === null) {
    throw new Error(`trust ended for ${call.issuer}`);
  }

  const url = HostUrlSchema.safeParse(trusted.url);

  if (!url.success || url.data !== call.url) {
    throw new ArtifactSetError(
      'REPOSITORY_MISSING',
      `the sender ${call.issuer} is no longer at the resolved address`,
    );
  }

  return call;
}
