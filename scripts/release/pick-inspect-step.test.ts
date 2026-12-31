import { expect, test } from 'bun:test';
import { pickInspectStep } from './pick-inspect-step';

test.each([
  {
    label: 'returns the output of a read that succeeded',
    result: { exitCode: 0, stdout: 'sha256:abc\n', stderr: '' },
    attempt: 1,
    step: { kind: 'done', stdout: 'sha256:abc\n' },
  },
  {
    label: 'retries the registry answering "not found" for the tag',
    result: {
      exitCode: 1,
      stdout: '',
      stderr: 'ERROR: ghcr.io/zgeoff/imp-base:2.0.1: not found\n',
    },
    attempt: 5,
    step: {
      kind: 'retry',
      message: '::warning::try 5 of 6 to read ghcr.io/zgeoff/imp-base:2.0.1 found no tag yet',
    },
  },
  {
    label: 'fails on the sixth "not found" for the tag',
    result: {
      exitCode: 1,
      stdout: '',
      stderr: 'ERROR: ghcr.io/zgeoff/imp-base:2.0.1: not found\n',
    },
    attempt: 6,
    step: {
      kind: 'fail',
      message:
        'cannot read ghcr.io/zgeoff/imp-base:2.0.1 after the join: try 6 exited 1: ERROR: ghcr.io/zgeoff/imp-base:2.0.1: not found',
    },
  },
  {
    label: 'fails at once when the registry refuses the read',
    result: { exitCode: 1, stdout: '', stderr: 'ERROR: unexpected status: 401 Unauthorized\n' },
    attempt: 1,
    step: {
      kind: 'fail',
      message:
        'cannot read ghcr.io/zgeoff/imp-base:2.0.1 after the join: try 1 exited 1: ERROR: unexpected status: 401 Unauthorized',
    },
  },
  {
    label: 'fails at once when another error mentions "not found"',
    result: {
      exitCode: 1,
      stdout: '',
      stderr: 'ERROR: 503: ghcr.io/zgeoff/imp-base:2.0.1: not found in cache\n',
    },
    attempt: 1,
    step: {
      kind: 'fail',
      message:
        'cannot read ghcr.io/zgeoff/imp-base:2.0.1 after the join: try 1 exited 1: ERROR: 503: ghcr.io/zgeoff/imp-base:2.0.1: not found in cache',
    },
  },
  {
    label: 'fails with the exit status when docker printed nothing',
    result: { exitCode: 137, stdout: '', stderr: '' },
    attempt: 1,
    step: {
      kind: 'fail',
      message:
        'cannot read ghcr.io/zgeoff/imp-base:2.0.1 after the join: try 1 exited 137: no stderr',
    },
  },
] as const)('it $label', (row) => {
  expect(pickInspectStep(row.result, 'ghcr.io/zgeoff/imp-base:2.0.1', row.attempt)).toStrictEqual(
    row.step,
  );
});
