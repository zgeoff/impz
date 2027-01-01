import { expect, onTestFinished, test } from 'bun:test';
import { createHeldMove } from './create-held-move';

test('it leaves the move open on both hosts, with the imp still at the source', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const held = await createHeldMove(stack, 'dev');
  const atSource = await held.source.client.moves.status({ ticket: held.ticket });
  const atTarget = await held.target.client.moves.status({ ticket: held.ticket });
  const imps = await held.source.client.imps.list();

  expect({
    source: atSource.phase,
    target: atTarget.phase,
    imps: imps.map((imp) => [imp.name, imp.state]),
  }).toStrictEqual({ source: 'offered', target: 'asking', imps: [['dev', 'stopped']] });
});
