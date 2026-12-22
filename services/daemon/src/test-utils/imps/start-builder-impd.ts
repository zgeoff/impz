import { createBuilderImage } from '@impz/testing/stand-in/images/create-builder-image';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import type { AgentExecRequest, ExecStream } from '../../vm/agent-client/exec-stream';

interface StubBuilderGuest {
  readonly guest: { readonly open: (request: AgentExecRequest) => Promise<ExecStream> };
}

export async function startBuilderImpd(
  stack: Readonly<AsyncDisposableStack>,
  builder: StubBuilderGuest,
  options: TestImpdOptions = {},
) {
  const harness = await startTestImpd(stack, {
    ...options,
    boundaries: {
      ...options.boundaries,
      agent: {
        ...options.boundaries?.agent,
        openBuilderExec: (_name, request) => builder.guest.open(request),
      },
    },
  });

  await createBuilderImage({
    db: harness.db,
    dataDir: harness.dataDir,
    ref: harness.config.build.image,
  });

  return harness;
}
