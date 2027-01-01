import { expect, test } from 'bun:test';
import { collectParkedWork } from './collect-parked-work';

test.each([
  { name: 'the work of an imp', kind: 'imp.grow', params: {}, impIds: ['imp_1'] },
  { name: 'a seal, whose target is a file', kind: 'artifact.seal', params: {}, impIds: [] },
  { name: 'a backup', kind: 'files.capture', params: { kind: 'backup' }, impIds: [] },
])('it names the imps that $name holds', (work) => {
  const [parked] = collectParkedWork(
    [
      {
        id: 'op_1',
        kind: work.kind,
        params: work.params,
        targetId: 'imp_1',
        why: 'step boot failed',
        canRetry: true,
        step: 'boot',
        undoing: false,
        waitingForChild: false,
        isUnknown: false,
      },
    ],
    ['artifact.seal'],
  );

  expect(parked?.impIds).toStrictEqual(work.impIds);
});
