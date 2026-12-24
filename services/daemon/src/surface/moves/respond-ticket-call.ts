import { MoveRequestError } from '../../imp-ops/moves/move-request-error';
import type { PeerSigner } from '../../imp-ops/moves/peer-signer';
import { signPeerStream } from '../../imp-ops/moves/sign-peer-stream';
import { readBoundedBody } from './read-bounded-body';
import type { Verified } from './types';

export const TICKET_CALL_PREFIX = '/move/v2/';

// The calls of a peer on a move whose tickets a feature holds
export interface TicketCalls {
  // null for a call that this host doesn't know
  readonly answer: (peer: string, call: string, ask: unknown) => Promise<unknown>;
  readonly readFilePath: (
    peer: string,
    ask: unknown,
  ) => Promise<{ readonly path: string; readonly digest: string } | null>;
}

// Answers a signed call with the feature's own answer, a refusal included, and a file with its bytes.
// Only the file's answer is signed here, ahead of its body.
export async function respondTicketCall(
  calls: TicketCalls,
  signer: PeerSigner,
  auth: Verified,
): Promise<{ readonly response: Response; readonly isSigned: boolean }> {
  const call = new URL(auth.request.url).pathname.slice(TICKET_CALL_PREFIX.length);

  const body = await readBoundedBody(auth.request);

  const ask: unknown = JSON.parse(new TextDecoder().decode(body ?? new Uint8Array()));
  const peer = auth.caller.issuer;

  if (call !== 'file') {
    const answer = await calls.answer(peer, call, ask);

    if (answer === null) {
      throw new MoveRequestError('NOT_FOUND', 'no such move step');
    }

    return { response: Response.json(answer), isSigned: false };
  }

  const file = await calls.readFilePath(peer, ask);

  if (file === null) {
    throw new MoveRequestError('NOT_FOUND', 'the move offers no such file');
  }

  return {
    response: signPeerStream(
      signer,
      {
        method: auth.request.method,
        targetUri: auth.targetUri,
        headers: auth.request.headers,
      },
      new Response(Bun.file(file.path).stream(), {
        headers: { 'content-type': 'application/octet-stream' },
      }),
      file.digest.slice('sha256:'.length),
    ),
    isSigned: true,
  };
}
