import { expect, test } from 'bun:test';
import { requireNoRedirect } from './require-no-redirect';

test.each([200, 204, 400, 404, 503])('it passes an answer of status %d', async (status) => {
  await expect(requireNoRedirect(new Response(null, { status }))).toResolve();
});

test.each([301, 302, 303, 307, 308])(
  'it rejects a redirect of status %d as an unexpected answer with that status',
  async (status) => {
    const response = new Response(null, {
      status,
      headers: { location: 'http://other.test/rpc/system/info' },
    });

    await expect(requireNoRedirect(response)).rejects.toMatchObject({
      code: 'UNEXPECTED_ANSWER',
      message: `impd answered with ${String(status)}`,
      cause: { response: { status } },
    });
  },
);

test('it rejects a redirect that a browser hides as an unexpected answer with status 0', async () => {
  const response = Object.defineProperties(new Response(null), {
    type: { value: 'opaqueredirect' },
    status: { value: 0 },
  });

  await expect(requireNoRedirect(response)).rejects.toMatchObject({
    code: 'UNEXPECTED_ANSWER',
    message: 'impd answered with a redirect',
    cause: { response: { status: 0 } },
  });
});

test('it rejects a redirect without waiting for a stalled stream cancellation', async () => {
  const started = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();

  const body = new ReadableStream<Uint8Array>({
    cancel: () => {
      started.resolve();

      return cleanup.promise;
    },
  });

  const response = new Response(body, { status: 307 });

  const refusal = requireNoRedirect(response);

  await started.promise;

  const observed = Promise.race([refusal, Promise.resolve('still waiting')]);

  cleanup.resolve();

  await expect(observed).rejects.toMatchObject({ code: 'UNEXPECTED_ANSWER' });
});
