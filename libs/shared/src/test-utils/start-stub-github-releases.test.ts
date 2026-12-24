import { expect, onTestFinished, test } from 'bun:test';
import { startStubGithubReleases } from './start-stub-github-releases';

test('it redirects /latest to the latest tag page', async () => {
  const releases = startStubGithubReleases({ latest: 'v1.2.3', assets: {} });

  const response = await fetch(`${releases.url}/latest`, { redirect: 'manual' });

  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe('/releases/tag/v1.2.3');
});

test('it redirects /latest to a /tag/ page when it stands for a mirror', async () => {
  const releases = startStubGithubReleases({ latest: 'v1.2.3', mirrorRedirect: true, assets: {} });

  const response = await fetch(`${releases.url}/latest`, { redirect: 'manual' });

  expect(response.headers.get('location')).toBe('/tag/v1.2.3');
});

test('it redirects /latest to the releases page when there is no release', async () => {
  const releases = startStubGithubReleases({ latest: null, assets: {} });

  const response = await fetch(`${releases.url}/latest`, { redirect: 'manual' });

  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe('/releases');
});

test('it answers on a tag page', async () => {
  const releases = startStubGithubReleases({ latest: 'v1.2.3', assets: {} });

  const response = await fetch(`${releases.url}/tag/v1.2.3`);

  expect(response.status).toBe(200);
});

test('it answers 204 on a tag page when it stands for a mirror with empty tag pages', async () => {
  const releases = startStubGithubReleases({ latest: 'v1.2.3', emptyTagPage: true, assets: {} });

  const response = await fetch(`${releases.url}/tag/v1.2.3`, { method: 'HEAD' });

  expect(response.status).toBe(204);
});

test('it serves an asset under its tag', async () => {
  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: { 'v1.2.3/SHA256SUMS': 'the sums' },
  });

  const response = await fetch(`${releases.url}/download/v1.2.3/SHA256SUMS`);
  const body = await response.text();

  expect(body).toBe('the sums');
});

test('it answers 429 on the first request of a rate-limited path, then serves it', async () => {
  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: { 'v1.2.3/SHA256SUMS': 'the sums' },
    pathsToRateLimitOnce: ['/download/v1.2.3/SHA256SUMS'],
  });

  const first = await fetch(`${releases.url}/download/v1.2.3/SHA256SUMS`);
  const second = await fetch(`${releases.url}/download/v1.2.3/SHA256SUMS`);

  expect({
    first: first.status,
    retryAfter: first.headers.get('retry-after'),
    second: await second.text(),
  }).toStrictEqual({ first: 429, retryAfter: '0', second: 'the sums' });
});

test('it asks a rate-limited client to wait the seconds it is given', async () => {
  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {},
    pathsToRateLimitOnce: ['/latest'],
    retryAfterSeconds: 86_400,
  });

  const response = await fetch(`${releases.url}/latest`, { redirect: 'manual' });

  expect(response.headers.get('retry-after')).toBe('86400');
});

test('it answers 404 for an asset it does not have', async () => {
  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: { 'v1.2.3/SHA256SUMS': 'the sums' },
  });

  const response = await fetch(`${releases.url}/download/v1.0.0/SHA256SUMS`);

  expect(response.status).toBe(404);
});

test('it records the path of each request in order', async () => {
  const releases = startStubGithubReleases({ latest: 'v1.2.3', assets: {} });

  await fetch(`${releases.url}/latest`);
  await fetch(`${releases.url}/download/v1.2.3/imp-linux-x64`);

  expect(releases.requests).toStrictEqual([
    '/latest',
    '/tag/v1.2.3',
    '/download/v1.2.3/imp-linux-x64',
  ]);
});

test('it stops serving when the test finishes', () => {
  const releases = startStubGithubReleases({ latest: 'v1.2.3', assets: {} });

  // Bun runs onTestFinished callbacks in registration order, so this runs after
  // the stub has stopped.
  onTestFinished(async () => {
    await expect(fetch(`${releases.url}/latest`)).rejects.toThrow();
  });
});
