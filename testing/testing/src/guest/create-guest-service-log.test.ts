import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { Socket } from 'node:net';
import { create } from '@bufbuild/protobuf';
import {
  FRAME_TYPES,
  LogCursorSchema,
  RequestSchema,
  buildFrameDecoder,
  decodeMessageFrame,
} from '@impz/agent-protocol';
import invariant from 'tiny-invariant';
import { createGuestServiceLog } from './create-guest-service-log';

function setupTest() {
  const log = createGuestServiceLog(12);

  onTestFinished(log.close);

  const socket = new Socket();

  onTestFinished(() => {
    socket.destroy();
  });

  const sent: Uint8Array[] = [];

  spyOn(socket, 'write').mockImplementation((bytes) => {
    sent.push(new Uint8Array(Buffer.from(bytes)));

    return true;
  });

  return { log, socket, sent };
}

test.each([
  [12, 3, 'two'],
  [12, 9, 'π\ntwo'],
  [75, 3, 'π\ntwo'],
] as const)('it resumes from inode %i and byte %i', (inode, offset, expected) => {
  const ctx = setupTest();

  ctx.log.write(Buffer.from('π\ntwo'));

  ctx.log.open(
    ctx.socket,
    create(RequestSchema, { op: 'services.logs', follow: true, cursor: { inode, offset } }),
  );

  const [, output, cursor] = buildFrameDecoder().push(Buffer.concat(ctx.sent));

  invariant(output?.type === FRAME_TYPES.stdout && cursor?.type === FRAME_TYPES.cursor);

  expect({
    text: new TextDecoder().decode(output.payload),
    cursor: decodeMessageFrame(LogCursorSchema, cursor),
  }).toStrictEqual({
    text: expected,
    cursor: create(LogCursorSchema, { inode: 12, offset: 6 }),
  });
});

test('it follows from the next byte when the caller asks for zero lines', () => {
  const ctx = setupTest();

  ctx.log.write(Buffer.from('old\n'));
  ctx.log.open(ctx.socket, create(RequestSchema, { op: 'services.logs', follow: true, lines: 0 }));
  ctx.log.write(Buffer.from('new\n'));

  const frames = buildFrameDecoder().push(Buffer.concat(ctx.sent));

  expect(frames.map((frame) => frame.type)).toStrictEqual([
    FRAME_TYPES.response,
    FRAME_TYPES.stdout,
    FRAME_TYPES.cursor,
  ]);

  expect(new TextDecoder().decode(frames[1]?.payload)).toBe('new\n');
});

test('it keeps the last 10 MiB in byte order as small writes wrap around', () => {
  const ctx = setupTest();
  const limit = 10 * 1024 * 1024;

  const bytes = new Uint8Array(limit);

  bytes.set([7, 8, 9], 4);
  ctx.log.write(bytes);
  ctx.log.write(Uint8Array.of(1, 2));
  ctx.log.write(Uint8Array.of(3, 4));

  const log = ctx.log.snapshot();

  expect(log.start).toBe(4);
  expect(log.bytes).toHaveLength(limit);
  expect(log.bytes.slice(0, 3)).toStrictEqual(Uint8Array.of(7, 8, 9));
  expect(log.bytes.slice(-4)).toStrictEqual(Uint8Array.of(1, 2, 3, 4));
});

test('it isolates restored log contents from subsequent writes', () => {
  const ctx = setupTest();

  ctx.log.write(Buffer.from('before'));

  const snapshot = ctx.log.snapshot();

  ctx.log.write(Buffer.from(' later'));

  const restored = createGuestServiceLog(12, snapshot);

  onTestFinished(restored.close);

  restored.write(Buffer.from(' again'));

  expect(new TextDecoder().decode(restored.snapshot().bytes)).toBe('before again');
});
