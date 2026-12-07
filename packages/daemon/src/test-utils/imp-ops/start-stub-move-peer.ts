import { onTestFinished } from 'bun:test';
import { claimFreePorts } from '@zgeoff/testing/process';
import type { PeerSigner } from '../../imp-ops/moves/peer-signer';
import { signPeerAnswer } from '../../imp-ops/moves/sign-peer-answer';

interface StubPeerAnswer {
  readonly status?: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

interface ReceivedPeerRequest {
  readonly method: string;
  readonly path: string;
  readonly ticket: string | null;
  readonly contentType: string | null;
  readonly body: string;
}

// A move target of any version, older ones included: each path answers with a fixed status and
// body, and a path left out answers 404 as an older target does. With a signer, each answer is
// signed for the request it answers, as a target on this build signs it.
export function startStubMovePeer(
  answers: Readonly<Record<string, StubPeerAnswer>>,
  signer: Readonly<Pick<PeerSigner, 'issuer' | 'sign' | 'now'>> | null = null,
) {
  const received: ReceivedPeerRequest[] = [];

  const handleRequest = async (request: Request) => {
    const path = new URL(request.url).pathname;

    received.push({
      method: request.method,
      path,
      ticket: request.headers.get('imp-move-ticket'),
      contentType: request.headers.get('content-type'),
      body: await request.text(),
    });

    const answer = answers[path];

    const response =
      answer === undefined
        ? Response.json({ error: 'not found' }, { status: 404 })
        : Response.json(answer.body, {
            status: answer.status ?? 200,
            headers: { ...answer.headers },
          });

    return signer === null
      ? response
      : signPeerAnswer(
          signer,
          { method: request.method, targetUri: request.url, headers: request.headers },
          response,
        );
  };

  const ports = claimFreePorts(1);
  const port = ports.take();
  const server = Bun.serve({ hostname: '127.0.0.1', port, fetch: handleRequest });

  onTestFinished(async () => {
    await server.stop(true);
  });

  return {
    url: `http://127.0.0.1:${String(port)}`,
    received,
    stop: () => server.stop(true),
  };
}
