import { expect, test } from 'bun:test';
import { checkRenovateMirrors } from './check-renovate-mirrors';

test.each([
  ['a FROM line', 'FROM mirror.gcr.io/library/busybox:1.38@sha256:abc\n'],
  [
    'a FROM line with a platform',
    'FROM --platform=linux/amd64 mirror.gcr.io/library/busybox:1.38\n',
  ],
  ['a staged FROM line', 'FROM mirror.gcr.io/library/busybox:1.38 AS build\n'],
])('it passes %s whose image has its Docker Hub override', (_kind, text) => {
  const renovateConfig = {
    packageRules: [
      {
        matchDatasources: ['docker'],
        matchPackageNames: ['mirror.gcr.io/library/busybox'],
        overridePackageName: 'busybox',
      },
    ],
  };

  expect(checkRenovateMirrors([{ path: 'Dockerfile', text }], renovateConfig)).toStrictEqual([]);
});

test('it passes a syntax line whose frontend has its Docker Hub override', () => {
  const renovateConfig = {
    packageRules: [
      {
        matchDatasources: ['docker'],
        matchPackageNames: ['mirror.gcr.io/docker/dockerfile'],
        overridePackageName: 'docker/dockerfile',
      },
    ],
  };

  expect(
    checkRenovateMirrors(
      [
        {
          path: 'host/Dockerfile',
          text: '# syntax=mirror.gcr.io/docker/dockerfile:1.29@sha256:abc\n',
        },
      ],
      renovateConfig,
    ),
  ).toStrictEqual([]);
});

test('it reports a mirrored image with no package rule, with its file and line', () => {
  expect(
    checkRenovateMirrors(
      [
        {
          path: 'host/Dockerfile',
          text: '# syntax=mirror.gcr.io/docker/dockerfile:1.29@sha256:abc\nFROM mirror.gcr.io/library/alpine:3.24\n',
        },
      ],
      { packageRules: [] },
    ),
  ).toStrictEqual([
    {
      file: 'host/Dockerfile',
      line: 1,
      message:
        'renovate.json needs a docker package rule for mirror.gcr.io/docker/dockerfile with overridePackageName "docker/dockerfile"',
    },
    {
      file: 'host/Dockerfile',
      line: 2,
      message:
        'renovate.json needs a docker package rule for mirror.gcr.io/library/alpine with overridePackageName "alpine"',
    },
  ]);
});

test.each([
  [
    'a rule for another datasource',
    {
      matchDatasources: ['npm'],
      matchPackageNames: ['mirror.gcr.io/library/alpine'],
      overridePackageName: 'alpine',
    },
  ],
  [
    'a rule that looks up the wrong name',
    {
      matchDatasources: ['docker'],
      matchPackageNames: ['mirror.gcr.io/library/alpine'],
      overridePackageName: 'library/alpine',
    },
  ],
  [
    'a rule with no override',
    { matchDatasources: ['docker'], matchPackageNames: ['mirror.gcr.io/library/alpine'] },
  ],
])('it reports a mirrored image whose only rule is %s', (_kind, rule) => {
  expect(
    checkRenovateMirrors(
      [{ path: 'Dockerfile', text: 'FROM mirror.gcr.io/library/alpine:3.24\n' }],
      { packageRules: [rule] },
    ),
  ).toStrictEqual([
    {
      file: 'Dockerfile',
      line: 1,
      message:
        'renovate.json needs a docker package rule for mirror.gcr.io/library/alpine with overridePackageName "alpine"',
    },
  ]);
});

test('it passes a Dockerfile that pulls from no mirror', () => {
  expect(
    checkRenovateMirrors(
      [
        {
          path: 'Dockerfile',
          text: 'FROM ghcr.io/zgeoff/imp-base:1@sha256:abc\n# mirror.gcr.io/library/alpine\n',
        },
      ],
      {},
    ),
  ).toStrictEqual([]);
});
