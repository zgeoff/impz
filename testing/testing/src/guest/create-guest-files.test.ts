import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { Socket } from 'node:net';
import { create } from '@bufbuild/protobuf';
import {
  ErrorResponseSchema,
  RequestSchema,
  buildFrameDecoder,
  decodeMessageFrame,
} from '@impz/agent-protocol';
import { FILE_DATA_MAX_BYTES } from '@impz/api';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import invariant from 'tiny-invariant';
import { startTestImpd } from '../start-test-impd';
import { createGuestFiles } from './create-guest-files';

async function setupTest() {
  const impd = await startTestImpd();

  onTestFinished(impd.stop);

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  return impd;
}

test('it keeps files through sleep and wake', async () => {
  const ctx = await setupTest();

  await ctx.client.files.write({ name: 'box', path: 'notes/draft', content: 'first' });
  await ctx.client.imps.sleep({ name: 'box' });
  await ctx.client.imps.wake({ name: 'box' });

  const result = await ctx.client.files.remove({ name: 'box', path: 'notes/draft' });

  expect(result).toStrictEqual({ removed: true });
});

test('it drops files when the imp stops and boots again', async () => {
  const ctx = await setupTest();

  await ctx.client.files.write({ name: 'box', path: 'notes/draft', content: 'first' });
  await ctx.client.imps.stop({ name: 'box' });
  await ctx.client.imps.start({ name: 'box' });

  const result = await ctx.client.files.remove({ name: 'box', path: 'notes/draft' });

  expect(result).toStrictEqual({ removed: false });
});

test('it keeps files separate between imps', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'shed', image: 'ubuntu' });

  await ctx.client.files.write({ name: 'box', path: 'draft', content: '' });

  const result = await ctx.client.files.remove({ name: 'shed', path: 'draft' });

  expect(result).toStrictEqual({ removed: false });
});

test('it reports a second removal as missing', async () => {
  const ctx = await setupTest();

  await ctx.client.files.write({ name: 'box', path: 'draft', content: '' });
  await ctx.client.files.remove({ name: 'box', path: 'draft' });

  const result = await ctx.client.files.remove({ name: 'box', path: 'draft' });

  expect(result).toStrictEqual({ removed: false });
});

test.each([
  { existing: 'notes', path: 'notes/draft' },
  { existing: 'notes/draft', path: 'notes' },
])('it refuses a write to $path when $existing is a file', async (row) => {
  const ctx = await setupTest();

  await ctx.client.files.write({ name: 'box', path: row.existing, content: 'first' });

  await expect(
    ctx.client.files.write({ name: 'box', path: row.path, content: 'second' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it refuses to remove an empty directory after removing its last file', async () => {
  const ctx = await setupTest();

  await ctx.client.files.write({ name: 'box', path: 'notes/draft', content: 'first' });
  await ctx.client.files.remove({ name: 'box', path: 'notes/draft' });

  await expect(ctx.client.files.remove({ name: 'box', path: 'notes' })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('it replaces every byte of an existing file', () => {
  const files = createGuestFiles();

  const socket = new Socket();

  spyOn(socket, 'end').mockReturnValue(socket);

  files.handleRequest(
    socket,
    create(RequestSchema, { op: 'files.write', path: 'draft', data: new Uint8Array([1, 2, 3]) }),
  );

  files.handleRequest(
    socket,
    create(RequestSchema, { op: 'files.write', path: 'draft', data: new Uint8Array([0, 255]) }),
  );

  expect(files.findFile('draft')).toStrictEqual(new Uint8Array([0, 255]));
});

test.each([
  { path: '../draft', length: 0 },
  { path: 'draft', length: FILE_DATA_MAX_BYTES + 1 },
])('it refuses a direct write of $length bytes to $path', (row) => {
  const files = createGuestFiles();

  const socket = new Socket();

  const end = spyOn(socket, 'end').mockReturnValue(socket);

  files.handleRequest(
    socket,
    create(RequestSchema, { op: 'files.write', path: row.path, data: new Uint8Array(row.length) }),
  );

  const bytes: unknown = end.mock.calls[0]?.[0];

  invariant(bytes instanceof Uint8Array);

  const [frame] = buildFrameDecoder().push(bytes);

  invariant(frame);

  expect(decodeMessageFrame(ErrorResponseSchema, frame).error).toMatchObject({
    code: 'BAD_REQUEST',
  });
});
