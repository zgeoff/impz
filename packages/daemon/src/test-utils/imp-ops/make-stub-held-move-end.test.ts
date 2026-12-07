import { expect, mock, test } from 'bun:test';
import { MOVE_FRAMES, encodeJsonFrame } from '../../imp-ops/moves/move-frames';
import { MOVE_FINISH_HEADER, MOVE_PART_HEADER } from '../../imp-ops/moves/move-header';
import { TARGET_URL, setupMoveHosts } from './create-move-hosts';
import { makeStubHeldMoveEnd } from './make-stub-held-move-end';

function setupTest() {
  return setupMoveHosts();
}

test('it forwards the first part without its END frame', async () => {
  const ctx = await setupTest();

  const onHeld = mock(() => {});
  const frames = encodeJsonFrame(MOVE_FRAMES.header, { name: 'dev' });
  const endFrame = encodeJsonFrame(MOVE_FRAMES.end, {});
  const forwarded = Promise.withResolvers<Request | undefined>();

  await makeStubHeldMoveEnd(onHeld)(
    new Request(`${TARGET_URL}/move/receive`, {
      method: 'POST',
      headers: { [MOVE_PART_HEADER]: '0' },
      body: new Blob([frames, endFrame]),
    }),
    (replacement) => {
      forwarded.resolve(replacement);

      return Promise.resolve(new Response(null, { status: 202 }));
    },
    ctx.hookHosts,
  );

  const replacement = await forwarded.promise;
  const body = await replacement?.bytes();

  expect(body).toStrictEqual(frames);
  expect(onHeld).not.toHaveBeenCalled();
});

test('it holds the finish request until the source gives up on it', async () => {
  const ctx = await setupTest();

  const onHeld = mock(() => {});

  const controller = new AbortController();

  const held = makeStubHeldMoveEnd(onHeld)(
    new Request(`${TARGET_URL}/move/receive`, {
      method: 'POST',
      headers: { [MOVE_FINISH_HEADER]: '1' },
      signal: controller.signal,
    }),
    () => Promise.resolve(new Response(null, { status: 204 })),
    ctx.hookHosts,
  );

  controller.abort(new Error('the source gave up on the finish'));

  expect(held).rejects.toThrowWithMessage(Error, 'the source gave up on the finish');
  expect(onHeld).toHaveBeenCalledOnce();
});

test('it forwards any other request as sent', async () => {
  const ctx = await setupTest();

  const onHeld = mock(() => {});

  const response = await makeStubHeldMoveEnd(onHeld)(
    new Request(`${TARGET_URL}/move/commit`, { method: 'POST' }),
    () => Promise.resolve(new Response(null, { status: 204 })),
    ctx.hookHosts,
  );

  expect(response.status).toBe(204);
  expect(onHeld).not.toHaveBeenCalled();
});
