import { expect, test } from 'bun:test';
import { LeaseLostError } from '../../../vm/runtime/lease-lost-error';
import { NoJailCgroupError } from '../../../vm/runtime/no-jail-cgroup-error';
import { pickChildBoot } from '../boot/pick-child-boot';

test.each([new LeaseLostError('no lease'), new NoJailCgroupError()])(
  'it preserves the refusal to fall back after %s',
  (failure) => {
    expect(
      pickChildBoot({
        phase: 'gone',
        state: 'stopped',
        child: { state: 'failed', template: true, code: failure.code },
      }),
    ).toBe('fail');
  },
);
