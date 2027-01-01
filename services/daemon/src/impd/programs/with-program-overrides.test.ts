import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../../core/tables/types';
import { ImpdError } from '../../platform/errors/impd-error';
import { withProgramOverrides } from './with-program-overrides';

test('it answers with the refusal that an override throws', async () => {
  const open = withProgramOverrides(() => Promise.reject(new Error('no guest to open')), {
    openExec: () => Promise.reject(new ImpdError('BAD_GATEWAY', { message: 'the agent is down' })),
  });

  const answer = await open(toTagged<ImpID>('imp-1'), () => Promise.resolve(null), {
    start: { kind: 'program', request: { argv: ['true'], tty: false } },
    wakes: true,
    needsSetUp: false,
    signal: new AbortController().signal,
  });

  expect(answer).toMatchObject({
    kind: 'refused',
    code: 'BAD_GATEWAY',
    message: 'the agent is down',
  });
});
