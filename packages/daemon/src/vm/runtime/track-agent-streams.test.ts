import { expect, spyOn, test } from 'bun:test';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { trackAgentStreams } from './track-agent-streams';

function setupTest() {
  return { streams: trackAgentStreams() };
}

test('#close destroys every open stream of the VM and leaves the streams of another VM', async () => {
  const ctx = setupTest();

  const first = new PassThrough();
  const second = new PassThrough();
  const other = new PassThrough();

  ctx.streams.add('v_1', first);
  ctx.streams.add('v_1', second);
  ctx.streams.add('v_2', other);

  const closed = Promise.all([once(first, 'close'), once(second, 'close')]);

  ctx.streams.close('v_1');

  await closed;

  expect([first.closed, second.closed, other.closed]).toStrictEqual([true, true, false]);
});

test('#close ends the open streams of a VM after another of its streams closed', async () => {
  const ctx = setupTest();

  const gone = new PassThrough();
  const open = new PassThrough();

  const goneClosed = once(gone, 'close');
  const openClosed = once(open, 'close');

  ctx.streams.add('v_1', gone);
  ctx.streams.add('v_1', open);
  gone.destroy();

  await goneClosed;

  const destroyGone = spyOn(gone, 'destroy');

  ctx.streams.close('v_1');

  await openClosed;

  expect({ destroysOfClosed: destroyGone.mock.calls.length, open: open.closed }).toStrictEqual({
    destroysOfClosed: 0,
    open: true,
  });
});
