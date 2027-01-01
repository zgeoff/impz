import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack);
}

test('#identity.jwks names IMP_IDENTITY_ISSUER when no issuer is set', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.identity.jwks()).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.toInclude('IMP_IDENTITY_ISSUER'),
  });
});

test('#identity.stageKey names IMP_IDENTITY_ISSUER when no issuer is set', async () => {
  const ctx = await setupTest();

  const staging = ctx.client.identity.stageKey({ at: new Date(Date.UTC(2027, 0, 1)) });

  await expect(staging).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.toInclude('IMP_IDENTITY_ISSUER'),
  });
});

test('it leaves the issuer out of the system info when none is set', async () => {
  const ctx = await setupTest();
  const info = await ctx.client.system.info();

  expect([info.identity, info.features?.secretIdentity]).toStrictEqual([undefined, false]);
});
