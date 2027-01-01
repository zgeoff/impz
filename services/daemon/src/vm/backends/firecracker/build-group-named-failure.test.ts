import { expect, test } from 'bun:test';
import { VmSurvivedError } from '../../../core/drivers/vm/vm-survived-error';
import { buildGroupNamedFailure } from './build-group-named-failure';

test('#buildGroupNamedFailure gives a survivor with no group the ID it is given', () => {
  const failure = buildGroupNamedFailure(new VmSurvivedError(7, 'still runs'), 'v_abc');

  expect(failure).toMatchObject({ pid: 7, message: 'still runs', vmId: 'v_abc' });
});

test('#buildGroupNamedFailure keeps the group a survivor already names', () => {
  const failure = buildGroupNamedFailure(new VmSurvivedError(7, 'still runs', 'v_old'), 'v_abc');

  expect(failure).toMatchObject({ vmId: 'v_old' });
});

test('#buildGroupNamedFailure returns another failure as it is', () => {
  const other = new Error('boom');

  expect(buildGroupNamedFailure(other, 'v_abc')).toBe(other);
});
