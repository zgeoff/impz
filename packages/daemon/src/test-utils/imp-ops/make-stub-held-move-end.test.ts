import { expect, mock, test } from 'bun:test';
import { MOVE_FRAMES, encodeJsonFrame } from '../../imp-ops/moves/move-frames';
import { MOVE_PART_HEADER } from '../../imp-ops/moves/move-header';
import { TARGET_URL, setupMoveHosts } from './create-move-hosts';
import { makeStubHeldMoveEnd } from './make-stub-held-move-end';

function setupTest() {
  return setupMoveHosts();
}

test('it forwards the first part without its END frame and holds the stream open', async () => {
  const ctx = await setupTest();

  const onHeld = mock(() => {});

  const controller = new AbortController();

  const frames = encodeJsonFrame(MOVE_FRAMES.header, { name: 'dev' });
  const endFrame = encodeJsonFrame(MOVE_FRAMES.end, {});
  const forwarded = Promise.withResolvers<Request | undefined>();

  const sent = makeStubHeldMoveEnd(onHeld)(
    new Request(`${TARGET_URL}/move/receive`, {
      method: 'POST',
      headers: { [MOVE_PART_HEADER]: '0' },
      body: new Blob([frames, endFrame]),
      signal: controller.signal,
    }),
    (replacement) => {
      forwarded.resolve(replacement);

      return new Promise<Response>(() => {});
    },
    ctx,
  );

  const replacement = await forwarded.promise;

  const reader = replacement?.body?.getReader();

  const first = await reader?.read();

  controller.abort(new Error('the source gave up on the part'));

  expect(first?.value).toStrictEqual(frames);
  expect(onHeld).toHaveBeenCalledOnce();
  expect(reader?.read()).rejects.toThrowWithMessage(Error, 'the source gave up on the part');
  expect(Bun.peek.status(sent)).toBe('pending');
});

test('it forwards any other request as sent', async () => {
  const ctx = await setupTest();

  const onHeld = mock(() => {});

  const response = await makeStubHeldMoveEnd(onHeld)(
    new Request(`${TARGET_URL}/move/commit`, { method: 'POST' }),
    () => Promise.resolve(new Response(null, { status: 204 })),
    ctx,
  );

  expect(response.status).toBe(204);
  expect(onHeld).not.toHaveBeenCalled();
});
