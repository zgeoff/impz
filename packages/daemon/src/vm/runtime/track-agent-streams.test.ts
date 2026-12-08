import { expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { trackAgentStreams } from './track-agent-streams';

function setupTest() {
  return { streams: trackAgentStreams() };
}

test('#close destroys every open stream of the VM and leaves the streams of another VM', () => {
  const ctx = setupTest();

  const first = new PassThrough();
  const second = new PassThrough();
  const other = new PassThrough();

  ctx.streams.add('v_1', first);
  ctx.streams.add('v_1', second);
  ctx.streams.add('v_2', other);
  ctx.streams.close('v_1');

  expect([first.destroyed, second.destroyed, other.destroyed]).toStrictEqual([true, true, false]);
});

test('#close leaves alone a stream that has closed already', () => {
  const ctx = setupTest();

  const stream = new PassThrough();

  ctx.streams.add('v_1', stream);
  stream.destroy();

  expect(() => {
    ctx.streams.close('v_1');
  }).not.toThrow();
});
