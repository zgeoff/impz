import { expect, test } from 'bun:test';
import { createTarStarter } from './create-tar-starter';
import type { SpawnTarStandIn } from './types';

function setupTest() {
  const calls: { readonly argv: string[]; readonly locale: string | undefined }[] = [];

  // a tar that has said nothing and exited: the test reads what was asked of the spawn
  const spawn: SpawnTarStandIn = (argv, options) => {
    calls.push({ argv, locale: options.env['LC_ALL'] });

    return {
      stdin: { write: () => 0, flush: () => 0, end: () => 0 },
      stdout: new Blob([]).stream(),
      stderr: new Blob([]).stream(),
      exited: Promise.resolve(0),
      kill: () => {},
    };
  };

  return { calls, spawn };
}

test('#createTarStarter starts the argv it is given through the spawn it is given, in the C locale', () => {
  const ctx = setupTest();

  createTarStarter(ctx.spawn)(['tar', '-tvvR', '-f', '-']);

  expect(ctx.calls).toStrictEqual([{ argv: ['tar', '-tvvR', '-f', '-'], locale: 'C' }]);
});
