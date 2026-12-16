import { expect, test } from 'bun:test';
import { addStreamDigest } from './add-stream-digest';
import { buildPartDigests } from './build-part-digests';
import { parsePartDigests } from './parse-part-digests';

test('it adds the stream entry beside the disk entry and keeps the config digest', () => {
  const disk = buildPartDigests(
    ['disk'],
    [{ sha256: 'a'.repeat(64), sizeBytes: 4096 }],
    'sha256:c',
  );

  const text = addStreamDigest(disk, { digest: `sha256:${'b'.repeat(64)}`, sizeBytes: 9000 });

  expect(parsePartDigests(text, ['disk', 'zfs-stream'])).toStrictEqual({
    configDigest: 'sha256:c',
    parts: {
      disk: { digest: `sha256:${'a'.repeat(64)}`, sizeBytes: 4096 },
      'zfs-stream': { digest: `sha256:${'b'.repeat(64)}`, sizeBytes: 9000 },
    },
  });
});
