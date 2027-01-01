import { expect, test } from 'bun:test';
import { generateEd25519Key } from './generate-ed25519-key';

test('it makes the key again when the first one does not read back', () => {
  const readable = generateEd25519Key();
  const pairs = [{ private: 'garbage', public: 'garbage' }, readable];
  const made = generateEd25519Key(() => pairs.shift() ?? readable);

  expect(made).toBe(readable);
});

test('it gives up after 16 keys that do not read back', () => {
  const tries = { count: 0 };

  const createKey = () =>
    generateEd25519Key(() => {
      tries.count += 1;

      return { private: 'garbage', public: 'garbage' };
    });

  expect(createKey).toThrowWithMessage(Error, 'no readable ed25519 key in 16 attempts');
  expect(tries.count).toBe(16);
});
