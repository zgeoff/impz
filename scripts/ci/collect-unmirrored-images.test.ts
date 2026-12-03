import { expect, test } from 'bun:test';
import { collectUnmirroredImages } from './collect-unmirrored-images.ts';

test('#collectUnmirroredImages accepts a Dockerfile whose every base is in the mirror', () => {
  const text = [
    `# syntax=ghcr.io/zgeoff/impz-mirror/docker/dockerfile:1.28@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`,
    `FROM ghcr.io/zgeoff/impz-mirror/oven/bun:1.4.4@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb AS bun`,
    'FROM bun AS compile',
    'FROM scratch AS files',
    '',
  ].join('\n');

  expect(collectUnmirroredImages([{ path: 'host/Dockerfile', text }])).toStrictEqual([]);
});

test('#collectUnmirroredImages names a base on Docker Hub, with or without a digest', () => {
  const text = [
    `FROM golang:1.26@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb AS build`,
    `FROM --platform=linux/amd64 docker.io/library/busybox:1.38@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`,
    '',
  ].join('\n');

  expect(collectUnmirroredImages([{ path: 'fixtures/Dockerfile', text }])).toStrictEqual([
    `fixtures/Dockerfile: golang:1.26@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`,
    `fixtures/Dockerfile: docker.io/library/busybox:1.38@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`,
  ]);
});

test('#collectUnmirroredImages names a mirror base that no digest pins', () => {
  expect(
    collectUnmirroredImages([
      {
        path: 'images/base/Dockerfile',
        text: 'FROM ghcr.io/zgeoff/impz-mirror/library/ubuntu:26.04\n',
      },
    ]),
  ).toStrictEqual(['images/base/Dockerfile: ghcr.io/zgeoff/impz-mirror/library/ubuntu:26.04']);
});

test('#collectUnmirroredImages names a syntax frontend on Docker Hub', () => {
  expect(
    collectUnmirroredImages([
      {
        path: 'host/Dockerfile',
        text: `# syntax=docker/dockerfile:1.28@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\nFROM scratch\n`,
      },
    ]),
  ).toStrictEqual([
    `host/Dockerfile: docker/dockerfile:1.28@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`,
  ]);
});

test('#collectUnmirroredImages reads each quoted digest reference of a TypeScript file', () => {
  const text = [
    'export const IMAGES = {',
    `  a: 'ghcr.io/zgeoff/impz-mirror/library/alpine:3.20@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',`,
    `  b: 'mirror.gcr.io/library/busybox:1.37@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',`,
    "  c: 'a string that is no image',",
    '};',
    '',
  ].join('\n');

  expect(collectUnmirroredImages([{ path: 'src/images.ts', text }])).toStrictEqual([
    `src/images.ts: mirror.gcr.io/library/busybox:1.37@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`,
  ]);
});
