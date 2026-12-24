import { expect, test } from 'bun:test';
import { createGuestStderr } from './create-guest-stderr';

test.each([
  ['adds the end a last line lacks', ['tar: no such file'], 'tar: no such file\n'],
  ['adds nothing after a whole line', ['tar: ', 'done\n'], 'tar: done\n'],
  ['adds nothing when the tool said nothing', [], ''],
  ['keeps the last byte through an empty write', ['tar: cut', ''], 'tar: cut\n'],
])('it %s', (_case, writes, expected) => {
  const written: Uint8Array[] = [];

  const stderr = createGuestStderr((data) => {
    written.push(data);
  });

  writes.forEach((text) => {
    stderr.write(new TextEncoder().encode(text));
  });

  stderr.end();

  expect(new TextDecoder().decode(Buffer.concat(written))).toBe(expected);
});
