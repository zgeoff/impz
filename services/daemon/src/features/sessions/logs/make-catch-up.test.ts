import { expect, onTestFinished, test } from 'bun:test';
import { join } from 'node:path';
import { createTempDir } from '@zgeoff/testing/fs';
import { createSessionLogStore } from '../../../drivers/session-logs/create-session-log-store';
import { buildMockAgentSession } from '../../../test-utils/imps/build-mock-agent-session';
import { dialStubAgent } from '../../../test-utils/vm/dial-stub-agent';
import { buildStubGenerationLogGate } from '../test-utils/build-stub-generation-log-gate';
import { createSessionLogState } from './create-session-log-state';
import { makeCatchUp } from './make-catch-up';
import type { SessionLogImp } from './session-log-service';

function setupTest() {
  const root = createTempDir('imp-log-catch-up-');

  const store = createSessionLogStore(root.path, () => {
    throw new Error('no imp has a folder of its own here');
  });

  const state = createSessionLogState({
    limits: { generationMaxBytes: 100, impMaxBytes: 200, impMaxLive: 2, maxAgeMs: 1000 },
    store,
    log: { info: () => {}, warn: () => {} },
    withRoom: (_bytes, write) => write(),
    startTimer: () => () => {},
    now: () => 1000,
  });

  return { root: root.path, store, state };
}

test('it returns on abort even while the final log commit is blocked', async () => {
  const ctx = setupTest();
  const gate = buildStubGenerationLogGate({ operation: 'commit', call: 1 });

  const imp: SessionLogImp = {
    id: 'imp',
    state: 'running',
    sessionLogsDir: join(ctx.root, 'logs'),
    dial: dialStubAgent('/nonexistent/vsock.sock'),
  };

  const generation = 'a'.repeat(32);
  const bootId = '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11';

  const log = await gate.createLog(ctx.state.buildOptions(imp, generation), {
    session: 'work',
    executionGeneration: generation,
    bootId,
  });

  onTestFinished(() => {
    gate.release();
    log.abandon();
  });

  ctx.state.setLive({ imp, generation, session: 'work', log });

  const catchUp = makeCatchUp(ctx.state, ctx.store, new EventTarget(), () => {});

  const controller = new AbortController();

  const catching = catchUp(
    imp,
    [
      buildMockAgentSession({
        name: 'work',
        executionGeneration: generation,
        bootId,
        end: 0,
        log: true,
      }),
    ],
    controller.signal,
  );

  await gate.reached;

  controller.abort();

  await expect(catching).resolves.toBeUndefined();
});
