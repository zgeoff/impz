import { expect, mock, test } from 'bun:test';
import type { ImpRef } from '@impz/api';
import { procedure as declareProcedure } from '@impz/api/public';
import type { ProcedureAccess } from '@impz/api/public';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { oc } from '@orpc/contract';
import { ORPCError, Procedure, call } from '@orpc/server';
import { toSettledResult } from '@zgeoff/std';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { StopRefusalError } from '../core/life/stop/stop-refusal-error';
import { readImpById } from '../core/rows/list-imps';
import { buildRefused } from '../core/tables/refused';
import { openImpdTables } from '../impd/open-impd-tables';
import { toCallerError } from '../impd/to-caller-error';
import { ImpdError } from '../platform/errors/impd-error';
import { buildCredentialGoneRefusal } from '../services/access/build-credential-gone-refusal';
import { showRefusal } from '../services/access/show-refusal';
import type { CheckedImp } from '../services/access/types';
import { buildMockCoreImp } from '../test-utils/core/build-mock-core-imp';
import { buildMockNewImp } from '../test-utils/core/build-mock-new-imp';
import { createImp } from '../test-utils/platform/create-imp';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { updateImpMove } from '../test-utils/platform/seed-move-claim';
import { buildMockPrincipal } from '../test-utils/services/build-mock-principal';
import { buildMockTokenRecord } from '../test-utils/services/build-mock-token-record';
import { createTestAccess } from '../test-utils/services/create-test-access';
import { removeTokenRecord } from '../test-utils/services/remove-token-record';
import { writeTokenRecord } from '../test-utils/services/write-token-record';
import { createImplementer } from './create-implementer';
import { createProcedureRegistry } from './create-procedure-registry';
import { toRefusalError } from './to-refusal-error';
import type { ApiPart, Call, ShowRefusal } from './types';

interface TargetInput {
  readonly target: string;
}

interface Example {
  readonly otherParts?: readonly ApiPart[];
  readonly audit?: 'refusals';
  readonly onClaimedImp?: 'refused' | 'answers';
  readonly scope?: 'exec' | 'read';
  readonly run?: (input: TargetInput, request: Call) => Promise<unknown>;
  readonly tailor?: ShowRefusal;
}

async function setupTest(example: Example = {}) {
  const RefusalDataSchema = z.strictObject({ blocked: z.number() });

  const InputSchema = z.strictObject({
    target: z.string().transform((text) => text.trim()),
    waitSeconds: z.number().optional(),
  });

  const database = await createTestDatabase();

  const db = database.db;
  const clock = createFakeClock({ startMs: 1 });

  const tables = await openImpdTables(db, {
    activity: { isBusy: () => false, uses: () => ({}) },
    reservedLabel: null,
  });

  const original = buildMockCoreImp({ name: 'orchard', project: null });
  const audit = mock(() => {});
  const read = mock<(ref: ImpRef) => Promise<CheckedImp | null>>(() => Promise.resolve(original));

  const access = {
    on: 'imp',
    scope: example.scope ?? 'exec',
    fields: ['target'],
    ...(example.audit && { audit: example.audit }),
  } as const satisfies ProcedureAccess;

  const leaf = declareProcedure({
    access,
    refusals: ['DEFERRED'],
    answersWithin: { seconds: 2 },
    whenCallerLeaves: 'ends',
    canRepeat: false,
    onClaimedImp: example.onClaimedImp ?? 'refused',
  })
    .input(InputSchema)
    .output(z.string());

  const contract = oc
    .errors({
      DEFERRED: { message: 'Deferred', data: RefusalDataSchema },
      NOT_FOUND: { message: 'missing', data: z.object({ kind: z.string(), name: z.string() }) },
      UNAUTHORIZED: { message: 'Unauthorized' },
      FORBIDDEN: { message: 'Forbidden', data: z.unknown() },
      MOVING: { message: 'Moving', data: z.object({ retryAfterS: z.number() }) },
      MOVED: { message: 'Moved', data: z.object({ name: z.string() }) },
      ARRIVING: { message: 'Arriving', data: z.object({ name: z.string() }) },
    })
    .meta({ name: 'policy', init: (meta) => ({ ...meta, ...leaf.rules }) })
    .input(leaf.input)
    .output(leaf.output);

  const run = mock(
    example.run ??
      ((_input: z.output<typeof InputSchema>, request: Call) => Promise.resolve(request.impID)),
  );

  const tailor: ShowRefusal =
    example.tailor ?? ((refusal) => Promise.resolve({ ...refusal, data: { blocked: 1 } }));

  const registry = createProcedureRegistry(
    {
      cider: { procedures: { press: { list: leaf } } },
      orchard: {
        errors: {
          DEFERRED: { status: 409, tailor: true, message: 'Deferred', data: RefusalDataSchema },
        },
      },
    },
    [
      { name: 'cider', procedures: { press: { list: run } } },
      ...(example.otherParts ?? [{ name: 'orchard', refusals: { DEFERRED: tailor } }]),
    ],
    { 'press.list': 'cider' },
    'inner',
  );

  const showImp = mock(() => Promise.resolve(buildMockImp({ id: original.id })));
  const logFailure = mock<(failure: unknown) => void>(() => {});

  const bound = createImplementer(
    registry,
    { press: { list: contract } },
    {
      deps: {
        access: createTestAccess({
          db,
          readImp: read,
          audit: { record: audit },
          readCredential: tables.readCredential,
          now: clock.now,
        }),
        toCallerError,
        showRefusal,
        clock,
        now: clock.now,
        logFailure,
      },
      showImp,
    },
  );

  const group: unknown = Reflect.get(bound.router, 'press');

  invariant(group !== null && typeof group === 'object');

  const leafHandler: unknown = Reflect.get(group, 'list');

  invariant(leafHandler instanceof Procedure);

  const invoke = (
    principal = buildMockPrincipal({ revokedBy: [] }),
    input?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> =>
    call(leafHandler, input ?? { target: ' orchard ' }, {
      context: { principal, ends: null },
      path: ['press', 'list'],
      signal,
    });

  return {
    audit,
    run,
    read,
    invoke,
    original,
    db,
    tableCore: tables,
    showImp,
    logFailure,
  };
}

test('it records a thrown credential refusal from a handler that audits only refusals', async () => {
  const ctx = await setupTest({
    audit: 'refusals',
    run: () => Promise.reject(toRefusalError(buildCredentialGoneRefusal())),
  });

  await expect(ctx.invoke()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect(ctx.audit).toHaveBeenCalledOnce();
});

test('it parses a part input before resolving the audited target once', async () => {
  const ctx = await setupTest();
  const result = await ctx.invoke();

  expect(result).toBe(ctx.original.id);

  expect(ctx.read).toHaveBeenCalledExactlyOnceWith({
    kind: 'name',
    project: null,
    name: 'orchard',
  });

  expect(ctx.audit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      procedure: 'press.list',
      imp: { id: ctx.original.id, name: 'orchard', project: null },
    }),
    null,
  );
});

test('it rejects undeclared keys before touching a target or auditing the call', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.invoke(undefined, { target: 'orchard', extra: 'discard' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  expect(ctx.read).not.toHaveBeenCalled();
  expect(ctx.audit).not.toHaveBeenCalled();
});

test('it hides an out-of-scope imp without running the part', async () => {
  const ctx = await setupTest({ audit: 'refusals' });

  await expect(
    ctx.invoke(
      buildMockPrincipal({ revokedBy: [], grants: [{ scope: 'manage', on: { names: ['west'] } }] }),
    ),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });

  expect(ctx.run).not.toHaveBeenCalled();
  expect(ctx.audit).toHaveBeenCalledOnce();
});

test('it hides a missing target on a part owned by another group', async () => {
  const ctx = await setupTest();

  ctx.read.mockResolvedValue(null);

  await expect(ctx.invoke()).rejects.toMatchObject({ code: 'NOT_FOUND' });

  expect(ctx.run).not.toHaveBeenCalled();
});

test('it refuses a call on an imp being sent without entering the handler', async () => {
  const ctx = await setupTest();

  await createImp(ctx.db, buildMockNewImp({ name: 'orchard', moveState: 'sending' }));

  ctx.read.mockImplementation(ctx.tableCore.imps.readImpByRef);

  await expect(ctx.invoke()).rejects.toMatchObject({ code: 'MOVING', data: { retryAfterS: 30 } });

  expect(ctx.run).not.toHaveBeenCalled();
});

test.each(['ARRIVING', 'MOVED'])(
  'it passes on the %s of a write when a move hides the imp after the access check',
  async (code) => {
    const ctx = await setupTest({
      run: () => Promise.resolve(buildRefused(code, 'Another host has it', { name: 'orchard' })),
    });

    await expect(ctx.invoke()).rejects.toMatchObject({
      code,
      message: 'Another host has it',
      data: { name: 'orchard' },
    });
  },
);

test('it keeps the signal from the caller when the procedure ends on departure', async () => {
  const ctx = await setupTest({
    run: (_input, request) => Promise.resolve(String(request.signal.aborted)),
  });

  await expect(ctx.invoke(undefined, undefined, AbortSignal.abort())).resolves.toBe('true');
});

test('it audits a handler refusal after a credential expires', async () => {
  const ctx = await setupTest({
    audit: 'refusals',
    run: () => Promise.resolve(buildRefused('UNAUTHORIZED', 'Expired')),
  });

  await expect(ctx.invoke()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect(ctx.audit).toHaveBeenCalledOnce();
});

test.each([{ scope: 'read' as const }, { audit: 'refusals' as const }])(
  'it skips audit on success for %j',
  async (options) => {
    const ctx = await setupTest(options);

    await ctx.invoke();

    expect(ctx.audit).not.toHaveBeenCalled();
  },
);

test('it validates a part output before recording success', async () => {
  const ctx = await setupTest({ run: () => Promise.resolve(42) });

  await expect(ctx.invoke()).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

  expect(ctx.audit).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ code: 'INTERNAL_SERVER_ERROR' }),
  );
});

test('it tailors a hook refusal using another part before checking data', async () => {
  const ctx = await setupTest({
    run: () => Promise.resolve(buildRefused('DEFERRED', 'Try later', { count: 4 })),
  });

  await expect(ctx.invoke()).rejects.toMatchObject({ code: 'DEFERRED', data: { blocked: 1 } });
});

test.each([
  {
    title: 'an undeclared code',
    code: 'OTHER',
    answer: buildRefused('OTHER', 'Unavailable'),
    reason: 'undeclared refusal OTHER',
  },
  {
    title: 'a replaced code',
    code: 'DEFERRED',
    answer: buildRefused('NOT_FOUND', 'Missing'),
    reason: 'invalid refusal for DEFERRED',
  },
  {
    title: 'malformed data',
    code: 'DEFERRED',
    answer: buildRefused('DEFERRED', 'Later', { blocked: true }),
    reason: 'invalid data for DEFERRED',
  },
])('it fails internally on $title', async (row) => {
  const ctx = await setupTest({
    run: () => Promise.resolve(buildRefused(row.code, 'Failure')),
    tailor: () => Promise.resolve(row.answer),
  });

  await expect(ctx.invoke()).rejects.toThrow(row.reason);
});

test('it audits a refusal when a ticket target is missing even for a wide grant', async () => {
  const ctx = await setupTest({ audit: 'refusals' });

  ctx.read.mockResolvedValue(null);

  await expect(ctx.invoke()).rejects.toMatchObject({ code: 'NOT_FOUND' });

  expect(ctx.audit).toHaveBeenCalledOnce();
});

test('it rechecks a credential removed in the handler before writing', async () => {
  const token = buildMockTokenRecord();

  const ctx = await setupTest({
    run: async (_input, request) => {
      await removeTokenRecord(ctx.db, token.id);

      return ctx.tableCore.transact(async (trx) => {
        const proof = await ctx.tableCore.imps.writeImp(
          trx,
          { id: request.impID, by: request.by },
          { name: 'renamed' },
        );

        return 'kind' in proof ? proof : proof.name;
      });
    },
  });

  await writeTokenRecord(ctx.db, token, []);

  const record = await createImp(ctx.db, buildMockNewImp({ name: 'orchard' }));

  ctx.read.mockImplementation(ctx.tableCore.imps.readImpByRef);

  await expect(
    ctx.invoke(buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] })),
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect(ctx.run).toHaveBeenCalledOnce();

  const original = await readImpById(ctx.db, record.id);

  expect(original?.name).toBe('orchard');
});

test('it never switches a resolved target to another imp that took the name', async () => {
  const ctx = await setupTest({
    run: (_input, request) =>
      ctx.tableCore.transact(async (trx) => {
        const proof = await ctx.tableCore.imps.writeImp(
          trx,
          { id: request.impID, by: request.by },
          { name: 'renamed' },
        );

        return 'kind' in proof ? proof : proof.name;
      }),
  });

  await createImp(ctx.db, buildMockNewImp({ name: 'orchard' }));

  await expect(ctx.invoke()).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: 'orchard' },
  });
});

test('it validates the identity and schema returned by showImp', async () => {
  const ctx = await setupTest({
    run: async (_input, request) => {
      const view = await request.showImp(request.impID);

      return view.id;
    },
  });

  ctx.showImp.mockResolvedValue(buildMockImp({ name: 'orchard' }));

  await expect(ctx.invoke()).rejects.toThrow('A different imp took this name');
});

test.each([
  {
    title: 'the code and message of work that failed',
    failure: new ImpdError('VM_ALIVE', { message: 'The VM still runs.' }),
    error: { code: 'VM_ALIVE', message: 'The VM still runs.' },
    logged: [],
  },
  {
    title: 'an internal error for a failure that impd does not know, and logs it,',
    failure: new Error('EACCES: /var/lib/impd/secret'),
    error: { code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
    logged: [new Error('EACCES: /var/lib/impd/secret')],
  },
])('it answers with $title after it was stored', async (row) => {
  const ctx = await setupTest({
    run: async (_input, request) => {
      const answer = await request.answer(
        { operationID: 'job', ended: Promise.reject(row.failure) },
        () => Promise.resolve('never shown'),
      );

      return JSON.stringify(answer);
    },
  });

  const answer = await ctx.invoke(undefined, { target: 'orchard', waitSeconds: 25 });

  expect(JSON.parse(String(answer))).toStrictEqual({
    operationID: 'job',
    state: 'failed',
    result: null,
    error: row.error,
  });

  expect(ctx.logFailure.mock.calls.flat()).toStrictEqual([...row.logged]);
});

test('it refuses to bind an inner procedure missing its refusal handler', async () => {
  await expect(setupTest({ otherParts: [] })).rejects.toThrow(/press.list.*DEFERRED/u);
});

test('it supplies retry information for a move claimed during the call', async () => {
  const ctx = await setupTest({
    run: () => Promise.resolve(buildRefused('MOVING', 'This imp is moving.')),
  });

  await expect(ctx.invoke()).rejects.toMatchObject({ code: 'MOVING', data: { retryAfterS: 30 } });
});

test('it rejects malformed retry information from a part', async () => {
  const ctx = await setupTest({
    run: () => Promise.resolve(buildRefused('MOVING', 'Moving', { retryAfterS: false })),
  });

  await expect(ctx.invoke()).rejects.toThrow('invalid data for MOVING');
});

test.each([
  { moveState: 'receiving', onClaimedImp: 'refused', code: 'ARRIVING' },
  { moveState: 'receiving', onClaimedImp: 'answers', code: 'ARRIVING' },
  { moveState: 'moved', onClaimedImp: 'refused', code: 'MOVED' },
  { moveState: 'moved', onClaimedImp: 'answers', code: 'MOVED' },
] as const)(
  'it answers $code to a caller who may use an imp that is $moveState, on a call that is $onClaimedImp',
  async (row) => {
    const ctx = await setupTest({ onClaimedImp: row.onClaimedImp });

    await createImp(ctx.db, buildMockNewImp({ name: 'orchard', moveState: row.moveState }));

    ctx.read.mockImplementation(ctx.tableCore.imps.readImpByRef);

    await expect(ctx.invoke()).rejects.toMatchObject({ code: row.code, data: { name: 'orchard' } });

    expect(ctx.run).not.toHaveBeenCalled();
  },
);

test.each([
  { scope: 'exec', expected: { code: 'MOVED', data: { name: 'orchard' } } },
  { scope: 'read', expected: { code: 'NOT_FOUND', data: { kind: 'imp', name: 'orchard' } } },
] as const)(
  'it answers $expected.code to the second check of a $scope call when the imp is handed over in between',
  async (row) => {
    const ctx = await setupTest({
      scope: row.scope,
      onClaimedImp: 'answers',
      run: async (_input, request) => {
        await updateImpMove(ctx.db, request.impID, 'moved');

        return ctx.tableCore.transact(async (trx) => {
          const imp = await ctx.tableCore.imps.readImp(request.impID, trx);

          invariant(imp);

          return request.by(trx, imp);
        });
      },
    });

    await createImp(ctx.db, buildMockNewImp({ name: 'orchard' }));

    ctx.read.mockImplementation(ctx.tableCore.imps.readImpByRef);

    await expect(ctx.invoke()).rejects.toMatchObject(row.expected);
  },
);

test('it answers NOT_FOUND to a read of an imp that a move hides', async () => {
  const ctx = await setupTest({ scope: 'read', onClaimedImp: 'answers' });

  await createImp(ctx.db, buildMockNewImp({ name: 'orchard', moveState: 'moved' }));

  ctx.read.mockImplementation(ctx.tableCore.imps.readImpByRef);

  await expect(ctx.invoke()).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: 'orchard' },
  });
});

test.each(['receiving', 'moved'] as const)(
  'it hides an imp with a %s claim from a caller who may only read it',
  async (moveState) => {
    const ctx = await setupTest();

    await createImp(ctx.db, buildMockNewImp({ name: 'orchard', moveState }));

    ctx.read.mockImplementation(ctx.tableCore.imps.readImpByRef);

    const reader = buildMockPrincipal({ grants: [{ scope: 'read', on: 'all' }], revokedBy: [] });

    await expect(ctx.invoke(reader)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'imp orchard not found',
      data: { kind: 'imp', name: 'orchard' },
    });

    expect(ctx.run).not.toHaveBeenCalled();
  },
);

test('it uses the current token grants when checking access', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord({ scope: 'read' });

  await writeTokenRecord(ctx.db, token, []);

  await expect(ctx.invoke(buildMockPrincipal({ credentialId: token.id }))).rejects.toMatchObject({
    code: 'FORBIDDEN',
    data: { reason: 'scope' },
  });

  expect(ctx.run).not.toHaveBeenCalled();
});

test('it hides a moving imp when the live grant no longer reaches it', async () => {
  const ctx = await setupTest();

  await createImp(ctx.db, buildMockNewImp({ name: 'orchard', moveState: 'sending' }));

  ctx.read.mockImplementation(ctx.tableCore.imps.readImpByRef);

  const token = buildMockTokenRecord({ imps: ['west'] });

  await writeTokenRecord(ctx.db, token, []);

  await expect(ctx.invoke(buildMockPrincipal({ credentialId: token.id }))).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });

  expect(ctx.run).not.toHaveBeenCalled();
});

test('it checks host management on the refreshed caller for both handler and refusal', async () => {
  const ctx = await setupTest({
    run: (_input, request) => {
      const manager = request.caller.access.isHostManager(1);

      return Promise.resolve(buildRefused('DEFERRED', String(manager)));
    },
    tailor: (failure, caller) =>
      Promise.resolve({
        ...failure,
        message: `${failure.message} ${String(caller.access.isHostManager(1))}`,
        data: { blocked: 1 },
      }),
  });

  const token = buildMockTokenRecord({ scope: 'exec' });

  await writeTokenRecord(ctx.db, token, []);

  await expect(ctx.invoke(buildMockPrincipal({ credentialId: token.id }))).rejects.toMatchObject({
    code: 'DEFERRED',
    message: 'false false',
  });
});

test('it passes current grants to the part and refusal handler', async () => {
  const ctx = await setupTest({
    run: (_input, request) =>
      Promise.resolve(buildRefused('DEFERRED', String(request.caller.principal.grants[0]?.scope))),
    tailor: (failure, caller) =>
      Promise.resolve({
        ...failure,
        message: `${failure.message} ${String(caller.principal.grants[0]?.scope)}`,
        data: { blocked: 1 },
      }),
  });

  const token = buildMockTokenRecord({ scope: 'exec' });

  await writeTokenRecord(ctx.db, token, []);

  await expect(ctx.invoke(buildMockPrincipal({ credentialId: token.id }))).rejects.toMatchObject({
    code: 'DEFERRED',
    message: 'exec exec',
  });
});

test.each([
  {
    title: 'an imp outside every grant',
    grants: [{ scope: 'exec', on: { names: ['orchard'] } }],
    error: {
      code: 'NOT_FOUND',
      message: 'imp orchard not found',
      data: { kind: 'imp', name: 'orchard' },
    },
  },
  {
    title: 'a visible imp without write access',
    grants: [
      { scope: 'exec', on: { names: ['orchard'] } },
      { scope: 'read', on: 'all' },
    ],
    error: {
      code: 'FORBIDDEN',
      data: { reason: 'imp_out_of_scope', closest: { scope: 'read', on: 'all' } },
    },
  },
] as const)('it checks visibility again at the write for $title', async (row) => {
  const ctx = await setupTest({
    run: (_input, request) =>
      ctx.tableCore.transact(async (trx) => {
        const proof = await ctx.tableCore.imps.writeImp(
          trx,
          { id: request.impID, by: request.by },
          { name: 'renamed' },
        );

        return 'kind' in proof ? proof : proof.name;
      }),
  });

  await createImp(ctx.db, buildMockNewImp({ name: 'closed' }));

  const closed = await ctx.tableCore.imps.readImpByRef({
    kind: 'name',
    project: null,
    name: 'closed',
  });

  invariant(closed);

  ctx.read.mockResolvedValue({ ...closed, name: 'orchard' });

  const caller = buildMockPrincipal({ grants: row.grants, revokedBy: [] });

  await expect(ctx.invoke(caller)).rejects.toMatchObject(row.error);

  expect(ctx.run).toHaveBeenCalledOnce();

  const unchanged = await readImpById(ctx.db, closed.id);

  expect(unchanged?.name).toBe('closed');
});

test('it checks the current caller before tailoring a refusal thrown by a stop hook', async () => {
  const ctx = await setupTest({
    run: () => Promise.reject(new StopRefusalError(buildRefused('DEFERRED', 'Wait'))),
    tailor: (failure, caller) =>
      Promise.resolve({
        ...failure,
        message: String(caller.principal.grants[0]?.scope),
        data: { blocked: 1 },
      }),
  });

  const token = buildMockTokenRecord({ scope: 'exec' });

  await writeTokenRecord(ctx.db, token, []);

  await expect(ctx.invoke(buildMockPrincipal({ credentialId: token.id }))).rejects.toMatchObject({
    code: 'DEFERRED',
    message: 'exec',
    data: { blocked: 1 },
  });
});

test('it rejects invalid data in a tailored stop refusal', async () => {
  const ctx = await setupTest({
    run: () => Promise.reject(new StopRefusalError(buildRefused('DEFERRED', 'Wait'))),
    tailor: (failure) => Promise.resolve({ ...failure, data: { blocked: false } }),
  });

  await expect(ctx.invoke()).rejects.toThrow('invalid data for DEFERRED');
});

test('it returns an unauthorized response if the token goes while the stop hook runs', async () => {
  const token = buildMockTokenRecord();

  const ctx = await setupTest({
    run: async () => {
      await removeTokenRecord(ctx.db, token.id);

      throw new StopRefusalError(buildRefused('DEFERRED', 'Wait'));
    },
  });

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });

  const response = await toSettledResult(ctx.invoke(caller));

  invariant(response.status === 'rejected');
  invariant(response.reason instanceof ORPCError);

  expect(response.reason.code).toBe('UNAUTHORIZED');
});
