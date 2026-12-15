import { expect, test } from 'bun:test';
import { toStreamForm } from './to-stream-form';

test('it gives a sealed move-disk with a recorded stream the stream as its one part', () => {
  const form = toStreamForm({
    id: 'md-1',
    kind: 'move-disk',
    storage_key: 'md-1',
    parts: '["disk"]',
    digest: `sha256:${'a'.repeat(64)}`,
    part_digests: JSON.stringify({
      configDigest: `sha256:${'c'.repeat(64)}`,
      parts: {
        disk: { digest: `sha256:${'d'.repeat(64)}`, sizeBytes: 4096 },
        'zfs-stream': { digest: `sha256:${'e'.repeat(64)}`, sizeBytes: 900 },
      },
    }),
    meta: null,
    parent_id: null,
    origin_imp_id: null,
    source_digest: null,
    size_bytes: 4096,
    state: 'ready',
    created_at: 1,
    last_used_at: 1,
    seal_deferred: 0,
    seal_error: null,
    seal_failures: 0,
    seal_retry_at: null,
  });

  const parsed: unknown = JSON.parse(form?.part_digests ?? 'null');

  expect({ parts: form?.parts, digest: form?.digest, parsed }).toStrictEqual({
    parts: '["zfs-stream"]',
    digest: expect.toSatisfy(
      (digest: string) =>
        /^sha256:[\da-f]{64}$/v.test(digest) && digest !== `sha256:${'a'.repeat(64)}`,
    ),
    parsed: {
      configDigest: expect.stringMatching(/^sha256:[\da-f]{64}$/v),
      parts: { 'zfs-stream': { digest: `sha256:${'e'.repeat(64)}`, sizeBytes: 900 } },
    },
  });
});

test.each([
  ['a move-disk with no recorded stream', 'move-disk', `sha256:${'a'.repeat(64)}`],
  ['an unsealed move-disk', 'move-disk', null],
  ['a sleep', 'sleep', `sha256:${'a'.repeat(64)}`],
] as const)('it gives no stream form for %s', (_label, kind, digest) => {
  const form = toStreamForm({
    id: 'md-1',
    kind,
    storage_key: 'md-1',
    parts: '["disk"]',
    digest,
    part_digests: JSON.stringify({
      configDigest: `sha256:${'c'.repeat(64)}`,
      parts: { disk: { digest: `sha256:${'d'.repeat(64)}`, sizeBytes: 4096 } },
    }),
    meta: null,
    parent_id: null,
    origin_imp_id: null,
    source_digest: null,
    size_bytes: 4096,
    state: 'ready',
    created_at: 1,
    last_used_at: 1,
    seal_deferred: 0,
    seal_error: null,
    seal_failures: 0,
    seal_retry_at: null,
  });

  expect(form).toBeNull();
});
