import { startTestImpd } from '@impz/testing';
import type { TestImpd, TestImpdOptions } from '@impz/testing';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { createImpzProvider } from '../provider/create-impz-provider';
import type { ImpzProvider } from '../provider/create-impz-provider';

export interface TestProvider {
  readonly impd: TestImpd;
  readonly provider: ImpzProvider;

  // the token that the provider reads from IMP_TOKEN
  readonly token: string;
}

// The provider on a real impd from @impz/testing, with the impd's URL and token in its
// environment, as `pulumi` passes them. Its configure has not run.
export async function startTestProvider(options: TestImpdOptions = {}): Promise<TestProvider> {
  const impd = await startTestImpd(options);

  const provider = createImpzProvider({
    version: '0.0.0-test',
    schema: '{}',
    env: { IMP_URL: impd.url, IMP_TOKEN: TEST_TOKEN },
  });

  return { impd, provider, token: TEST_TOKEN };
}
