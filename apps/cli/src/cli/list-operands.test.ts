import { expect, test } from 'bun:test';
import { define } from 'gunshi';
import { cli } from 'gunshi/bone';
import { listOperands } from './list-operands';

test('it lists the operands after the words of the command', async () => {
  const listed: string[][] = [];

  const run = define({
    name: 'run',
    args: { operands: { type: 'positional', multiple: true } },
    run: (ctx) => {
      listed.push(listOperands(ctx));
    },
  });

  const group = define({ name: 'group', subCommands: { run } });

  await cli(['group', 'run', 'box', 'echo'], define({ name: 'impz' }), {
    subCommands: { group },
  });

  expect(listed).toStrictEqual([['box', 'echo']]);
});
