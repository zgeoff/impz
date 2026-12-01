import { expect, test } from 'bun:test';
import { ImageSchema, ImageSourceSchema } from './image-schema';
import type { Image } from './image-schema';

test.each(['oci', 'imp'])('#ImageSourceSchema accepts the %s source', (input) => {
  expect(ImageSourceSchema.safeParse(input).data).toBe(input);
});

test('#ImageSourceSchema rejects the unknown source docker', () => {
  const result = ImageSourceSchema.safeParse('docker');

  expect(result.error?.issues).toPartiallyContain({ path: [], code: 'invalid_value' });
});

test('#ImageSchema accepts an image', () => {
  const payload = {
    id: 'img-1',
    name: 'base',
    ref: 'docker.io/library/alpine:3',
    digest: 'sha256:abc',
    source: 'oci',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    pinned: false,
    sizeBytes: 1_048_576,
  } as const;

  expect(ImageSchema.safeParse(payload).data).toStrictEqual({
    ...payload,
    arch: 'x86_64',
    aliases: [],
  });
});

test('#ImageSchema keeps the aliases of an image', () => {
  const payload = {
    id: 'img-1',
    name: 'base',
    ref: 'docker.io/library/alpine:3',
    digest: 'sha256:abc',
    source: 'oci',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    pinned: false,
    arch: 'arm64',
    aliases: ['agent', 'stable'],
    sizeBytes: 1_048_576,
  } satisfies Image;

  expect(ImageSchema.safeParse(payload).data).toStrictEqual(payload);
});

test('#ImageSchema rejects an alias that is not a valid name', () => {
  const result = ImageSchema.safeParse({
    id: 'img-1',
    name: 'base',
    ref: 'docker.io/library/alpine:3',
    digest: 'sha256:abc',
    source: 'oci',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    pinned: false,
    aliases: ['Agent'],
    sizeBytes: 1_048_576,
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['aliases', 0] });
});

test('#ImageSchema rejects a name that is not a valid name', () => {
  const result = ImageSchema.safeParse({
    id: 'img-1',
    name: 'Base',
    ref: 'docker.io/library/alpine:3',
    digest: 'sha256:abc',
    source: 'oci',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    pinned: false,
    sizeBytes: 1_048_576,
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['name'],
    message: 'must be a lowercase letter followed by up to 30 lowercase letters, digits or hyphens',
  });
});

test('#ImageSchema rejects a source outside the source list', () => {
  const result = ImageSchema.safeParse({
    id: 'img-1',
    name: 'base',
    ref: 'docker.io/library/alpine:3',
    digest: 'sha256:abc',
    source: 'docker',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    pinned: false,
    sizeBytes: 1_048_576,
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['source'], code: 'invalid_value' });
});

test('#ImageSchema rejects a negative size', () => {
  const result = ImageSchema.safeParse({
    id: 'img-1',
    name: 'base',
    ref: 'docker.io/library/alpine:3',
    digest: 'sha256:abc',
    source: 'oci',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    pinned: false,
    sizeBytes: -1,
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['sizeBytes'], code: 'too_small' });
});

test('#ImageSchema rejects a fractional size', () => {
  const result = ImageSchema.safeParse({
    id: 'img-1',
    name: 'base',
    ref: 'docker.io/library/alpine:3',
    digest: 'sha256:abc',
    source: 'oci',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    pinned: false,
    sizeBytes: 1.5,
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['sizeBytes'], code: 'invalid_type' });
});

test('#ImageSchema reads an image with no pin, as an older impd sends it, as unpinned', () => {
  const result = ImageSchema.safeParse({
    id: 'img-1',
    name: 'base',
    ref: 'docker.io/library/alpine:3',
    digest: 'sha256:abc',
    source: 'oci',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    sizeBytes: 1_048_576,
  });

  expect(result.data?.pinned).toBeFalse();
});

test('#ImageSchema rejects a pin that is not a boolean', () => {
  const result = ImageSchema.safeParse({
    id: 'img-1',
    name: 'base',
    ref: 'docker.io/library/alpine:3',
    digest: 'sha256:abc',
    source: 'oci',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    sizeBytes: 1_048_576,
    pinned: 'yes',
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['pinned'], code: 'invalid_type' });
});

test('#ImageSchema reads an image with no architecture, as an older impd sends it, as x86_64', () => {
  const result = ImageSchema.safeParse({
    id: 'img-1',
    name: 'base',
    ref: 'docker.io/library/alpine:3',
    digest: 'sha256:abc',
    source: 'oci',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    sizeBytes: 1_048_576,
  });

  expect(result.data?.arch).toBe('x86_64');
});

test('#ImageSchema rejects an architecture outside the guest architectures', () => {
  const result = ImageSchema.safeParse({
    id: 'img-1',
    name: 'base',
    ref: 'docker.io/library/alpine:3',
    digest: 'sha256:abc',
    source: 'oci',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    sizeBytes: 1_048_576,
    arch: 'amd64',
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['arch'], code: 'invalid_value' });
});
