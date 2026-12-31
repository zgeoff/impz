import { expect, test } from 'bun:test';
import * as z from 'zod';

// chex's workflows and ci-plan checks cover the rest: a listed script that package.json lacks, a
// slow test with no entry, and a release job without the push condition. These two it does not.
async function setupTest() {
  const job = z.looseObject({
    if: z.string().optional(),
    steps: z.array(z.unknown()).optional(),
  });

  const workflow = z.object({ jobs: z.record(z.string(), job) });
  const changedPaths = z.object({ 'run-when-changed': z.array(z.string()) });
  const whenToRun = z.union([z.enum(['always', 'daily']), changedPaths]);
  const settings = z.object({ 'slow-tests': z.record(z.string(), whenToRun) });

  const settingsText = await Bun.file(new URL('.github/ci.yml', import.meta.url)).text();
  const mainText = await Bun.file(new URL('.github/workflows/main.yml', import.meta.url)).text();
  const prText = await Bun.file(new URL('.github/workflows/pr.yml', import.meta.url)).text();

  return {
    settings: settings.parse(Bun.YAML.parse(settingsText)),
    main: workflow.parse(Bun.YAML.parse(mainText)),
    pr: workflow.parse(Bun.YAML.parse(prText)),
  };
}

test('it runs the images suite on the schedule only, and the chaos suite on a dispatch only', async () => {
  const ctx = await setupTest();

  const daily = Object.entries(ctx.settings['slow-tests'])
    .filter(([, when]) => when === 'daily')
    .map(([name]) => ctx.main.jobs[name]?.if?.replaceAll(/^\$\{\{ | \}\}$/gu, ''));

  expect(daily).toStrictEqual([
    "github.event_name == 'schedule' && fromJSON(needs.pick-tests.outputs.runs)['e2e-images']",
    "github.event_name == 'workflow_dispatch' && fromJSON(needs.pick-tests.outputs.runs)['e2e-chaos']",
  ]);
});

test('it keeps the jobs that pr.yml and main.yml share in step', async () => {
  const ctx = await setupTest();

  const shared = ['bun', 'lanes', 'go', 'eval'];

  expect(shared.map((name) => ctx.main.jobs[name]?.steps)).toStrictEqual(
    shared.map((name) => ctx.pr.jobs[name]?.steps),
  );
});
