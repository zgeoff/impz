import { expect, onTestFinished, test } from 'bun:test';
import { startTestProvider } from '../test-utils/start-test-provider';

async function setupTest() {
  const started = await startTestProvider({ env: { IMP_IDENTITY_ISSUER: 'examplehost' } });

  onTestFinished(started.impd.stop);

  await started.provider.configure({ url: started.impd.url });

  return started;
}

test('it returns the identity trust document of impd', async () => {
  const ctx = await setupTest();
  const result = await ctx.provider.invoke('impz:index:getIdentityJwks', {});
  const document = await ctx.impd.client.identity.jwks();

  expect(result.outputs).toStrictEqual({ document });
  expect(document.issuer).toBe('examplehost');
});

test('it fails a call to a function that the provider does not have', async () => {
  const ctx = await setupTest();

  await expect(ctx.provider.invoke('impz:index:getMissing', {})).rejects.toThrow('no function');
});
