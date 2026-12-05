import { expect, test } from 'bun:test';
import { collectMirrorCopies } from './collect-mirror-copies.ts';

test('#collectMirrorCopies copies a Dockerfile base to the mirror, by digest', () => {
  expect(
    collectMirrorCopies([
      `FROM ghcr.io/zgeoff/impz-mirror/library/busybox:1.37@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n`,
    ]),
  ).toStrictEqual([
    {
      source: `docker.io/library/busybox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
      destination: `ghcr.io/zgeoff/impz-mirror/library/busybox:1.37@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
    },
  ]);
});

test('#collectMirrorCopies lists an image named twice once, in sorted order', () => {
  const copies = collectMirrorCopies([
    `'ghcr.io/zgeoff/impz-mirror/oven/bun:1.4.4@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'`,
    `'ghcr.io/zgeoff/impz-mirror/library/alpine:3.20@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' 'ghcr.io/zgeoff/impz-mirror/oven/bun:1.4.4@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'`,
  ]);

  expect(copies.map((copy) => copy.destination)).toStrictEqual([
    `ghcr.io/zgeoff/impz-mirror/library/alpine:3.20@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
    `ghcr.io/zgeoff/impz-mirror/oven/bun:1.4.4@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
  ]);
});

test('#collectMirrorCopies ignores an image that is no part of the mirror', () => {
  expect(
    collectMirrorCopies([
      `FROM ghcr.io/zgeoff/imp-base:8.0.0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nFROM busybox:1.37\n`,
    ]),
  ).toStrictEqual([]);
});

test('#collectMirrorCopies ignores a mirror image with no digest', () => {
  expect(
    collectMirrorCopies(['FROM ghcr.io/zgeoff/impz-mirror/library/busybox:1.37\n']),
  ).toStrictEqual([]);
});

test('#collectMirrorCopies reads every reference of the committed mirror list', async () => {
  const list = await Bun.file(`${import.meta.dir}/mirrored-images.txt`).text();

  const references = list.split('\n').filter((line) => line !== '' && !line.startsWith('#'));

  expect(collectMirrorCopies([list]).map((copy) => copy.destination)).toStrictEqual(
    references.toSorted((first, second) => first.localeCompare(second)),
  );
});
