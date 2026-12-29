import { expect, mock, onTestFinished, test } from 'bun:test';
import type { ImpRef } from '@impz/api';
import { procedure as declareProcedure } from '@impz/api/public';
import type { ProcedureAccess } from '@impz/api/public';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { buildMockOperation } from '@impz/api/test-utils/build-mock-operation';
import { waitForOperation } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { oc } from '@orpc/contract';
import { ORPCError, Procedure, call } from '@orpc/server';
import { toSettledResult } from '@zgeoff/std';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { createProcedureRegistry } from '../api/create-procedure-registry';
import type { ApiPart, Call, ShowRefusal } from '../api/types';
import { StopRefusalError } from '../core/life/stop/stop-refusal-error';
import { buildRefused } from '../core/tables/refused';
import { createOperationRoutes } from '../features/events-and-operations/create-operation-routes';
import { createImpdTables } from '../impd/create-impd-tables';
import { createImp, readImpById } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import { buildCredentialGoneError } from '../platform/errors/build-credential-gone-error';
import { createRevocations } from '../services/access/auth/revocations';
import { removeTokenRecord, writeTokenRecord } from '../services/access/storage/list-token-records';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../test-utils/identity/build-mock-token-record';
import { buildMockImpRecord } from '../test-utils/imps/build-mock-imp-record';
import { buildMockNewImp } from '../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { seedOperation } from '../test-utils/platform/seed-operation';
import { bindProcedures, createImplementer } from './create-implementer';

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
  const InputSchema = z.strictObject({ target: z.string().transform((text) => text.trim()) });

  const database = await createTestDatabase();

  const db = database.db;

  const readImpRecordByRef = mock<(ref: ImpRef) => Promise<ImpRecord | undefined>>(() =>
    Promise.resolve(buildMockImpRecord({ name: 'dev-a' })),
  );

  const record = mock(() => {});

  const implementer = createImplementer({
    db,
    broker: { readSecretGeneration: () => Promise.resolve(null) },
    imps: { readImpRecordByRef },
    images: { readImage: () => Promise.resolve(undefined) },
    audit: { record },
    now: () => 0,
  });

  const clock = createFakeClock({ startMs: 1 });

  const core = await createImpdTables(
    db,
    {
      withImp: () => {
        throw new Error('Unexpected turn.');
      },
      requireRunningImp: () => {
        throw new Error('Unexpected start.');
      },
      countTurnQueue: () => 0,
      tracker: { count: () => 0 },
    },
    null,
  );

  const original = buildMockImpRecord({ name: 'orchard' });
  const audit = mock(() => {});

  const read = mock<(ref: ImpRef) => Promise<ImpRecord | undefined>>(() =>
    Promise.resolve(original),
  );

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

  const readImp = mock(() => Promise.resolve(buildMockImp({ id: original.id })));

  const bound = bindProcedures(
    {},
    registry,
    { press: { list: contract } },
    {
      deps: {
        db,
        clock,
        apiParts: {
          parts: core.earlyParts,
          selection: 'all',
          readViewImps: core.tableCore.readViewImps,
          readCredential: core.tableCore.readCredential,
        },
        revocations: createRevocations(),
        broker: { readSecretGeneration: () => Promise.resolve(null) },
        imps: { readImpRecordByRef: read, readImp },
        images: { readImage: () => Promise.resolve(undefined) },
        audit: { record: audit },
        now: clock.now,
      },
      readView: (_viewer, imp) => imp,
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
    implementer,
    readImpRecordByRef,
    record,
    audit,
    run,
    read,
    invoke,
    original,
    db,
    tableCore: core.tableCore,
    readImp,
  };
}

test('it runs a procedure whose metadata lets the caller in', async () => {
  const ctx = await setupTest();

  const handler = mock((): never => {
    throw new Error('the handler ran');
  });

  const procedure = ctx.implementer.system.info.handler(handler);

  await expect(
    call(procedure, undefined, {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['system', 'info'],
    }),
  ).rejects.toThrow();

  expect(handler).toHaveBeenCalledOnce();
});

test('it refuses a procedure without access metadata at a path the contract rules, before its handler runs', async () => {
  const ctx = await setupTest();

  const handler = mock((): never => {
    throw new Error('the handler ran');
  });

  const implemented = ctx.implementer.system.info.handler(handler);

  const stripped = new Procedure({ ...implemented['~orpc'], meta: {} });

  await expect(
    call(stripped, undefined, {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['system', 'info'],
    }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'this call has no access rule' });

  expect(handler).not.toHaveBeenCalled();
});

test('it reads the imp a call names once for the access check, the builder refusal and the audit', async () => {
  const ctx = await setupTest();

  const procedure = ctx.implementer.imps.sleep.handler((): never => {
    throw new Error('the handler ran');
  });

  const outcome = call(
    procedure,
    { name: 'dev-a' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'sleep'],
    },
  );

  await expect(outcome).rejects.toThrow();

  expect(ctx.readImpRecordByRef).toHaveBeenCalledTimes(1);
});

test('it records a failed destroy of a missing name by that name with no imp ID, after one read of the name', async () => {
  const ctx = await setupTest();

  ctx.readImpRecordByRef.mockImplementation(() => Promise.resolve(undefined));

  const procedure = ctx.implementer.imps.remove.handler((): never => {
    throw new Error('the handler ran');
  });

  const outcome = call(
    procedure,
    { name: 'dev-a' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'remove'],
    },
  );

  await expect(outcome).rejects.toThrow();

  expect(ctx.readImpRecordByRef).toHaveBeenCalledTimes(1);

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.remove',
      imp: { id: null, project: null, name: 'dev-a' },
    }),
    expect.anything(),
  );
});

test('it records a successful destroy of a name that was missing at the read with no imp ID, without reading the name again', async () => {
  const ctx = await setupTest();

  ctx.readImpRecordByRef.mockImplementation(() => Promise.resolve(undefined));

  const procedure = ctx.implementer.imps.remove.handler(() => ({}));

  await call(
    procedure,
    { name: 'dev-a' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'remove'],
    },
  );

  expect(ctx.readImpRecordByRef).toHaveBeenCalledTimes(1);

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.remove',
      imp: { id: null, project: null, name: 'dev-a' },
    }),
    null,
  );
});

test('it records a successful create against the imp its handler names, not an imp that the new name reads as', async () => {
  const ctx = await setupTest();

  ctx.readImpRecordByRef.mockImplementation(() =>
    Promise.resolve(buildMockImpRecord({ name: 'dev-a', id: 'imp-other' })),
  );

  const procedure = ctx.implementer.imps.create.handler((context) => {
    context.context.auditDetail.imp = { name: 'dev-a', id: 'imp-made', project: null };

    return buildMockOperation();
  });

  await call(
    procedure,
    { name: 'dev-a' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'create'],
    },
  );

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.create',
      imp: { id: 'imp-made', project: null, name: 'dev-a' },
    }),
    null,
  );
});

test('it records a successful fork against the ID in its output and the source project, with no read by that ID', async () => {
  const ctx = await setupTest();

  ctx.readImpRecordByRef.mockImplementation((ref) =>
    ref.kind === 'id'
      ? Promise.reject(new Error('the audit read the new imp by its ID'))
      : Promise.resolve(buildMockImpRecord({ name: ref.name, project: ref.project })),
  );

  const procedure = ctx.implementer.imps.fork.handler(() =>
    buildMockImp({ name: 'dev', id: 'imp-made', project: 'shop' }),
  );

  await call(
    procedure,
    { source: 'shop/pr-142', name: 'dev' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'fork'],
    },
  );

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.fork',
      imp: { id: 'imp-made', project: 'shop', name: 'dev' },
    }),
    null,
  );
});

test('it records a fork whose source read failed, by its new name in the source project, and never runs it', async () => {
  const ctx = await setupTest();

  const failure = new Error('source read failed');

  ctx.readImpRecordByRef.mockImplementation(() => Promise.reject(failure));

  const handler = mock(() => buildMockImp({ name: 'dev', id: 'imp-made' }));
  const procedure = ctx.implementer.imps.fork.handler(handler);

  const forking = call(
    procedure,
    { source: 'shop/pr-142', name: 'dev' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'fork'],
    },
  );

  await expect(forking).rejects.toThrow();

  expect(handler).not.toHaveBeenCalled();

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.fork',
      imp: { id: null, project: 'shop', name: 'dev' },
    }),
    failure,
  );
});

test('it records a fork whose source named by ID failed to read with no imp, not the new name with no project', async () => {
  const ctx = await setupTest();

  const failure = new Error('source read failed');

  ctx.readImpRecordByRef.mockImplementation(() => Promise.reject(failure));

  const handler = mock(() => buildMockImp({ name: 'dev', id: 'imp-made' }));
  const procedure = ctx.implementer.imps.fork.handler(handler);

  const forking = call(
    procedure,
    { source: '0b7a3f64-5717-4562-b3fc-2c963f66afa6', name: 'dev' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'fork'],
    },
  );

  await expect(forking).rejects.toThrow();

  expect(handler).not.toHaveBeenCalled();

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({ procedure: 'imps.fork', imp: null }),
    failure,
  );
});

test('it records a destroy whose read of the imp failed once, by the project and name it spells, and never runs it', async () => {
  const ctx = await setupTest();

  const failure = new Error('database is locked');

  ctx.readImpRecordByRef.mockImplementation(() => Promise.reject(failure));

  const handler = mock(() => ({}));
  const procedure = ctx.implementer.imps.remove.handler(handler);

  const destroying = call(
    procedure,
    { name: 'orchard/plot-7' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'remove'],
    },
  );

  await expect(destroying).rejects.toThrow();

  expect(handler).not.toHaveBeenCalled();

  expect(ctx.record).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      procedure: 'imps.remove',
      imp: { id: null, project: 'orchard', name: 'plot-7' },
    }),
    failure,
  );
});

test('it records a thrown credential refusal from a handler that audits only refusals', async () => {
  const ctx = await setupTest({
    audit: 'refusals',
    run: () => Promise.reject(buildCredentialGoneError()),
  });

  await expect(ctx.invoke()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect(ctx.audit).toHaveBeenCalledOnce();
});

test('it records a failed create in the project its input names', async () => {
  const ctx = await setupTest();

  const failure = new Error('create failed');

  ctx.readImpRecordByRef.mockImplementation(() => Promise.resolve(undefined));

  const procedure = ctx.implementer.imps.create.handler((): never => {
    throw failure;
  });

  const creating = call(
    procedure,
    { name: 'pr-142', project: 'shop' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'create'],
    },
  );

  await expect(creating).rejects.toThrow();

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.create',
      imp: { id: null, project: 'shop', name: 'pr-142' },
    }),
    failure,
  );
});

test('it records a successful create in the project its input names, with a generated name', async () => {
  const ctx = await setupTest();

  const procedure = ctx.implementer.imps.create.handler((context) => {
    context.context.auditDetail.imp = { name: 'imp-abcd', id: 'imp-made', project: 'shop' };

    return buildMockOperation();
  });

  await call(
    procedure,
    { project: 'shop' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'create'],
    },
  );

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.create',
      imp: { id: 'imp-made', project: 'shop', name: 'imp-abcd' },
    }),
    null,
  );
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

  ctx.read.mockResolvedValue(undefined);

  await expect(ctx.invoke()).rejects.toMatchObject({ code: 'NOT_FOUND' });

  expect(ctx.run).not.toHaveBeenCalled();
});

test('it refuses a call on an imp being sent without entering the handler', async () => {
  const ctx = await setupTest();

  ctx.read.mockResolvedValue({ ...ctx.original, moveState: 'sending' });

  await expect(ctx.invoke()).rejects.toMatchObject({ code: 'MOVING', data: { retryAfterS: 30 } });

  expect(ctx.run).not.toHaveBeenCalled();
});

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

  ctx.read.mockResolvedValue(undefined);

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

  ctx.read.mockResolvedValue(record);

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

  ctx.readImp.mockResolvedValue(buildMockImp({ name: 'orchard' }));

  await expect(ctx.invoke()).rejects.toThrow('A different imp took this name');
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

test.each(['receiving', 'moved'] as const)(
  'it hides an imp marked %s before checking scope',
  async (moveState) => {
    const ctx = await setupTest();

    ctx.read.mockResolvedValue({ ...ctx.original, moveState });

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

  ctx.read.mockResolvedValue({ ...ctx.original, moveState: 'sending' });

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

  const record = await createImp(ctx.db, buildMockNewImp({ name: 'closed' }));

  ctx.read.mockResolvedValue({ ...record, name: 'orchard' });

  const caller = buildMockPrincipal({ grants: row.grants, revokedBy: [] });

  await expect(ctx.invoke(caller)).rejects.toMatchObject(row.error);

  expect(ctx.run).toHaveBeenCalledOnce();

  const unchanged = await readImpById(ctx.db, record.id);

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

test('#operations.cancel decides again on the grants its token’s row holds when it writes, and leaves the create running', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const gate = Promise.withResolvers<undefined>();

  const ctx = await startTestImpd(stack, {
    frozenClockMs: Date.UTC(2026, 0, 1),
    cloneDisk: async (source, target) => {
      await gate.promise;

      await Bun.write(target, Bun.file(source));
    },
  });

  await ctx.createTestImage('ubuntu');

  const token = buildMockTokenRecord({ grants: [{ scope: 'manage', on: 'all' }] });

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({
    credentialId: token.id,
    revokedBy: [token.id],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const os = createImplementer({ ...ctx.impd, db: ctx.db, now: () => ctx.clock.now() });

  // the grants narrow to read once the route has asked for the cancel
  const routes = createOperationRoutes({
    ...ctx.impd,
    db: ctx.db,
    clock: ctx.clock,
    operations: {
      ...ctx.impd.governed.operations,
      cancel: async (id, check) => {
        await removeTokenRecord(ctx.db, token.id);
        await writeTokenRecord(ctx.db, { ...token, grants: [{ scope: 'read', on: 'all' }] }, []);

        await ctx.impd.governed.operations.cancel(id, check);
      },
    },
  });

  const created = await ctx.client.imps.create({ name: 'dev' });

  const cancelling = call(
    os.operations.cancel.handler(routes.cancel),
    { id: created.id },
    { context: { principal: caller, ends: null }, path: ['operations', 'cancel'] },
  );

  await expect(cancelling).rejects.toMatchObject({ code: 'FORBIDDEN' });

  gate.resolve(undefined);

  const ended = await waitForOperation(ctx.client, created.id);

  expect([ended.state, ended.cancelRequested]).toStrictEqual(['succeeded', false]);
});

test('#operations.wait hides a restore after a token loses its read grant', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, { frozenClockMs: Date.UTC(2026, 0, 1) });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'larch' });

  const id = await seedOperation(ctx.db, {
    kind: 'imp.restore',
    params: {},
    targetId: imp.id,
    state: 'ended',
    nowMs: ctx.now(),
  });

  const token = buildMockTokenRecord({ grants: [{ scope: 'read', on: { names: ['spruce'] } }] });

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({
    credentialId: token.id,
    revokedBy: [token.id],
    grants: [{ scope: 'read', on: 'all' }],
  });

  const deps = {
    ...ctx.impd,
    db: ctx.db,
    clock: ctx.clock,
    now: ctx.now,
    operations: ctx.impd.governed.operations,
  };

  const os = createImplementer(deps);
  const routes = createOperationRoutes(deps);

  const waiting = call(
    os.operations.wait.handler(routes.wait),
    { id },
    { context: { principal: caller, ends: null }, path: ['operations', 'wait'] },
  );

  await expect(waiting).rejects.toMatchObject({ code: 'NOT_FOUND' });
});
