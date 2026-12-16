import { expect, mock, test } from 'bun:test';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { buildSlowCommitStorage } from './build-slow-commit-storage';

test('it renames an artifact only after the delay, and keeps the rest of the storage', async () => {
  const renameArtifact = mock<StorageBackend['renameArtifact']>(() => Promise.resolve());
  const slow = buildSlowCommitStorage({ renameArtifact, kind: 'xfs' }, 20);
  const startedAtMs = performance.now();

  await slow.renameArtifact('stage', 'artifact');

  expect({
    kind: slow.kind,
    waitedMs: performance.now() - startedAtMs,
    calls: renameArtifact.mock.calls,
  }).toStrictEqual({
    kind: 'xfs',
    waitedMs: expect.toBeWithin(19, 1000),
    calls: [['stage', 'artifact']],
  });
});
