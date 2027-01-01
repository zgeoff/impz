import { expect, onTestFinished, test } from 'bun:test';
import { startStubImpdRelease } from '@impz/daemon/test-utils';
import { UsageError } from '../cli/usage-error';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { parseUtcTime } from './backups-command';

test.each([
  ['2026-10-02T06:00', '2026-10-02T06:00:00.000Z'],
  ['2026-10-02', '2026-10-02T00:00:00.000Z'],
  ['2026-10-02T16:00+10:00', '2026-10-02T06:00:00.000Z'],
])('it reads %p as the UTC time %p, never local time', (text, iso) => {
  expect(parseUtcTime(text)).toStrictEqual(new Date(iso));
});

test('it rejects text that is no time as a usage error', () => {
  expect(() => parseUtcTime('yesterday')).toThrowWithMessage(
    UsageError,
    '--at takes a time such as 2026-10-02T06:00Z, not yesterday',
  );
});

test.each([
  {
    format: 'human',
    args: ['--human'],
    stdout: 'backup a1b2c3d4: 1 imps, 2 MiB added in 1s\n',
  },
  {
    format: 'JSON',
    args: [],
    stdout:
      '{"snapshotId":"a1b2c3d4e5f6","imps":["web"],"skipped":[],"dataAddedBytes":2097152,"durationMs":1000,"warning":"Could not apply backup retention. See the daemon log for details."}\n',
  },
])('it reports a backup run warning and exits successfully with $format output', async (row) => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const impd = startStubImpdRelease(stack, () =>
    Promise.resolve(
      Response.json({
        json: {
          operationID: 'op-1',
          state: 'succeeded',
          result: {
            snapshotId: 'a1b2c3d4e5f6',
            imps: ['web'],
            skipped: [],
            dataAddedBytes: 2_097_152,
            durationMs: 1000,
            warning: 'Could not apply backup retention. See the daemon log for details.',
          },
          error: null,
        },
      }),
    ),
  );

  const result = await runCLIInProcess({
    args: ['backups', 'run', ...row.args],
    env: { IMP_URL: impd.url, IMP_TOKEN: 'imp-token' },
  });

  expect(result).toStrictEqual({
    code: 0,
    stdout: row.stdout,
    stderr: 'impz: Could not apply backup retention. See the daemon log for details.\n',
  });
});

test('it says what a restore of every imp brought back, left alone and could not restore, and exits 1', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const impd = startStubImpdRelease(stack, () =>
    Promise.resolve(
      Response.json({
        json: {
          operationID: 'op-1',
          state: 'succeeded',
          result: {
            imps: [],
            skippedGrants: [],
            skipped: ['web', 'api'],
            failed: [{ imp: 'worker', reason: 'the bucket timed out' }],
            backup: { id: 'a1b2c3', time: '2026-10-02T06:00:00.000Z' },
          },
          error: null,
        },
        meta: [['date', 'result', 'backup', 'time']],
      }),
    ),
  );

  const result = await runCLIInProcess({
    args: ['backups', 'restore', '--all', '--human'],
    env: { IMP_URL: impd.url, IMP_TOKEN: 'imp-token' },
  });

  expect(result).toStrictEqual({
    code: 1,
    stdout: expect.stringMatching(/^NAME[^\n]*\n$/v),
    stderr: `impz: before a whole-host restore, stop the old impd or remove its IMP_BACKUP_* settings
impz: worker: not restored: the bucket timed out
impz: backup of 2026-10-02T06:00:00.000Z: 0 restored, 2 here already and left as they are (web, api), 1 not restored
impz: some of the backup was not restored; fix the causes above, then run it again
`,
  });
});

test.each([
  {
    format: 'human',
    args: ['--human'],
    stdout: 'NAME      ID\nshop/web  0199aa00-0000-7000-8000-000000000001\n',
  },
  {
    format: 'JSON',
    args: [],
    stdout:
      '{"imps":[{"id":"0199aa00-0000-7000-8000-000000000001","name":"web","project":"shop"}],"skippedGrants":[]}\n',
  },
])(
  'it prints the imps that a restore brought back from its report alone with $format output',
  async (row) => {
    const stack = new AsyncDisposableStack();

    onTestFinished(() => stack.disposeAsync());

    const paths: string[] = [];

    const impd = startStubImpdRelease(stack, (request) => {
      paths.push(new URL(request.url).pathname);

      return Promise.resolve(
        Response.json({
          json: {
            operationID: 'op-1',
            state: 'succeeded',
            result: {
              imps: [{ id: '0199aa00-0000-7000-8000-000000000001', name: 'web', project: 'shop' }],
              skippedGrants: [],
            },
            error: null,
          },
        }),
      );
    });

    const result = await runCLIInProcess({
      args: ['backups', 'restore', 'web', ...row.args],
      env: { IMP_URL: impd.url, IMP_TOKEN: 'imp-token' },
    });

    expect({ result, paths }).toStrictEqual({
      result: { code: 0, stdout: row.stdout, stderr: '' },
      paths: ['/rpc/backups/restore'],
    });
  },
);

test('it says that one imp came back without its image, and exits 0', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const impd = startStubImpdRelease(stack, () =>
    Promise.resolve(
      Response.json({
        json: {
          operationID: 'op-1',
          state: 'succeeded',
          result: {
            imps: [],
            skippedGrants: [],
            failed: [{ imp: 'base', reason: 'image base: a pack is damaged' }],
          },
          error: null,
        },
      }),
    ),
  );

  const result = await runCLIInProcess({
    args: ['backups', 'restore', 'web', '--human'],
    env: { IMP_URL: impd.url, IMP_TOKEN: 'imp-token' },
  });

  expect(result).toStrictEqual({
    code: 0,
    stdout: expect.stringMatching(/^NAME[^\n]*\n$/v),
    stderr: 'impz: base: not restored: image base: a pack is damaged\n',
  });
});

test('it says which restored imps got a lower CPU limit and which were public', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const impd = startStubImpdRelease(stack, () =>
    Promise.resolve(
      Response.json({
        json: {
          operationID: 'op-1',
          state: 'succeeded',
          result: {
            imps: [],
            skippedGrants: [],
            loweredCpuLimits: [{ imp: 'worker', from: 16, to: 8 }],
            wasPublic: ['shop/web'],
          },
          error: null,
        },
      }),
    ),
  );

  const result = await runCLIInProcess({
    args: ['backups', 'restore', 'web', '--human'],
    env: { IMP_URL: impd.url, IMP_TOKEN: 'imp-token' },
  });

  expect(result).toStrictEqual({
    code: 0,
    stdout: expect.stringMatching(/^NAME[^\n]*\n$/v),
    stderr: `impz: worker: CPU limit lowered from 16 to this host's 8 cores
impz: shop/web: was public and isn't now; make it public again with impz expose shop/web and the --auth it had; any old credential is gone
`,
  });
});

test('it names the tokens and secrets that a restore brought back from the database copy', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const requests: { path: string; body: unknown }[] = [];

  // an impd that answers the restore, with no repository behind it
  const impd = startStubImpdRelease(stack, async (request) => {
    requests.push({ path: new URL(request.url).pathname, body: await request.json() });

    return Response.json({
      json: {
        operationID: 'op-1',
        state: 'succeeded',
        result: {
          imps: [],
          skippedGrants: [],
          database: { tokens: ['ci-deploy', 'laptop'], secrets: ['forge'], skipped: [] },
        },
        error: null,
      },
    });
  });

  const result = await runCLIInProcess({
    args: ['backups', 'restore', '--all', '--human'],
    env: { IMP_URL: impd.url, IMP_TOKEN: 'root-token' },
  });

  expect(requests).toStrictEqual([
    { path: '/rpc/backups/restore', body: { json: { all: true, waitSeconds: 25 } } },
  ]);

  expect(result).toStrictEqual({
    stdout: 'NAME  ID\n',
    stderr:
      'impz: before a whole-host restore, stop the old impd or remove its IMP_BACKUP_* settings\n' +
      'impz: tokens restored: ci-deploy, laptop\n' +
      'impz: secrets restored without values: forge; add each with impz secrets add <name> --replace\n',
    code: 0,
  });
});
