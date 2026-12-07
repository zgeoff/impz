import { expect, test } from 'bun:test';
import { requireNoRedirect } from './require-no-redirect';

test.each([200, 204, 400, 404, 503])('it passes an answer of status %d', async (status) => {
  await expect(requireNoRedirect(new Response(null, { status }))).toResolve();
});

test.each([301, 302, 303, 307, 308])(
  'it rejects a redirect of status %d as an unexpected answer with that status',
  (status) => {
    const response = new Response(null, {
      status,
      headers: { location: 'http://other.test/rpc/system/info' },
    });

    expect(requireNoRedirect(response)).rejects.toMatchObject({
      code: 'UNEXPECTED_ANSWER',
      message: `impd answered with ${String(status)}`,
      cause: { response: { status } },
    });
  },
);
