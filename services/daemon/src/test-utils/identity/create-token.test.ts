import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildMockPrincipal } from './build-mock-principal';
import { createToken } from './create-token';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  return { tokens: harness.impd.tokens };
}

test('it creates the token and gives its secret', async () => {
  const ctx = await setupTest();

  const made = await createToken(
    ctx.tokens,
    { name: 'ci', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  expect({ name: made.token.name, secret: made.secret }).toStrictEqual({
    name: 'ci',
    secret: expect.stringMatching(/^imp_/u),
  });
});

test('it throws when the store refuses the token', async () => {
  const ctx = await setupTest();

  const creating = createToken(
    ctx.tokens,
    { name: 'root', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  await expect(creating).rejects.toMatchObject({ code: 'CONFLICT' });
});
