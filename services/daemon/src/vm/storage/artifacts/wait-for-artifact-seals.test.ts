import { expect, test } from 'bun:test';
import { runCommand } from '@impz/process-bun';
import { waitFor } from '@zgeoff/testing';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { readArtifacts } from '../../../test-utils/vm/read-artifacts';
import { runPartHashes } from './run-part-hashes';

async function setupTest(options: Readonly<{ isFailing?: boolean; onTrigger?: () => void }> = {}) {
  const triggers: string[] = [];

  const base = await createTestArtifacts();

  const stack = base.createStack({
    triggerSeal: () => {
      triggers.push('artifact-seal');
      options.onTrigger?.();
    },
    hashParts: (paths, signal) =>
      options.isFailing === true
        ? Promise.reject(new Error('the disk is unreadable'))
        : runPartHashes(paths, signal, runCommand),
  });

  await base.seed.impDisk('imp-a', 'abc');

  const createImage = async (holder: string) => {
    const result = await stack.artifacts.createArtifact({
      kind: 'image',
      origin: null,
      source: { kind: 'imp-disk', impId: 'imp-a' },
      holder: `pin:${holder}`,
    });

    return base.requireCreated(result);
  };

  const seal = () => stack.sealer.reconciler.reconcile(base.reconcilerContext);

  // a seal, then the time that it takes for any backoff to pass
  const sealRound = async () => {
    await seal();

    base.clock.advance(600_000);
  };

  return {
    ...stack,
    db: base.db,
    clock: base.clock,
    triggers,
    createImage,
    seal,
    sealRound,
    seed: base.seed,
    refusedRetention: base.refusedRetention,
    reconcilerContext: base.reconcilerContext,
  };
}

test('#waitForSeals resolves with the artifacts once they have digests, in the order given', async () => {
  const ctx = await setupTest();
  const first = await ctx.createImage('one');
  const second = await ctx.createImage('two');

  const waiting = ctx.artifacts.waitForSeals([second.id, first.id], new AbortController().signal);

  await waitFor(() => {
    expect(ctx.triggers).toStrictEqual(['artifact-seal']);
  });

  await ctx.seal();

  const sealed = await waiting;

  expect(sealed).toStrictEqual(
    [second.id, first.id].map((id) => expect.objectContaining({ id, digest: expect.any(String) })),
  );
});

test('#waitForSeals starts the seal of a migrated artifact', async () => {
  const ctx = await setupTest();
  const migrated = await ctx.seed.migratedArtifact();

  await ctx.seal();

  const waiting = ctx.artifacts.waitForSeals([migrated.id], new AbortController().signal);

  await waitFor(() => {
    expect(ctx.triggers).toStrictEqual(['artifact-seal']);
  });

  await ctx.seal();

  const sealed = await waiting;

  expect(sealed.map((artifact) => artifact.digest)).toStrictEqual([
    expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
  ]);
});

test('#waitForSeals resolves at once for artifacts that are already sealed', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImage('one');

  await ctx.seal();

  const sealed = await ctx.artifacts.waitForSeals([created.id], new AbortController().signal);

  expect(sealed.map((artifact) => artifact.id)).toStrictEqual([created.id]);
});

test('#waitForSeals rejects once a seal has failed 3 times', async () => {
  const ctx = await setupTest({ isFailing: true });
  const created = await ctx.createImage('one');

  const waiting = ctx.artifacts.waitForSeals([created.id], new AbortController().signal);
  const settling = Promise.allSettled([waiting]);

  await ctx.sealRound();
  await ctx.sealRound();
  await ctx.sealRound();

  const settled = await settling;

  expect(settled).toStrictEqual([
    {
      status: 'rejected',
      reason: new Error(
        `the seal of artifact ${created.id} failed 3 times: the disk is unreadable`,
      ),
    },
  ]);
});

test('#waitForSeals rejects when the signal aborts', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const created = await ctx.createImage('one');

  const waiting = ctx.artifacts.waitForSeals([created.id], controller.signal);
  const settling = Promise.allSettled([waiting]);

  await waitFor(() => {
    expect(ctx.triggers).toStrictEqual(['artifact-seal']);
  });

  controller.abort(new Error('stopped waiting'));

  const settled = await settling;
  const artifacts = await readArtifacts(ctx.db);

  expect({ settled, digests: artifacts.map((artifact) => artifact.digest) }).toStrictEqual({
    settled: [{ status: 'rejected', reason: new Error('stopped waiting') }],
    digests: [null],
  });
});

test('#waitForSeals rejects for a signal that has already aborted', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImage('one');

  const signal = AbortSignal.abort(new Error('too late'));

  await expect(ctx.artifacts.waitForSeals([created.id], signal)).rejects.toThrowWithMessage(
    Error,
    'too late',
  );
});

test('#waitForSeals rejects for an artifact that does not exist', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.artifacts.waitForSeals(['img-none'], new AbortController().signal),
  ).rejects.toThrowWithMessage(Error, 'artifact img-none does not exist');
});

test('#waitForSeals resolves with nothing for no ids', async () => {
  const ctx = await setupTest();
  const sealed = await ctx.artifacts.waitForSeals([], new AbortController().signal);

  expect(sealed).toStrictEqual([]);
});

test('#waitForSeals rejects when retention removes the artifact during its backoff', async () => {
  const ctx = await setupTest({ isFailing: true });
  const created = await ctx.createImage('one');

  await ctx.seal();

  const waiting = ctx.artifacts.waitForSeals([created.id], new AbortController().signal);
  const settling = Promise.allSettled([waiting]);

  await waitFor(() => {
    expect(ctx.triggers).toStrictEqual(['artifact-seal']);
  });

  await ctx.artifacts.releaseArtifact(created.id, { holder: 'pin:one' });
  await ctx.retention.reconcile(ctx.reconcilerContext);

  // the backoff has not passed, so the pass seals nothing
  await ctx.seal();

  const settled = await settling;

  expect(settled).toStrictEqual([
    { status: 'rejected', reason: new Error(`artifact ${created.id} does not exist`) },
  ]);
});

test('#waitForSeals rejects when the signal aborts during its last read of a sealed row', async () => {
  const controller = new AbortController();

  const ctx = await setupTest({
    onTrigger: () => {
      controller.abort(new Error('stopped waiting'));
    },
  });

  const created = await ctx.createImage('one');

  await ctx.seal();

  const waiting = ctx.artifacts.waitForSeals([created.id], controller.signal);

  await expect(waiting).rejects.toThrowWithMessage(Error, 'stopped waiting');
});
