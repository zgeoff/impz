import { randomUUID } from 'node:crypto';
import { request as sendHttpRequest } from 'node:http';
import { networkInterfaces } from 'node:os';
import { claimFreePorts } from '@zgeoff/testing/process';
import { pickPrivateAddress } from './pick-private-address';

export interface PeerListener {
  readonly address: string;

  // the peer URL that the impd names itself by, which a signed call must target
  readonly url: string;

  // the settings that make a test impd listen at the URL and take a peer's call from this host
  readonly env: Readonly<Record<string, string>>;

  // a root token of this listener's own, because the API it serves is reachable off loopback
  readonly rootToken: string;

  // sends a request to the URL over node:http, which the test network refuses to pass on as a fetch
  readonly send: (request: Request) => Promise<Response>;
}

// A port on a private address of this host for a test impd's API, held until the test ends.
export function claimPeerListener(): PeerListener {
  const address = pickPrivateAddress(networkInterfaces());
  const port = claimFreePorts(1).take();
  const url = `http://${address}:${String(port)}`;

  return {
    address,
    url,
    env: {
      IMP_API_PORT: String(port),
      IMP_PEER_URL: url,
      IMP_E2E: '1',
      IMP_MOVE_TEST_CIDR: `${address}/32`,
    },
    rootToken: randomUUID(),
    send: sendOverHttp,
  };
}

async function sendOverHttp(request: Request): Promise<Response> {
  const buffer = await request.arrayBuffer();

  const body = new Uint8Array(buffer);

  const answered = Promise.withResolvers<Response>();

  const outgoing = sendHttpRequest(
    request.url,
    { method: request.method, headers: Object.fromEntries(request.headers) },
    (incoming) => {
      const chunks: Buffer[] = [];

      incoming.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });

      incoming.on('error', answered.reject);

      incoming.on('end', () => {
        const headers = new Headers();

        for (const [name, value] of Object.entries(incoming.headers)) {
          for (const each of [value ?? []].flat()) {
            headers.append(name, each);
          }
        }

        answered.resolve(
          new Response(Buffer.concat(chunks), {
            status: incoming.statusCode ?? 0,
            headers: [...headers],
          }),
        );
      });
    },
  );

  outgoing.on('error', answered.reject);
  outgoing.end(body);

  return answered.promise;
}
