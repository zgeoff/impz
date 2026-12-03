import { expect, test } from 'bun:test';
import * as z from 'zod';

async function setupTest() {
  const job = z.looseObject({
    needs: z.array(z.string()).optional(),
    if: z.string().optional(),
    uses: z.string().optional(),
    steps: z.array(z.unknown()).optional(),
  });

  const workflow = z.object({ jobs: z.record(z.string(), job) });

  const settings = z.object({
    scripts: z.array(z.string()),
    'slow-tests': z.record(z.string(), z.unknown()),
  });

  const manifest = z.object({ scripts: z.record(z.string(), z.string()) });

  const settingsText = await Bun.file(new URL('.github/ci.yml', import.meta.url)).text();
  const manifestText = await Bun.file(new URL('package.json', import.meta.url)).text();
  const mainText = await Bun.file(new URL('.github/workflows/main.yml', import.meta.url)).text();
  const prText = await Bun.file(new URL('.github/workflows/pr.yml', import.meta.url)).text();

  const main = workflow.parse(Bun.YAML.parse(mainText));

  const releaseJobNames = new Set(['release', 'publish']);

  const jobNames = Object.keys(main.jobs);

  const slowJobNames = Object.entries(main.jobs)
    .filter(([name, entry]) => !releaseJobNames.has(name) && entry.uses === undefined)
    .map(([name]) => name);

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

test('it runs each release job on a push only, after no failed or cancelled job', async () => {
  const ctx = await setupTest();

  const conditions = [...ctx.releaseJobNames].map((name) => ctx.main.jobs[name]?.if ?? '');

  expect(conditions).toSatisfyAll(
    (condition: string) =>
      condition.includes("github.event_name == 'push'") &&
      condition.includes("!contains(needs.*.result, 'failure')") &&
      condition.includes("!contains(needs.*.result, 'cancelled')"),
  );
});

test('it keeps the jobs that pr.yml and main.yml share in step', async () => {
  const ctx = await setupTest();

  const shared = ['unit', 'lanes', 'go', 'eval'];

  expect(shared.map((name) => ctx.main.jobs[name]?.steps)).toStrictEqual(
    shared.map((name) => ctx.pr.jobs[name]?.steps),
  );
});
