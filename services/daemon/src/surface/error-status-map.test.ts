import { expect, mock, onTestFinished, test } from 'bun:test';
import { IMP_ERRORS } from '@impz/api';
import { readNoTailscale } from '@impz/testing/stand-in/network/read-no-tailscale';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import * as z from 'zod';
import { ImpdError } from '../platform/errors/impd-error';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  // system.info reads the tailnet on each call, so what this throws is what the call throws
  const readTailscale = mock(readNoTailscale);

  const harness = await startTestImpd(stack, {
    rootToken: 'root-token',
    boundaries: { readTailscale },
  });

  const readInfoAnswer = async () => {
    const response = await harness.impd.api.app.handle(
      new Request('http://impd.test/rpc/system/info', {
        method: 'POST',
        headers: { authorization: 'Bearer root-token' },
      }),
    );

    const body: unknown = await response.json();

    return { status: response.status, body };
  };

  return { readTailscale, readInfoAnswer, rpcFailures: harness.rpcFailures };
}

test('it answers each code the contract declares with its status', async () => {
  const ctx = await setupTest();

  const codes = Object.keys(IMP_ERRORS);
  const ErrorBodySchema = z.object({ json: z.object({ code: z.string() }) });
  const AnswersSchema = z.array(z.object({ status: z.number(), body: ErrorBodySchema }));

  for (const code of codes) {
    ctx.readTailscale.mockRejectedValueOnce(new ImpdError(code, { message: 'the host said no' }));
  }

  const answers = await Array.fromAsync(codes, () => ctx.readInfoAnswer());

  const answered = AnswersSchema.parse(answers);

  expect(answered.map((answer) => [answer.body.json.code, answer.status])).toStrictEqual([
    ['NOT_FOUND', 404],
    ['CONFLICT', 409],
    ['FORBIDDEN', 403],
    ['PRECONDITION_FAILED', 412],
    ['RAM_BUDGET_EXCEEDED', 503],
    ['SERVICE_UNAVAILABLE', 503],
    ['INVALID_STATE', 409],
    ['INVALID_RESUME', 409],
    ['DISK_FULL', 507],
    ['CHECKPOINT_BUDGET_EXCEEDED', 409],
    ['LEASED', 409],
    ['LEASE_NOT_HELD', 409],
    ['AGENT_OUTDATED', 409],
    ['MOVING', 409],
    ['PARKED', 409],
    ['MINT_FAILED', 502],
  ]);
});

test('it answers an error that carries a code of its own as an internal error with status 500', async () => {
  const ctx = await setupTest();

  const error = Object.assign(new Error('ENOENT: no such file, open /run/tailscale/sock'), {
    code: 'ENOENT',
  });

  ctx.readTailscale.mockRejectedValue(error);

  const answer = await ctx.readInfoAnswer();

  expect(answer).toStrictEqual({
    status: 500,
    body: {
      json: { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
    },
  });

  expect(ctx.rpcFailures).toStrictEqual([error]);
});

test('it answers a domain error whose code the contract does not declare as an internal error', async () => {
  const ctx = await setupTest();

  ctx.readTailscale.mockRejectedValue(
    new ImpdError('TUNNEL_LIMIT', { message: 'dev has 4 tunnels open already' }),
  );

  const answer = await ctx.readInfoAnswer();

  expect(answer).toStrictEqual({
    status: 500,
    body: {
      json: { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
    },
  });
});
