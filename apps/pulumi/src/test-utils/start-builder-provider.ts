import { tmpdir } from 'node:os';
import { buildStubImageBuilder, createFilesTar, startBuilderImpd } from '@impz/daemon/test-utils';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { createImpzProvider } from '../provider/create-impz-provider';

// The provider on a real impd whose image builder is a stand-in, so a pull and a build run.
// The caller registers the stack's disposal with onTestFinished.
export async function startBuilderProvider() {
  const stack = new AsyncDisposableStack();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(tmpdir(), { hello: 'built\n' })],
    repoDigest: `sha256:${'d'.repeat(64)}`,
    images: {
      'busybox:1.37': {
        Id: `sha256:${'1'.repeat(64)}`,
        RepoDigests: [`busybox@sha256:${'a'.repeat(64)}`],
      },
      'busybox:1.36': {
        Id: `sha256:${'2'.repeat(64)}`,
        RepoDigests: [`busybox@sha256:${'b'.repeat(64)}`],
      },
      'imp/web:latest': {
        Id: `sha256:${'3'.repeat(64)}`,
        RepoDigests: [`imp/web@sha256:${'c'.repeat(64)}`],
      },
    },
  });

  const harness = await startBuilderImpd(stack, builder, { rootToken: TEST_TOKEN });

  const provider = createImpzProvider({
    version: '0.0.0-test',
    schema: '{}',
    env: { IMP_TOKEN: TEST_TOKEN },
  });

  await provider.configure({ url: harness.url });

  return { harness, builder, provider, dispose: () => stack.disposeAsync() };
}
