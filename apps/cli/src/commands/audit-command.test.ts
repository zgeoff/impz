import { expect, onTestFinished, test } from 'bun:test';
import { faker } from '@faker-js/faker';
import { startStubImpdRelease } from '@impz/daemon/test-utils';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, { rootToken });

  const sendRequest = (request: Request) => harness.impd.api.app.handle(request);

  return {
    stack,
    sendRequest,
    rootToken,
    url: harness.url,
  };
}

test('it refuses an audit limit outside 1 to 1000', async () => {
  const result = await runCLIInProcess({
    args: ['audit', '--limit', '0', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --limit must be at least 1, not 0\n',
    code: 2,
  });
});

test('it lists the refused broker requests as JSON, none on a new impd', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['audit', '--kind', 'refused'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({ stdout: '[]\n', stderr: '', code: 0 });
});

test('it lists no refused broker requests from an impd without them', async () => {
  const ctx = await setupTest();

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, {
    withoutFeatures: ['brokerRefusals'],
  });

  const result = await runCLIInProcess({
    args: ['audit', '--kind', 'refused', '--human'],
    env: { IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd has no audit of refused broker requests and would not know the call; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
  });

  expect(older.calls).toStrictEqual(['system/features']);
});

test('it refuses an audit kind other than broker, refused or api', async () => {
  const result = await runCLIInProcess({
    args: ['audit', '--kind', 'tokens', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --kind must be one of broker, refused, api\n',
    code: 2,
  });
});

test('it prints the broker’s requests as a table with --human, a header alone on a new impd', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['audit', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: 'TIME  IMP  SECRET  METHOD  HOST  PATH  STATUS  BYTES  MS\n',
    stderr: '',
    code: 0,
  });
});
