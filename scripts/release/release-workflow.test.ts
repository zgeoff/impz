// oxlint-disable-next-line zgeoff/test-beside-module -- it tests .github/workflows/release.yml, and bun test never searches .github/ for a test beside it
import { expect, test } from 'bun:test';
import { z } from 'zod';

// actionlint ignores the queue key (.github/actionlint.yaml), and the shared workflow lint does not
// read it, so this test is the one check on the lock that the move of `latest` relies on.
test('it holds the latest job under one queued group that every release run shares', async () => {
  const text = await Bun.file(
    new URL('../../.github/workflows/release.yml', import.meta.url),
  ).text();

  const workflow: unknown = Bun.YAML.parse(text);

  expect(workflow).toMatchObject({
    jobs: {
      latest: { concurrency: { group: 'latest-tag', 'cancel-in-progress': false, queue: 'max' } },
    },
  });
});

test('it builds the arm64 assets on an arm64 runner, ahead of the assets job that adds them to the release', async () => {
  const text = await Bun.file(
    new URL('../../.github/workflows/release.yml', import.meta.url),
  ).text();

  const workflow: unknown = Bun.YAML.parse(text);

  expect(workflow).toMatchObject({
    jobs: {
      'assets-arm64': { 'runs-on': 'ubuntu-24.04-arm' },
      assets: { needs: 'assets-arm64' },
    },
  });

  expect(text).toInclude(
    `\${{ needs.assets-arm64.outputs.built == 'true' && 'arm64-assets' || '' }}`,
  );
});

test('it builds and checks the base image on a runner of each architecture, then joins the checked digests into the index', async () => {
  const text = await Bun.file(
    new URL('../../.github/workflows/release.yml', import.meta.url),
  ).text();

  const workflow: unknown = Bun.YAML.parse(text);

  expect(workflow).toMatchObject({
    jobs: {
      base: {
        'runs-on': `\${{ matrix.runner }}`,
        strategy: {
          matrix: {
            include: [
              { arch: 'x86_64', runner: 'ubuntu-latest' },
              { arch: 'arm64', runner: 'ubuntu-24.04-arm' },
            ],
          },
        },
      },
      'base-index': { needs: ['assets', 'base'] },
    },
  });
});

// A step that runs `bun run --cwd .release-tools` resolves a relative path under .release-tools/,
// while upload-artifact and download-artifact resolve it from the workspace.
test('it passes a file or folder path to a release tools step from the workspace root', async () => {
  const text = await Bun.file(
    new URL('../../.github/workflows/release.yml', import.meta.url),
  ).text();

  const stepSchema = z.object({
    run: z.string().optional(),
    env: z.record(z.string(), z.string()).optional(),
  });

  const jobSchema = z.object({ steps: z.array(stepSchema).optional() });
  const workflow = z.object({ jobs: z.record(z.string(), jobSchema) }).parse(Bun.YAML.parse(text));

  const paths = Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((step) => step.run?.includes('--cwd .release-tools') === true)
    .flatMap((step) =>
      Object.entries(step.env ?? {})
        .filter(([name]) => name.endsWith('_FILE') || name.endsWith('_DIR'))
        .map(([, value]) => value),
    );

  expect(paths).not.toBeEmpty();
  expect(paths).toSatisfyAll((path: string) => path.startsWith(`\${{ github.workspace }}/`));
});

test('it uploads the digest file each base leg writes, and joins the folder the index job downloads', async () => {
  const text = await Bun.file(
    new URL('../../.github/workflows/release.yml', import.meta.url),
  ).text();

  const workflow: unknown = Bun.YAML.parse(text);

  const pushStep = expect.objectContaining({
    name: 'Push image',
    env: expect.objectContaining({
      DIGEST_FILE: `\${{ github.workspace }}/base-digests/\${{ matrix.arch }}`,
    }),
  });

  const uploadStep = expect.objectContaining({
    name: 'Upload the digest',
    with: expect.objectContaining({ path: `base-digests/\${{ matrix.arch }}` }),
  });

  const downloadStep = expect.objectContaining({
    name: 'Download the digests',
    with: expect.objectContaining({ path: 'base-digests' }),
  });

  const joinStep = expect.objectContaining({
    name: 'Join the index',
    env: expect.objectContaining({ DIGESTS_DIR: `\${{ github.workspace }}/base-digests` }),
  });

  expect(workflow).toMatchObject({
    jobs: {
      base: { steps: expect.arrayContaining([pushStep, uploadStep]) },
      'base-index': { steps: expect.arrayContaining([downloadStep, joinStep]) },
    },
  });
});

test('it attests the digest of the joined index, not of either image', async () => {
  const text = await Bun.file(
    new URL('../../.github/workflows/release.yml', import.meta.url),
  ).text();

  const workflow: unknown = Bun.YAML.parse(text);

  const attestStep = expect.objectContaining({
    name: 'Attest image',
    with: expect.objectContaining({ 'subject-digest': `\${{ steps.join.outputs.digest }}` }),
  });

  expect(workflow).toMatchObject({
    jobs: { 'base-index': { steps: expect.arrayContaining([attestStep]) } },
  });
});

test('it runs each release step as one script that the release tools hold', async () => {
  const text = await Bun.file(
    new URL('../../.github/workflows/release.yml', import.meta.url),
  ).text();

  const workflow: unknown = Bun.YAML.parse(text);

  const arm64Step = expect.objectContaining({
    name: 'Build arm64 assets',
    run: expect.stringContaining('release:build-arm64-assets arm64-assets'),
  });

  const planStep = expect.objectContaining({
    name: 'Plan',
    env: expect.objectContaining({ ARCH: `\${{ matrix.arch }}` }),
  });

  const checkStep = expect.objectContaining({
    name: 'Check image',
    env: expect.objectContaining({ ARCH: `\${{ matrix.arch }}` }),
    run: 'bun run --silent --cwd .release-tools release:run-base-image-check',
  });

  expect(workflow).toMatchObject({
    jobs: {
      'assets-arm64': { steps: expect.arrayContaining([arm64Step]) },
      base: { steps: expect.arrayContaining([planStep, checkStep]) },
    },
  });
});
