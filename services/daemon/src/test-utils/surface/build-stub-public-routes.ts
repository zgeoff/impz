import type { PublicRoutes } from '../../api/create-part-routes';

interface StubPublicCall {
  readonly request: Request;
  readonly end: () => void;
}

// Answers each request with an open event stream, and its work ends only when the test ends it.
export function buildStubPublicRoutes(options: Readonly<{ failure?: Error }> = {}) {
  const calls: StubPublicCall[] = [];

  const routes: PublicRoutes = {
    publicHttp: (request) => {
      if (options.failure !== undefined) {
        return Promise.reject(options.failure);
      }

      const ended = Promise.withResolvers<void>();

      calls.push({ request, end: ended.resolve });

      const response = new Response(new ReadableStream<Uint8Array>({ start: () => {} }), {
        headers: { 'content-type': 'text/event-stream' },
      });

      return Promise.resolve({ response, workEnd: ended.promise, probeCaller: null });
    },
    publicSocket: () => null,
    open: () => {
      throw new Error('This stub serves no socket.');
    },
  };

  return { ...routes, calls };
}
