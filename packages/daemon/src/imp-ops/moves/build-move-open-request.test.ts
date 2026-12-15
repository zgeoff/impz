import { expect, test } from 'bun:test';
import { buildMoveOpenRequest } from './build-move-open-request';

test('it offers the disk file alone with no stream estimate', () => {
  const request = buildMoveOpenRequest(
    { name: 'web', project: null },
    { bytes: 4096, diskBytes: 8192 },
  );

  expect(request).toStrictEqual({
    name: 'web',
    project: null,
    bytes: 4096,
    diskBytes: 8192,
    formats: ['disk'],
  });
});

test('it offers a stream beside the file, bounded by its estimate, on a host that sends streams', () => {
  const request = buildMoveOpenRequest(
    { name: 'web', project: 'forge' },
    { bytes: 4096, diskBytes: 8192, streamEstimateBytes: 1000 },
  );

  expect(request).toStrictEqual({
    name: 'web',
    project: 'forge',
    bytes: 4096,
    diskBytes: 8192,
    formats: ['disk', 'zfs-stream'],
    streamBytes: 1100 + 64 * 1024 * 1024,
  });
});
