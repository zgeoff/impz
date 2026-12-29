import * as z from 'zod';

const IdentifierSchema = z.object({ type: z.literal('dns'), value: z.string() });
const OrderPayloadSchema = z.object({ identifiers: z.array(IdentifierSchema) });
const JwsSchema = z.object({ payload: z.string() });

export function startStubAcmeServer(
  stack: Readonly<AsyncDisposableStack>,
  options: Readonly<{
    challengeTypes: readonly string[];
    unanswered?: string;
    certificatePem?: string;
  }>,
) {
  const unexpected: string[] = [];
  const held: string[] = [];
  const orders: { value: string }[][] = [];
  const nonces = { count: 0 };

  const readNonce = (): Record<string, string> => {
    nonces.count += 1;

    return { 'replay-nonce': `nonce-${String(nonces.count)}` };
  };

  const handleRequest = async (request: Request) => {
    const url = new URL(request.url);

    const path = url.pathname;
    const call = `${request.method} ${path}`;

    if (call === options.unanswered) {
      held.push(call);

      return Promise.withResolvers<Response>().promise;
    }

    if (call === 'GET /dir') {
      return Response.json({
        newNonce: `${url.origin}/new-nonce`,
        newAccount: `${url.origin}/new-account`,
        newOrder: `${url.origin}/new-order`,
      });
    }

    if (call === 'HEAD /new-nonce') {
      return new Response(null, { status: 200, headers: readNonce() });
    }

    if (call === 'POST /new-account') {
      return Response.json(
        { status: 'valid' },
        { status: 201, headers: { ...readNonce(), location: `${url.origin}/account/1` } },
      );
    }

    if (call === 'POST /new-order') {
      const body: unknown = await request.json();

      const jws = JwsSchema.parse(body);
      const payload: unknown = JSON.parse(Buffer.from(jws.payload, 'base64url').toString());
      const identifiers = OrderPayloadSchema.parse(payload).identifiers;

      orders.push(identifiers);

      return Response.json(
        {
          status: 'pending',
          identifiers,
          authorizations: identifiers.map(
            (_, index) => `${url.origin}/authz/${String(orders.length)}/${String(index)}`,
          ),
          finalize: `${url.origin}/finalize/${String(orders.length)}`,
        },
        {
          status: 201,
          headers: { ...readNonce(), location: `${url.origin}/order/${String(orders.length)}` },
        },
      );
    }

    const authz = /^\/authz\/(?<order>\d+)\/(?<index>\d+)$/v.exec(path)?.groups;
    const identifier = orders[Number(authz?.['order']) - 1]?.[Number(authz?.['index'])];

    if (request.method === 'POST' && identifier !== undefined) {
      // RFC 8555 7.1.4: a wildcard's authorization names its base domain.
      const isWildcard = identifier.value.startsWith('*.');

      return Response.json(
        {
          status: 'pending',
          identifier: { type: 'dns', value: identifier.value.replace(/^\*\./v, '') },
          ...(isWildcard && { wildcard: true }),
          challenges: options.challengeTypes.map((type, index) => ({
            type,
            status: 'pending',
            url: `${url.origin}/challenge${path.slice('/authz'.length)}/${String(index)}`,
            token: `token-${String(index)}`,
          })),
        },
        { headers: readNonce() },
      );
    }

    if (request.method === 'POST' && options.certificatePem !== undefined) {
      if (path.startsWith('/challenge/')) {
        return Response.json({ status: 'valid', url: url.href }, { headers: readNonce() });
      }

      if (path.startsWith('/finalize/')) {
        return Response.json(
          { status: 'valid', certificate: `${url.origin}/certificate` },
          { headers: readNonce() },
        );
      }

      if (path === '/certificate') {
        return new Response(options.certificatePem, { headers: readNonce() });
      }
    }

    unexpected.push(call);

    return new Response(`the stub ACME server does not model ${call}`, { status: 500 });
  };

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: handleRequest,
  });

  stack.defer(() => server.stop(true));

  const port = server.port ?? 0;

  return { directoryUrl: `http://127.0.0.1:${String(port)}/dir`, unexpected, held };
}
