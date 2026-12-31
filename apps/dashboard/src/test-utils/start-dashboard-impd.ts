import { createImpClient } from '@impz/client';
import { network } from '@impz/shared/test-utils/network';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpd, TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { ignoreRejection } from '@zgeoff/std';
import { HttpResponse, http } from 'msw';
import { IMPD_ORIGIN } from './impd-origin';
import { teeFirstChunk } from './tee-first-chunk';

export interface DashboardImpd {
  readonly harness: TestImpd;
  readonly logIn: (token?: string) => Promise<void>;
  readonly waitForEventStream: () => Promise<void>;
  readonly dropConnections: () => void;

  // the next request to the path reaches impd, and its answer never reaches the page
  readonly loseNextAnswer: (path: string) => void;

  // the status of each response impd gave the page, in order
  readonly answeredStatuses: readonly number[];
}

const EVENT_STREAM_PATH = '/rpc/events/stream';

// A browser keeps the session cookie that impd sets and sends it back to
// impd's origin, but Bun's fetch keeps no cookies, so the route keeps them.
export async function startDashboardImpd(
  stack: Readonly<AsyncDisposableStack>,
  options: Readonly<TestImpdOptions> = {},
): Promise<DashboardImpd> {
  const harness = await startTestImpd(stack, options);

  const cookies = new Map<string, string>();

  const answeredStatuses: number[] = [];
  const streamed = Promise.withResolvers<Error | null>();
  const drops = { controller: new AbortController() };

  const lostPaths = new Set<string>();

  network.use(
    http.all(`${IMPD_ORIGIN}/*`, async (info) => {
      const request = new Request(info.request);

      if (cookies.size > 0) {
        request.headers.set('cookie', formatCookies(cookies));
      }

      const isLost = lostPaths.delete(new URL(request.url).pathname);
      const dropped = Promise.withResolvers<null>();
      const drop = drops.controller.signal;

      drop.addEventListener('abort', () => {
        dropped.resolve(null);
      });

      const response = await Promise.race([harness.impd.api.app.handle(request), dropped.promise]);

      if (response === null || isLost) {
        return HttpResponse.error();
      }

      answeredStatuses.push(response.status);

      for (const header of response.headers.getSetCookie()) {
        const cookie = Bun.Cookie.parse(header);

        if (cookie.isExpired()) {
          cookies.delete(cookie.name);
        } else {
          cookies.set(cookie.name, cookie.value);
        }
      }

      if (new URL(request.url).pathname !== EVENT_STREAM_PATH) {
        return response;
      }

      // impd takes a stream's place in its event log before it sends the stream's
      // first bytes, so an event written after them reaches the page
      const teed = teeFirstChunk(response);

      streamed.resolve(teed.firstChunk);

      return dropOnAbort(teed.response, drop);
    }),
  );

  const waitForEventStream = async (): Promise<void> => {
    const failure = await streamed.promise;

    if (failure !== null) {
      throw new Error('the event stream failed before its first chunk', { cause: failure });
    }
  };

  // ends each request with no answer and each open event stream, as an impd that dies does
  const dropConnections = (): void => {
    drops.controller.abort();

    drops.controller = new AbortController();
  };

  const loseNextAnswer = (path: string): void => {
    lostPaths.add(path);
  };

  return { harness, logIn, waitForEventStream, dropConnections, loseNextAnswer, answeredStatuses };
}

function formatCookies(cookies: ReadonlyMap<string, string>): string {
  return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
}

function dropOnAbort(response: Response, signal: AbortSignal): Response {
  if (response.body === null) {
    return response;
  }

  const relay = new TransformStream<Uint8Array, Uint8Array>();

  ignoreRejection(
    runRelay(response.body, relay.writable, signal),
    'the relay ends with its response, whose reader gets the error',
  );

  return new Response(relay.readable, response);
}

async function runRelay(
  body: ReadableStream<Uint8Array>,
  writable: WritableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<void> {
  try {
    await body.pipeTo(writable, { signal });
  } catch {
    // the drop errors the page's side of the relay
  }
}

async function logIn(token = TEST_TOKEN): Promise<void> {
  await createImpClient({ url: IMPD_ORIGIN }).auth.login({ token });
}
