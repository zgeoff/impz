import { expect, test } from 'bun:test';
import { readImportedFiles } from '@impz/scripts/test-utils/read-imported-files';
import * as z from 'zod';

async function setupTest() {
  const job = z.looseObject({
    needs: z.array(z.string()).optional(),
    if: z.string().optional(),
    uses: z.string().optional(),
    steps: z.array(z.unknown()).optional(),
  });

  const workflow = z.object({ jobs: z.record(z.string(), job) });
  const changedPaths = z.object({ 'run-when-changed': z.array(z.string()) });
  const whenToRun = z.union([z.enum(['always', 'daily']), changedPaths]);
  const slowTests = z.record(z.string(), whenToRun);
  const settings = z.object({ scripts: z.array(z.string()), 'slow-tests': slowTests });
  const manifest = z.object({ scripts: z.record(z.string(), z.string()) });

  const settingsText = await Bun.file(new URL('.github/ci.yml', import.meta.url)).text();
  const manifestText = await Bun.file(new URL('package.json', import.meta.url)).text();
  const mainText = await Bun.file(new URL('.github/workflows/main.yml', import.meta.url)).text();
  const prText = await Bun.file(new URL('.github/workflows/pr.yml', import.meta.url)).text();

  const main = workflow.parse(Bun.YAML.parse(mainText));

  const releaseJobNames = new Set(['release', 'publish']);

  // the shared workflows that pick the tests and run the checks, which are no slow tests
  const gateJobNames = new Set(['pick-tests', 'checks']);

  const jobNames = Object.keys(main.jobs);

  const slowJobNames = jobNames.filter(
    (name) => !releaseJobNames.has(name) && !gateJobNames.has(name),
  );

  return {
    settings: settings.parse(Bun.YAML.parse(settingsText)),
    scriptNames: Object.keys(manifest.parse(JSON.parse(manifestText)).scripts),
    main,
    pr: workflow.parse(Bun.YAML.parse(prText)),
    releaseJobNames,
    jobNames,
    slowJobNames,
    testJobNames: jobNames.filter((name) => !releaseJobNames.has(name)),
  };
}

test('it lists in .github/ci.yml only scripts that package.json holds', async () => {
  const ctx = await setupTest();

  expect(ctx.settings.scripts.filter((name) => !ctx.scriptNames.includes(name))).toStrictEqual([]);
});

test('it gives each slow test of main.yml an entry under slow-tests', async () => {
  const ctx = await setupTest();

  const entries = Object.keys(ctx.settings['slow-tests']);

  expect(ctx.slowJobNames.filter((name) => !entries.includes(name))).toStrictEqual([]);
});

test('it names a job of main.yml for each entry under slow-tests', async () => {
  const ctx = await setupTest();

  const entries = Object.keys(ctx.settings['slow-tests']);

  expect(entries.filter((name) => !ctx.jobNames.includes(name))).toStrictEqual([]);
});

test('it makes the release job need every test job', async () => {
  const ctx = await setupTest();

  expect(ctx.main.jobs['release']?.needs?.toSorted()).toStrictEqual(ctx.testJobNames.toSorted());
});

test('it runs the release job on a push only, after no failed or cancelled job', async () => {
  const ctx = await setupTest();

  const condition = ctx.main.jobs['release']?.if ?? '';

  expect({
    widened: condition.includes('||'),
    missing: [
      "github.event_name == 'push'",
      "!contains(needs.*.result, 'failure')",
      "!contains(needs.*.result, 'cancelled')",
    ].filter((part) => !condition.includes(part)),
  }).toStrictEqual({ widened: false, missing: [] });
});

test('it runs the publish job on a push only, after a successful release job', async () => {
  const ctx = await setupTest();

  const condition = ctx.main.jobs['publish']?.if ?? '';

  expect({
    widened: condition.includes('||'),
    missing: [
      "github.event_name == 'push'",
      "needs.release.result == 'success'",
      "!contains(needs.*.result, 'failure')",
      "!contains(needs.*.result, 'cancelled')",
    ].filter((part) => !condition.includes(part)),
  }).toStrictEqual({ widened: false, missing: [] });
});

test('it makes the publish job need the release job alone', async () => {
  const ctx = await setupTest();

  expect(ctx.main.jobs['publish']?.needs).toStrictEqual(['release']);
});

test('it runs each daily slow test on the schedule only', async () => {
  const ctx = await setupTest();

  const daily = Object.entries(ctx.settings['slow-tests'])
    .filter(([, when]) => when === 'daily')
    .map(([name]) => name);

  const conditions = daily.map((name) => ctx.main.jobs[name]?.if ?? '');

  expect(conditions).toSatisfyAll(
    (condition: string) =>
      condition.includes("github.event_name == 'schedule'") && !condition.includes('||'),
  );
});

test('it runs the bootstrap test when a file that its harness imports changes', async () => {
  const ctx = await setupTest();

  const entry = ctx.settings['slow-tests']['bootstrap'];
  const patterns = typeof entry === 'object' ? entry['run-when-changed'] : [];

  const imported = readImportedFiles(
    Bun.fileURLToPath(new URL('.', import.meta.url)).replace(/\/$/u, ''),
    'packages/e2e-harness/src/bootstrap/main.ts',
  );

  const unwatched = imported.filter(
    (file) => !patterns.some((pattern) => new Bun.Glob(pattern).match(file)),
  );

  expect(unwatched).toStrictEqual([]);
});

test('it keeps the jobs that pr.yml and main.yml share in step', async () => {
  const ctx = await setupTest();

  const shared = ['unit', 'lanes', 'go', 'eval'];

  expect(shared.map((name) => ctx.main.jobs[name]?.steps)).toStrictEqual(
    shared.map((name) => ctx.pr.jobs[name]?.steps),
  );
});
