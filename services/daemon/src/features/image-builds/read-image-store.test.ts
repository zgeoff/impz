import { expect, test } from 'bun:test';
import { readImageStore } from './read-image-store';

test.each([
  {
    store: 'containerd',
    title: 'an image whose ID is one of its RepoDigests',
    id: `sha256:${'a'.repeat(64)}`,
    repoDigests: [`busybox@sha256:${'a'.repeat(64)}`],
  },
  {
    store: 'classic',
    title: 'an image whose ID is none of its RepoDigests',
    id: `sha256:${'b'.repeat(64)}`,
    repoDigests: [`busybox@sha256:${'a'.repeat(64)}`],
  },
  {
    store: 'unknown',
    title: 'an image with no RepoDigests',
    id: `sha256:${'b'.repeat(64)}`,
    repoDigests: null,
  },
])('it reads the store $store for $title', (row) => {
  const store = readImageStore({
    Id: row.id,
    RepoDigests: row.repoDigests,
    Os: 'linux',
    Architecture: 'amd64',
    OnBuild: null,
  });

  expect(store).toBe(row.store);
});
