import { isContentDigestMatching } from '../../features/moves/trust/is-content-digest-matching';
import { PeerAnswerError } from './peer-answer-error';
import type { PeerSigner } from './peer-signer';
import { MAX_PEER_ANSWER_BYTES, readBoundedAnswer } from './read-bounded-answer';
import { readPeerMiss } from './read-peer-miss';
import type { PeerAnswer } from './read-peer-miss';

// Returns the answer, with its body read whole, when the expected issuer signed it for this
// request and the body matches its digest. Throws a PeerAnswerError with the status and the miss,
// never the body: until the signature checks, the body is the peer's claim alone.
export async function readPeerResponse(
  signer: Pick<PeerSigner, 'readIssuer'>,
  answer: Readonly<PeerAnswer & { signal?: AbortSignal | undefined }>,
  limitBytes: number = MAX_PEER_ANSWER_BYTES,
): Promise<Response> {
  const response = answer.response;

  const bytes = await readBoundedAnswer(response, limitBytes, answer.signal);

  if (bytes === null) {
    throw new PeerAnswerError(
      response.status,
      `${answer.path}: the target answered ${String(response.status)}: the body is over ${String(limitBytes)} bytes`,
    );
  }

  const miss = await readPeerMiss(signer, answer, () =>
    isContentDigestMatching(response.headers.get('content-digest'), bytes)
      ? null
      : 'the body does not match its Content-Digest',
  );

  if (miss !== null) {
    throw new PeerAnswerError(
      response.status,
      `${answer.path}: the target answered ${String(response.status)}: ${miss}`,
    );
  }

  return new Response(bytes, {
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers],
  });
}
