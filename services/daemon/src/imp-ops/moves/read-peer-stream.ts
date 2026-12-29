import { timingSafeEqual } from 'node:crypto';
import { parseContentDigest } from '../../features/moves/trust/parse-content-digest';
import type { StartTimer } from '../../platform/process/start-timer';
import { createIdleBody } from './create-idle-body';
import type { PeerSigner } from './peer-signer';
import { readPeerMiss } from './read-peer-miss';
import type { PeerAnswer } from './read-peer-miss';

interface StreamedAnswer extends PeerAnswer {
  // the sha256 of the blob the request names, as hex
  readonly sha256Hex: string;

  readonly idle: {
    readonly delayMs: number;
    readonly startTimer: StartTimer;
    readonly abort: (error: Error) => void;
  };
}

// Returns the answer when the expected issuer signed it for this request, with a Content-Digest of
// the blob that the request named, and the body still unread: the caller hashes the bytes it takes.
// The body ends with an error when no byte arrives for the idle delay.
export async function readPeerStream(
  signer: Pick<PeerSigner, 'readIssuer'>,
  answer: Readonly<StreamedAnswer>,
): Promise<Response> {
  const response = answer.response;
  const expected = Buffer.from(answer.sha256Hex, 'hex');

  const miss = await readPeerMiss(signer, answer, () => {
    const header = response.headers.get('content-digest');
    const digest = header === null ? undefined : parseContentDigest(header)?.get('sha-256');

    return digest !== undefined &&
      digest.length === expected.length &&
      timingSafeEqual(digest, expected)
      ? null
      : 'the answer is not signed for the blob that the request named';
  });

  if (miss !== null) {
    await response.body?.cancel();

    throw new Error(`${answer.path}: the target answered ${String(response.status)}: ${miss}`);
  }

  const body =
    response.body === null
      ? null
      : createIdleBody(response.body, {
          delayMs: answer.idle.delayMs,
          startTimer: answer.idle.startTimer,
          buildError: () =>
            new Error(
              `${answer.path}: no byte arrived in ${String(answer.idle.delayMs / 1000)} seconds`,
            ),
          abort: answer.idle.abort,
        });

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers],
  });
}
