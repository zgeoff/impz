import { expect, onTestFinished, test } from 'bun:test';
import { readOperationsOfKind } from '@impz/durable';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { ARTIFACT_FETCH_KIND } from '../../features/moves/sets/constants';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
import { createStubStartTimer } from '../../test-utils/imp-ops/create-stub-start-timer';
import { runSql } from '../../test-utils/platform/run-sql';
import { readArtifactInvariantBreaks } from '../../test-utils/vm/read-artifact-invariant-breaks';
import { readArtifacts } from '../../test-utils/vm/read-artifacts';
import type { PeerTarget } from './create-peer-repository';
import type { ArtifactRepository, FetchRepository } from './types';

async function setupTest(options: Parameters<typeof createSetPeer>[0] = {}) {
  const peer = await createSetPeer(options);

  const ticket = 't1.secret';

  const publish = async (artifactId: string) => {
    await peer.openSend(ticket);

    return peer.source.sets.publishSet({
      name: 'move/t1',
      repository: 'peer',
      artifactIds: [artifactId],
      holder: 'set:move/t1',
      annotations: {},
    });
  };

  const publishSleep = async (mem = 'the memory') => {
    const sleep = await peer.source.createSleep('imp-a', {
      vmstate: 'the vm state',
      mem,
    });

    await publish(sleep.id);

    return sleep;
  };

  const readTarget = peer.readTarget(ticket);
  const repository: FetchRepository = { kind: 'peer', ...readTarget };

  const request = {
    name: 'move/t1',
    repository,
    holder: 'set:move/t1',
    tags: 'drop',
  } as const;

  const readStaged = async () => {
    const artifacts = await readArtifacts(peer.target.db);

    return { rows: artifacts.map((row) => row.id), keys: peer.target.readStoredKeys() };
  };

  // Stops the target at its first transaction after the step reaches the state, as a kill that
  // lands there would. The stop never settles.
  const makeCut =
    (step: string, state: 'running' | 'succeeded') =>
    async <T>(run: (trx: ImpTransaction) => Promise<T>): Promise<T> => {
      const [operation] = await readOperationsOfKind(peer.target.db, ARTIFACT_FETCH_KIND);

      const hasReached =
        operation?.steps.some(
          (candidate) => candidate.name === step && candidate.state === state,
        ) ?? false;

      return hasReached ? peer.target.stop() : peer.target.db.transaction().execute(run);
    };

  return { peer, publish, publishSleep, readTarget, repository, request, readStaged, makeCut };
}

test.each(['sleep', 'move-disk'] as const)(
  'it fetches a %s that a peer published, with its ID, digest and bytes',
  async (kind) => {
    const ctx = await setupTest();

    const source = ctx.peer.source;

    const created =
      kind === 'sleep'
        ? await source.createSleep('imp-b', { vmstate: 'the vm state', mem: 'the memory' })
        : await ctx.peer.createMoveDisk();

    const descriptor = await ctx.publish(created.id);
    const fetchedSet = await ctx.peer.target.sets.fetchSet(ctx.request);

    const fetched = fetchedSet.artifacts;
    const [entry] = descriptor.artifacts;

    invariant(entry, 'the set names the artifact');

    const target = ctx.peer.target;

    const files =
      kind === 'sleep'
        ? {
            vmstate: target.readStoredFile(created.id, 'vmstate'),
            mem: target.readStoredFile(created.id, 'mem'),
          }
        : { disk: target.readStoredFile(created.id, 'disk.ext4') };

    expect({
      fetched: fetched.map((artifact) => ({
        id: artifact.id,
        kind: artifact.kind,
        digest: artifact.digest,
      })),
      published: descriptor.artifacts,
      files,
    }).toStrictEqual({
      fetched: [{ id: created.id, kind, digest: entry.digest }],
      published: [{ id: created.id, digest: entry.digest }],
      files:
        kind === 'sleep'
          ? { vmstate: 'the vm state', mem: 'the memory' }
          : { disk: 'the disk of a stopped imp' },
    });
  },
);

test('it keeps the secret of the ticket out of every row of the fetch operation', async () => {
  const ctx = await setupTest();

  await ctx.publishSleep();
  await ctx.peer.target.sets.fetchSet(ctx.request);

  const rows = await runSql(
    ctx.peer.target.db,
    `SELECT operations.params, operations.result, operations.error_message,
       operation_steps.undo_record, operation_steps.error_message AS step_error
       FROM operations JOIN operation_steps ON operation_steps.operation_id = operations.id`,
  );

  expect(JSON.stringify(rows).includes('secret')).toBe(false);
});

test('it refuses a fetch whose sender is no longer at the address that the fetch began with, and sends nothing there', async () => {
  const ctx = await setupTest();

  await ctx.publishSleep();

  const fetching = ctx.peer.target.sets.fetchSet({
    ...ctx.request,
    repository: { ...ctx.repository, url: 'http://100.64.9.9:3000' },
  });

  await expect(fetching).rejects.toThrow('no longer at the address');

  const nonces = await ctx.peer.countNonces();

  expect(nonces).toStrictEqual([{ count: 0 }]);
});

test('it stores the part digests of the artifacts that a fetch commits', async () => {
  const ctx = await setupTest();
  const sleep = await ctx.publishSleep();

  await ctx.peer.target.sets.fetchSet(ctx.request);

  const source = await ctx.peer.source.db.selectFrom('artifacts').select('part_digests').execute();
  const target = await ctx.peer.target.db.selectFrom('artifacts').select('part_digests').execute();
  const rows = await readArtifacts(ctx.peer.target.db);

  expect({
    id: rows.map((row) => row.id),
    isStored: target[0]?.part_digests !== null,
    isSame: target[0]?.part_digests === source[0]?.part_digests,
  }).toStrictEqual({ id: [sleep.id], isStored: true, isSame: true });
});

test('it fails a fetch whose memory part differs from its digest after a chunk arrived, with no row and no staged file', async () => {
  const memory = 'm'.repeat(2 * 4096);
  const memoryPath = `/move/set/blob/${new Bun.CryptoHasher('sha256').update(memory).digest('hex')}`;

  const ctx = await setupTest({
    rewriteAnswer: (answer, request) => {
      const body: ReadableStream<Uint8Array> | null = answer.body;

      if (!request.url.endsWith(memoryPath) || answer.status !== 200 || body === null) {
        return answer;
      }

      const reader = body.getReader();

      return new Response(
        new ReadableStream<Uint8Array>({
          pull: async (controller) => {
            const next = await reader.read();

            if (next.done) {
              controller.close();

              return;
            }

            // the first byte arrives intact, and the rest of the chunk arrives changed
            const rest = new Uint8Array(next.value.subarray(1));

            rest[0] = (rest[0] ?? 0) ^ 0xff;

            controller.enqueue(next.value.subarray(0, 1));
            controller.enqueue(rest);
          },
        }),
        { status: answer.status, headers: [...answer.headers] },
      );
    },
  });

  await ctx.publishSleep(memory);

  const fetching = ctx.peer.target.sets.fetchSet(ctx.request);

  await expect(fetching).rejects.toMatchObject({ code: 'BLOB_CORRUPT' });

  const staged = await ctx.readStaged();

  expect(staged).toStrictEqual({ rows: [], keys: [] });
});

test.each([
  {
    kind: 'blob',
    read: (repository: ArtifactRepository, signal: AbortSignal) =>
      repository.openBlob(
        {
          mediaType: 'application/octet-stream',
          digest: `sha256:${'a'.repeat(64)}`,
          sizeBytes: 10,
        },
        signal,
      ),
  },
  {
    kind: 'index',
    read: (repository: ArtifactRepository, signal: AbortSignal) =>
      repository.readIndex('move/t1', signal),
  },
])('it sends no $kind request when trust ends during target resolution', async (fixture) => {
  const requests: string[] = [];

  const ctx = await setupTest({
    rewriteAnswer: (answer, request) => {
      requests.push(request.method);

      return answer;
    },
  });

  await ctx.publishSleep();

  const selected = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  onTestFinished(() => {
    release.resolve();
  });

  const target = ctx.peer.buildPeerTarget(ctx.peer.ticket);

  const repository = ctx.peer.connectPeer({
    ...target,
    resolve: async () => {
      const call = await target.resolve();
      const trusted = await ctx.peer.receiverHost.signer.readIssuer(call.issuer);

      invariant(trusted);

      selected.resolve();

      await release.promise;

      return call;
    },
  });

  const settled = Promise.allSettled([fixture.read(repository, new AbortController().signal)]);

  await selected.promise;

  await ctx.peer.untrustSender();

  release.resolve();

  const [result] = await settled;

  expect({ requests, result }).toStrictEqual({
    requests: [],
    result: {
      status: 'rejected',
      reason: expect.objectContaining({ message: expect.stringContaining('trust ended') }),
    },
  });
});

test('it sends no request from a resolved target after its sender is untrusted', async () => {
  const requests: string[] = [];

  const ctx = await setupTest({
    rewriteAnswer: (answer, request) => {
      requests.push(request.method);

      return answer;
    },
  });

  await ctx.publishSleep();

  const target = ctx.peer.buildPeerTarget(ctx.peer.ticket);

  const call = await target.resolve();

  await ctx.peer.untrustSender();

  const repository = ctx.peer.connectPeer({ ...target, resolve: () => Promise.resolve(call) });

  const [result] = await Promise.allSettled([
    repository.readIndex('move/t1', new AbortController().signal),
  ]);

  expect({ requests, result }).toStrictEqual({
    requests: [],
    result: {
      status: 'rejected',
      reason: expect.objectContaining({ message: expect.stringContaining('trust ended') }),
    },
  });
});

test('it ends a verified blob download when the receiver removes trust in its sender', async () => {
  const cancelled = Promise.withResolvers<unknown>();

  const ctx = await setupTest({
    reads: {
      readIndex: () => Promise.resolve(undefined),
      readBlob: () =>
        Promise.resolve({
          open: () =>
            new ReadableStream({
              start: (controller) => {
                controller.enqueue(new TextEncoder().encode('the '));
                controller.enqueue(new TextEncoder().encode('memory'));
              },
              cancel: cancelled.resolve,
            }),
        }),
    },
  });

  const published = await ctx.peer.publishSleep();

  const repository = ctx.peer.connectPeer(ctx.peer.buildPeerTarget(ctx.peer.ticket));

  const body = await repository.openBlob(
    { mediaType: 'application/octet-stream', digest: `sha256:${published.memHex}`, sizeBytes: 10 },
    new AbortController().signal,
  );

  const reader = body.getReader();

  onTestFinished(async () => {
    await Promise.allSettled([reader.cancel()]);
  });

  await reader.read();
  await ctx.peer.untrustSender();

  await expect(reader.read()).rejects.toThrow('trust ended');
  await expect(cancelled.promise).resolves.toBeInstanceOf(Error);
});

test('it stops reading an index when the receiver removes trust while its body is pending', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<unknown>();

  onTestFinished(() => {
    release.resolve();
  });

  const ctx = await setupTest({
    rewriteAnswer: (answer, request) => {
      if (!request.url.endsWith('/move/set/index') || answer.body === null) {
        return answer;
      }

      const reader = answer.body.getReader();

      const body = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          entered.resolve();

          await release.promise;

          const chunk = await reader.read();

          if (chunk.done) {
            controller.close();
          } else {
            const bytes: unknown = chunk.value;

            invariant(bytes instanceof Uint8Array);

            controller.enqueue(bytes);
          }
        },
        cancel: (reason) => {
          cancelled.resolve(reason);

          return reader.cancel(reason);
        },
      });

      return new Response(body, { status: answer.status, headers: [...answer.headers] });
    },
  });

  await ctx.publishSleep();

  const repository = ctx.peer.connectPeer(ctx.peer.buildPeerTarget(ctx.peer.ticket));
  const reading = repository.readIndex('move/t1', new AbortController().signal);

  ignoreRejection(reading, 'the test awaits the rejection after removing trust');

  await entered.promise;

  await ctx.peer.untrustSender();

  await expect(reading).rejects.toThrow('trust ended');
  await expect(cancelled.promise).resolves.toBeInstanceOf(Error);
});

test('it fails a fetch whose blob answer carries no signature, with no row', async () => {
  const ctx = await setupTest({
    rewriteAnswer: (answer, request) => {
      if (!request.url.includes('/move/set/blob/')) {
        return answer;
      }

      const headers = new Headers(answer.headers);

      headers.delete('signature');

      return new Response(answer.body, { status: answer.status, headers: [...headers] });
    },
  });

  await ctx.publishSleep();

  const fetching = ctx.peer.target.sets.fetchSet(ctx.request);

  await expect(fetching).rejects.toThrow('the answer carries no signature');

  const staged = await ctx.readStaged();

  expect(staged).toStrictEqual({ rows: [], keys: [] });
});

test('it reads an unsigned 404 of the index as a failure, never as a missing set', async () => {
  const ctx = await setupTest({
    rewriteAnswer: (answer, request) =>
      request.url.endsWith('/move/set/index')
        ? Response.json({ error: 'not found' }, { status: 404 })
        : answer,
  });

  await ctx.publishSleep();

  const fetching = ctx.peer.target.sets.fetchSet(ctx.request);

  await expect(fetching).rejects.toThrow('the answer carries no signature');
});

test('it reads a signed 404 of the index as a missing set', async () => {
  const ctx = await setupTest();

  await ctx.publishSleep();
  await ctx.peer.source.sets.releaseSet('move/t1');

  const fetching = ctx.peer.target.sets.fetchSet(ctx.request);

  await expect(fetching).rejects.toMatchObject({ code: 'SET_MISSING' });
});

test('it fails a fetch whose memory part stalls for the idle limit after a chunk arrived, with no row and no staged file', async () => {
  const memory = 'm'.repeat(2 * 4096);
  const memoryPath = `/move/set/blob/${new Bun.CryptoHasher('sha256').update(memory).digest('hex')}`;
  const timers = createStubStartTimer();

  const ctx = await setupTest({
    startPeerDeadline: timers.startTimer,
    rewriteAnswer: (answer, request) => {
      const body: ReadableStream<Uint8Array> | null = answer.body;

      if (!request.url.endsWith(memoryPath) || answer.status !== 200 || body === null) {
        return answer;
      }

      const reader = body.getReader();
      let isFirst = true;

      // the first block arrives, and the body then stays silent
      return new Response(
        new ReadableStream<Uint8Array>({
          pull: async (controller) => {
            if (!isFirst) {
              await new Promise(() => {});
            }

            isFirst = false;

            const next = await reader.read();

            if (!next.done) {
              controller.enqueue(next.value.subarray(0, 4096));
            }
          },
        }),
        { status: answer.status, headers: [...answer.headers] },
      );
    },
  });

  await ctx.publishSleep(memory);

  const fetching = ctx.peer.target.sets.fetchSet(ctx.request);

  await waitFor(async () => {
    await Promise.resolve();

    expect(timers.readWaiting()).toHaveLength(1);
  });

  // the sparse writer has put the first block on disk, so the failure leaves a partial file
  const [key] = ctx.peer.target.readStoredKeys();

  invariant(key !== undefined, 'the fetch has staged a folder');

  await waitFor(() => {
    expect(ctx.peer.target.readStoredFile(key, 'mem')).toHaveLength(4096);
  });

  const [idle] = timers.readWaiting();

  expect(idle?.durationMs).toBe(60_000);
  idle?.fire();

  await expect(fetching).rejects.toThrow('no byte arrived in 60 seconds');

  const staged = await ctx.readStaged();

  expect(staged).toStrictEqual({ rows: [], keys: [] });
});

test.each([
  ['the index body', '/move/set/index', 200],
  ['an error body', '/move/set/index', 500],
] as const)(
  'it fails a fetch whose %s stalls after its headers arrived, at the deadline of the request',
  async (_title, path, status) => {
    const timers = createStubStartTimer();

    const ctx = await setupTest({
      startPeerDeadline: timers.startTimer,
      rewriteAnswer: (answer, request) =>
        request.url.endsWith(path)
          ? new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }), {
              status,
              headers: [...answer.headers],
            })
          : answer,
    });

    await ctx.publishSleep();

    const fetching = ctx.peer.target.sets.fetchSet(ctx.request);

    await waitFor(async () => {
      await Promise.resolve();

      expect(timers.readWaiting()).toHaveLength(1);
    });

    const [deadline] = timers.readWaiting();

    deadline?.fire();

    await expect(fetching).rejects.toThrow('the target sent no body in 1 minutes');
  },
);

test.each([
  ['stage', 'running'],
  ['stage', 'succeeded'],
  ['commit', 'running'],
  ['commit', 'succeeded'],
  ['release', 'running'],
] as const)(
  'it ends a peer fetch that a restart cut when its %s step was %s, reading from the same peer',
  async (step, state) => {
    const ctx = await setupTest();
    const sleep = await ctx.publishSleep();

    const cut = ctx.peer.target.createHost({
      connectPeer: ctx.peer.connectPeer,
      withTransaction: ctx.makeCut(step, state),
    });

    ignoreRejection(
      cut.sets.fetchSet(ctx.request),
      'the cut host never finishes this call, and the test reads what recovery leaves',
    );

    await waitFor(async () => {
      const [operation] = await readOperationsOfKind(ctx.peer.target.db, ARTIFACT_FETCH_KIND);

      expect(
        operation?.steps.some((candidate) => candidate.name === step && candidate.state === state),
      ).toBe(true);
    });

    const readFrom: PeerTarget[] = [];

    const restarted = ctx.peer.target.createHost({
      connectPeer: (target) => {
        readFrom.push(target);

        return ctx.peer.connectPeer(target);
      },
    });

    await restarted.runner.recover();

    const calls = await Promise.all(readFrom.map((target) => target.resolve()));
    const operations = await readOperationsOfKind(ctx.peer.target.db, ARTIFACT_FETCH_KIND);
    const breaks = await readArtifactInvariantBreaks(ctx.peer.target);
    const staged = await ctx.readStaged();

    expect({
      states: operations.map((operation) => operation.state),
      keys: staged.keys,
      mem: ctx.peer.target.readStoredFile(sleep.id, 'mem'),
      rows: staged.rows,
      breaks,
      readsOnlyThePeer: calls.every(
        (call) => call.url === ctx.readTarget.url && call.issuer === ctx.readTarget.issuer,
      ),
    }).toStrictEqual({
      states: ['succeeded'],
      keys: [sleep.id],
      mem: 'the memory',
      rows: [sleep.id],
      breaks: [],
      readsOnlyThePeer: true,
    });
  },
);

test('it never writes to a peer', async () => {
  const ctx = await setupTest();

  const repository = ctx.peer.connectPeer(ctx.peer.buildPeerTarget('t1.secret'));

  const signal = new AbortController().signal;

  const blob = { mediaType: 'application/octet-stream', digest: 'sha256:aa', sizeBytes: 1 };

  const writes = await Promise.allSettled([
    repository.hasBlob(blob, signal),
    repository.putBlob(blob, new ReadableStream(), signal),
    repository.putIndex(
      'move/t1',
      {
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.index.v1+json',
        manifests: [],
        annotations: {},
      },
      signal,
      'set:move/t1',
    ),
  ]);

  expect(writes.map((write) => write.status)).toStrictEqual(['rejected', 'rejected', 'rejected']);
});
