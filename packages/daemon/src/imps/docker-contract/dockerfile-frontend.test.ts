import { expect, test } from 'bun:test';
import { DOCKERFILE_FRONTEND } from './dockerfile-frontend';

test('it pins the frontend that host/Dockerfile names on its syntax line', async () => {
  const dockerfile = await Bun.file(
    new URL('../../../../../host/Dockerfile', import.meta.url),
  ).text();

  // the Dockerfile pulls the frontend from the repo's mirror of the same pinned image
  expect(dockerfile).toStartWith(`# syntax=ghcr.io/zgeoff/impz-mirror/${DOCKERFILE_FRONTEND}\n`);
});
