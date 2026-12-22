import { expect, test } from 'bun:test';
import { buildStubSleepArtifacts } from './build-stub-sleep-artifacts';

test('#buildStubSleepArtifacts refuses a commit, as a runtime that commits no sleep does', async () => {
  const artifacts = buildStubSleepArtifacts();

  await expect(
    artifacts.commitStaged({
      kind: 'sleep',
      origin: null,
      operationId: 'op1',
      stageKey: 'imp-a/new-op1',
      parts: ['vmstate', 'mem'],
      meta: {},
    }),
  ).rejects.toThrowWithMessage(Error, 'this runtime commits no sleep');
});
