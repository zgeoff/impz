import { expect, onTestFinished, test } from 'bun:test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import {
  IMP_ERRORS,
  ImpSchema,
  ProtocolSchemaSchema,
  collectProcedureAccess,
  impContract,
  procedureOwners,
  publicParts,
} from '@impz/api';
import type { PublicPart } from '@impz/api/public';
import { buildMockSystemInfo } from '@impz/api/test-utils/build-mock-system-info';
import { isRecord } from '@zgeoff/std';
import { run as runChild } from '@zgeoff/testing/process';
import { startStubServer } from '@zgeoff/testing/server';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { checkPublicContract } from '../src/test-utils/check-public-contract';
import { omitCommandsRegistration } from '../src/test-utils/omit-commands-registration';
import { omitEventsRegistration } from '../src/test-utils/omit-events-registration';
import { generatePublicApi } from './generate-public-api';
import { PublicPartSchema } from './public-part-schema';

function setupTest() {
  const root = mkdtempSync(join(tmpdir(), 'api-parts-'));

  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const source = join(root, 'daemon');
  const output = join(root, 'api/src/generated');
  const apiRoot = join(import.meta.dir, '../../libs/api');
  const committed = join(apiRoot, 'src/generated');
  const daemon = join(import.meta.dir, '../../services/daemon/src');

  symlinkSync(join(import.meta.dir, '../node_modules'), join(root, 'node_modules'));
  mkdirSync(join(root, 'api'), { recursive: true });

  const install = () => {
    cpSync(join(apiRoot, 'src'), join(root, 'api/src'), { recursive: true });
    cpSync(join(apiRoot, 'package.json'), join(root, 'api/package.json'));
    symlinkSync(join(apiRoot, 'node_modules'), join(root, 'api/node_modules'));
  };

  const setupGenerator = () => {
    install();
    rmSync(output, { recursive: true });
    mkdirSync(join(root, 'libs'));
    symlinkSync(join(root, 'api'), join(root, 'libs/api'));
    cpSync(import.meta.dir, join(root, 'scripts/generate'), { recursive: true });
    mkdirSync(join(root, 'scripts/node_modules/@impz'), { recursive: true });
    symlinkSync(join(root, 'api'), join(root, 'scripts/node_modules/@impz/api'));
  };

  const setupSchemas = () => {
    setupGenerator();

    const repo = join(import.meta.dir, '../..');
    const cli = join(root, 'apps/cli');

    for (const file of [
      'package.json',
      'scripts/render-protocol-schema.ts',
      'apps/cli/package.json',
      'apps/cli/src/output/build-json-output-schema.ts',
    ]) {
      cpSync(join(repo, file), join(root, file));
    }

    symlinkSync(cli, join(root, 'scripts/node_modules/@impz/cli'));
    symlinkSync(join(root, 'scripts/node_modules'), join(cli, 'node_modules'));

    return (...args: string[]) =>
      Bun.spawnSync([process.execPath, 'run', 'gen:parts', ...args], { cwd: root });
  };

  const runGenerator = () =>
    Bun.spawnSync([process.execPath, 'scripts/generate/generate-parts.ts'], { cwd: root });

  // the contract and the generated part lists of a build without one feature's folder
  const generateWithout = (feature: string, assembly: 'create-guest-parts' | 'create-parts') => {
    setupGenerator();

    const built = join(root, 'services/daemon/src');

    for (const parts of ['features', 'services']) {
      cpSync(join(daemon, parts), join(built, parts), {
        recursive: true,
        filter: (path) => path !== join(daemon, 'features', feature),
      });
    }

    const daemonModules = join(daemon, '../node_modules');
    const fixtureModules = join(built, '../node_modules');

    cpSync(daemonModules, fixtureModules, {
      recursive: true,
      filter: (path) => path !== join(daemonModules, '@impz/api'),
    });

    symlinkSync(join(root, 'api'), join(fixtureModules, '@impz/api'));

    const generated = runGenerator();

    invariant(generated.exitCode === 0, generated.stderr.toString());

    for (const file of ['impd/create-guest-parts.ts', 'impd/create-parts.ts']) {
      cpSync(join(daemon, file), join(built, file));
    }

    const edited = join(built, `impd/${assembly}.ts`);

    return { original: readFileSync(edited, 'utf8'), edited };
  };

  const readLegacyDeclarations = (): Promise<unknown> =>
    import(join(root, 'api/src/legacy/index.ts'));

  const tree = (directory: string = committed) =>
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .toSorted()
      .map((path) => ({ file: relative(directory, path), bytes: readFileSync(path, 'utf8') }));

  const listPaths = (node: unknown, path: readonly string[] = []): string[] => {
    if (!isRecord(node)) {
      return [];
    }

    return 'rules' in node
      ? [path.join('.')]
      : Object.entries(node).flatMap(([name, child]) => listPaths(child, [...path, name]));
  };

  // what the daemon's own files declare, read without the generator
  const readDeclared = async () => {
    const files = [...new Bun.Glob('{features,services}/*/public.ts').scanSync(daemon)];

    const declarations = await Promise.all(
      files.map(async (file): Promise<PublicPart> => {
        const declaration: unknown = await import(join(daemon, file));

        return z.object({ PUBLIC: PublicPartSchema }).parse(declaration).PUBLIC;
      }),
    );

    return {
      parts: files.map((file) => basename(dirname(file))),
      procedures: declarations.flatMap((part) => listPaths(part.procedures)),
      errors: declarations.flatMap((part) => Object.keys(part.errors ?? {})),
      impFields: declarations.flatMap((part) => Object.keys(part.impFields ?? {})),
    };
  };

  return {
    readDeclared,
    root,
    source,
    output,
    daemon,
    committed,
    tree,
    install,
    setupGenerator,
    setupSchemas,
    runGenerator,
    generateWithout,
    readLegacyDeclarations,
  };
}

test('it renders the protocol and CLI and type-checks the shared schema without guest services', async () => {
  const ctx = setupTest();
  const run = ctx.setupSchemas();
  const repo = join(import.meta.dir, '../..');

  await Bun.write(join(ctx.root, 'services/daemon/src/features/fruit/DESIGN.md'), '# Fruit\n');

  await Bun.write(
    join(ctx.root, 'services/daemon/src/features/fruit/public.ts'),
    `import { ImpRefInputSchema, procedure } from '@impz/api/public';
import * as z from 'zod';
const get=procedure({access:{on:'imp',scope:'read',fields:['name']},refusals:[],answersWithin:{seconds:2},whenCallerLeaves:'ends',canRepeat:true,onClaimedImp:'answers'}).input(ImpRefInputSchema).output('imp');
export const PUBLIC={procedures:{imps:{get}},impFields:{orchardName:z.string().optional()}};
`,
  );

  const result = run();
  const check = run('--check');
  const protocol = readFileSync(join(ctx.root, 'libs/api/protocol-schema.json'), 'utf8');
  const cli = readFileSync(join(ctx.root, 'apps/cli/json-output-schema.json'), 'utf8');
  const config = join(ctx.root, 'tsconfig.json');

  await Bun.write(
    config,
    JSON.stringify({
      extends: join(repo, 'tsconfig.base.json'),
      compilerOptions: {
        rootDir: '.',
        typeRoots: [join(repo, 'node_modules/@types')],
        types: ['bun'],
      },
      files: ['api/src/protocols/build-protocol-schema.ts'],
    }),
  );

  const typecheck = Bun.spawnSync([join(repo, 'node_modules/.bin/tsrs'), '--fast', '-p', config]);

  expect({
    exit: result.exitCode,
    check: check.exitCode,
    protocolHasField: protocol.includes('"orchardName"'),
    cliHasField: cli.includes('"orchardName"'),
    hasServices: protocol.includes('"services.logs"'),
    types: { code: typecheck.exitCode, diagnostics: typecheck.stdout.toString() },
  }).toStrictEqual({
    exit: 0,
    check: 0,
    protocolHasField: true,
    cliHasField: true,
    hasServices: false,
    types: { code: 0, diagnostics: '' },
  });
});

test.each([
  'libs/api/protocol-schema.json',
  'apps/cli/json-output-schema.json',
  'libs/api/src/generated/public-parts.ts',
  'services/daemon/src/impd/generated-parts/folders.json',
  'services/daemon/src/impd/generated-parts/part-migrations.ts',
  'services/daemon/src/platform/db/generated-core-migrations.ts',
])('it reports a missing %s without recreating it in check mode', (file) => {
  const ctx = setupTest();
  const run = ctx.setupSchemas();
  const path = join(ctx.root, file);
  const initial = run();

  invariant(initial.exitCode === 0, initial.stderr.toString());
  rmSync(path);

  const result = run('--check');

  expect({
    exit: result.exitCode,
    exists: existsSync(path),
    error: result.stderr.toString(),
  }).toStrictEqual({
    exit: 1,
    exists: false,
    error: expect.stringContaining(basename(file)),
  });
});

test.each([
  'libs/api/protocol-schema.json',
  'apps/cli/json-output-schema.json',
  'libs/api/src/generated/retired.ts',
  'services/daemon/src/impd/generated-parts/part-columns.ts',
])('it leaves stale %s unchanged in check mode', async (file) => {
  const ctx = setupTest();
  const run = ctx.setupSchemas();
  const path = join(ctx.root, file);
  const initial = run();

  invariant(initial.exitCode === 0, initial.stderr.toString());

  await Bun.write(path, 'stale');

  const result = run('--check');
  const content = readFileSync(path, 'utf8');

  expect({ exit: result.exitCode, content, error: result.stderr.toString() }).toStrictEqual({
    exit: 1,
    content: 'stale',
    error: expect.stringContaining(basename(file)),
  });
});

test('it regenerates from packages with no previous output', () => {
  const ctx = setupTest();

  ctx.setupGenerator();

  const result = ctx.runGenerator();

  expect({ exit: result.exitCode, error: result.stderr.toString() }).toStrictEqual({
    exit: 0,
    error: '',
  });

  expect(ctx.tree(ctx.output).map((entry) => entry.file)).toStrictEqual([
    'caller-contract.ts',
    'collect-client-groups.ts',
    'part-fields.ts',
    'part-flag-schemas.ts',
    'public-parts.ts',
  ]);
});

test('it regenerates from no previous output a part whose answer holds the fields another part adds to an imp', async () => {
  const ctx = setupTest();

  ctx.setupGenerator();

  const features = join(ctx.root, 'services/daemon/src/features');

  await Bun.write(join(features, 'orchard/DESIGN.md'), '# Orchard\n');

  await Bun.write(
    join(features, 'orchard/public.ts'),
    "import * as z from 'zod'; export const PUBLIC={impFields:{orchardName:z.string().optional()}};\n",
  );

  await Bun.write(join(features, 'fruit/DESIGN.md'), '# Fruit\n');

  await Bun.write(
    join(features, 'fruit/public.ts'),
    `
 import { procedure } from '@impz/api/public';
 import { ImpEventSchema } from '@impz/api/public/imp-event-schema';
 import * as z from 'zod';
 const rules={access:{on:'any',scope:'read'},refusals:[],answersWithin:null,whenCallerLeaves:'ends',canRepeat:true,onClaimedImp:'names no imp'} as const;
 export const PUBLIC={
  procedures:{fruit:{latest:procedure(rules).input(z.strictObject({})).output(ImpEventSchema)}},
 };
 `,
  );

  const result = ctx.runGenerator();

  expect({ exit: result.exitCode, error: result.stderr.toString() }).toStrictEqual({
    exit: 0,
    error: '',
  });

  const projection: unknown = await import(join(ctx.root, 'api/src/index.ts'));

  const ObjectSchema = z.object({ shape: z.record(z.string(), z.unknown()) });
  const ApiSchema = z.object({ procedureOwners: z.unknown(), ImpSchema: ObjectSchema });
  const api = ApiSchema.parse(projection);

  expect(api.procedureOwners).toStrictEqual({ 'fruit.latest': 'fruit' });
  expect(api.ImpSchema.shape).toContainKey('orchardName');
});

test('it preserves the published shared and legacy error schemas without parts', () => {
  const ctx = setupTest();
  const run = ctx.setupSchemas();
  const result = run();

  invariant(result.exitCode === 0, result.stderr.toString());

  const path = 'libs/api/protocol-schema.json';
  const publishedText = readFileSync(join(import.meta.dir, '../..', path), 'utf8');
  const generatedText = readFileSync(join(ctx.root, path), 'utf8');
  const published = ProtocolSchemaSchema.parse(JSON.parse(publishedText));
  const generated = ProtocolSchemaSchema.parse(JSON.parse(generatedText));

  const partCodes = new Set(
    Object.values<PublicPart>(publicParts).flatMap((part) => Object.keys(part.errors ?? {})),
  );

  expect(Object.entries(generated.errors)).toStrictEqual(
    Object.entries(published.errors).filter(([code]) => !partCodes.has(code)),
  );
});

test('it publishes no exec socket protocol without the Commands declaration', () => {
  const ctx = setupTest();
  const run = ctx.setupSchemas();
  const result = run();

  invariant(result.exitCode === 0, result.stderr.toString());

  const text = readFileSync(join(ctx.root, 'libs/api/protocol-schema.json'), 'utf8');
  const schema = ProtocolSchemaSchema.parse(JSON.parse(text));

  expect(Object.keys(schema.messages)).toStrictEqual([
    'tunnel.client',
    'tunnel.server',
    'buildContext.query',
    'buildContext.upload',
    'buildContext.error',
  ]);

  expect(Object.keys(schema.constants).filter((name) => name.startsWith('EXEC_'))).toStrictEqual(
    [],
  );
});

test('it removes Commands RPCs and the upgrade after deleting its registration and regenerating', async () => {
  const ctx = setupTest();
  const build = ctx.generateWithout('commands', 'create-guest-parts');
  const hasCommands = Object.hasOwn(publicParts, 'commands');
  const omitted = omitCommandsRegistration(build.original, hasCommands);

  await Bun.write(build.edited, omitted);

  const lintConfig = join(ctx.root, 'unused-imports.json');

  await Bun.write(lintConfig, '{"rules":{"no-unused-vars":"error"}}');

  const lint = Bun.spawnSync([
    join(import.meta.dir, '../../node_modules/.bin/oxlint'),
    '-c',
    lintConfig,
    '-A',
    'all',
    '-D',
    'no-unused-vars',
    build.edited,
  ]);

  invariant(lint.exitCode === 0, lint.stdout.toString() + lint.stderr.toString());

  expect(readFileSync(build.edited, 'utf8')).toBe(omitted);

  const owners: Readonly<Record<string, string>> = procedureOwners;

  const declared = Object.entries(owners).flatMap(([path, owner]) =>
    owner === 'commands' ? [path] : [],
  );

  const paths = ['exec.ticket', 'files.remove', 'files.write'];
  const expected = hasCommands ? paths : [];

  expect(declared.toSorted()).toStrictEqual(expected);

  const probe = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, '../src/test-utils/check-commands-omission.ts'),
    ctx.root,
    ...paths,
  ]);

  expect({ exit: probe.exitCode, error: probe.stderr.toString() }).toStrictEqual({
    exit: 0,
    error: '',
  });
});

test.each([
  { feature: 'events-and-operations', assembly: 'create-parts', command: 'events', args: [] },
  { feature: 'leases', assembly: 'create-guest-parts', command: 'hold', args: ['dev', '2h'] },
] as const)(
  'it reports that the local build lacks $command before contacting impd',
  async (row) => {
    const ctx = setupTest();

    ctx.generateWithout(row.feature, row.assembly);

    // Events retries server errors. Refuse stray requests so the assertion can report them.
    const host = startStubServer(() => new Response('unexpected request', { status: 403 }));
    const preload = join(import.meta.dir, '../src/test-utils/preload-omitted-cli.ts');
    const cli = join(import.meta.dir, '../../apps/cli/src/main.ts');

    const result = await runChild(
      [process.execPath, '--preload', preload, cli, row.command, ...row.args],
      {
        cwd: ctx.root,
        env: {
          XDG_CONFIG_HOME: ctx.root,
          IMP_URL: host.url,
          IMP_TOKEN: 'fixture',
          OMITTED_FEATURE: row.feature,
        },
      },
    );

    expect({ ...result, requests: host.requests }).toStrictEqual({
      stdout: '',
      stderr: `{"error":{"kind":"refused","code":"MISSING_FEATURE","message":"This impz build does not support ${row.command}."}}\n`,
      exitCode: 1,
      requests: [],
    });
  },
);

test('it creates, sleeps and wakes an imp in a build without Events and operations', async () => {
  const ctx = setupTest();
  const build = ctx.generateWithout('events-and-operations', 'create-parts');

  await Bun.write(build.edited, omitEventsRegistration(build.original));

  const probe = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, '../src/test-utils/check-events-omission.ts'),
    ctx.root,
    'events.list',
    'events.stream',
    'operations.cancel',
    'operations.get',
    'operations.list',
    'operations.wait',
  ]);

  expect({ exit: probe.exitCode, error: probe.stderr.toString() }).toStrictEqual({
    exit: 0,
    error: '',
  });
});

test.each([
  ['VM_ALIVE', () => ({ data: z.string() })],
  ['DISK_FULL', () => ({})],
])('it rejects changed data for %s with no parts', async (code, buildPayload) => {
  const ctx = setupTest();

  ctx.install();

  await generatePublicApi(ctx.source, ctx.output);

  const projection: unknown = await import(join(ctx.root, 'api/src/index.ts'));
  const legacy = await ctx.readLegacyDeclarations();

  const client = checkPublicContract(projection, legacy);
  const error = { message: client.IMP_ERRORS[code]?.['message'], ...buildPayload() };

  expect(() => {
    checkPublicContract(
      {
        ...client,
        IMP_ERRORS: { ...client.IMP_ERRORS, [code]: error },
      },
      legacy,
    );
  }).toThrow(`Changed error ${code}`);
});

test.each(['VM_ALIVE', 'IN_USE'])(
  'it rejects a legacy declaration of shared error %s',
  async (code) => {
    const ctx = setupTest();

    ctx.setupGenerator();

    const path = join(ctx.root, 'api/src/contract/imp-errors.ts');
    const source = readFileSync(path, 'utf8');

    await Bun.write(
      path,
      source.replace(
        'export const LEGACY_ERRORS = {',
        `export const LEGACY_ERRORS = {\n  ${code}: { message: 'Legacy refusal', data: z.string() },`,
      ),
    );

    const result = ctx.runGenerator();

    expect({ exit: result.exitCode, error: result.stderr.toString() }).toStrictEqual({
      exit: 1,
      error: expect.stringContaining(`Duplicate error: ${code}`),
    });
  },
);

test('it regenerates when the previous declaration imports a removed sibling', async () => {
  const ctx = setupTest();

  ctx.setupGenerator();

  await Bun.write(join(ctx.output, 'public-parts.ts'), "export {PUBLIC} from './removed/public';");

  const result = ctx.runGenerator();

  expect({ exit: result.exitCode, error: result.stderr.toString() }).toStrictEqual({
    exit: 0,
    error: '',
  });

  expect(readFileSync(join(ctx.output, 'public-parts.ts'), 'utf8')).not.toContain('removed');
});

test('it reproduces all committed modules from the full daemon in an empty directory', async () => {
  const ctx = setupTest();

  await generatePublicApi(ctx.daemon, ctx.output);

  expect(ctx.tree(ctx.output)).toStrictEqual(ctx.tree());
});

test('it leaves no part, procedure, error or imp field of the sources out of the contract', async () => {
  const ctx = setupTest();

  const declared = await ctx.readDeclared();

  const bound = collectProcedureAccess(impContract).map((procedure) => procedure.path);

  expect(bound).toIncludeAllMembers(declared.procedures);
  expect(declared.parts).not.toBeEmpty();
  expect(Object.keys(publicParts)).toIncludeSameMembers(declared.parts);
  expect(Object.keys(procedureOwners)).toIncludeSameMembers(declared.procedures);
  expect(Object.keys(IMP_ERRORS)).toIncludeAllMembers(declared.errors);
  expect(Object.keys(ImpSchema.shape)).toIncludeAllMembers(declared.impFields);
});

test('it changes the generated contract when a sibling schema changes', async () => {
  const ctx = setupTest();

  ctx.install();

  await Bun.write(join(ctx.source, 'features/fruit/DESIGN.md'), '# Fruit\n');

  await Bun.write(
    join(ctx.source, 'features/fruit/public.ts'),
    `import { Weight } from './schemas';
export const PUBLIC={impFields:{orchardWeight:Weight.optional()}};
`,
  );

  await Bun.write(
    join(ctx.source, 'features/fruit/schemas.ts'),
    "import * as z from 'zod';export const Weight=z.number();",
  );

  await generatePublicApi(ctx.source, ctx.output);

  await Bun.write(
    join(ctx.source, 'features/fruit/schemas.ts'),
    "import * as z from 'zod';export const Weight=z.number().positive();",
  );

  await generatePublicApi(ctx.source, ctx.output);

  const projection: unknown = await import(join(ctx.root, 'api/src/index.ts'));
  const legacy = await ctx.readLegacyDeclarations();

  const weight: unknown = checkPublicContract(projection, legacy).ImpSchema.shape['orchardWeight'];

  invariant(weight instanceof z.ZodType);

  expect([weight.safeParse(1).success, weight.safeParse(-1).success]).toStrictEqual([true, false]);
});

test('it merges two owners in one group and preserves refinements across nested re-exports', async () => {
  const ctx = setupTest();

  ctx.install();

  await Bun.write(join(ctx.source, 'features/alerts/DESIGN.md'), '# Alerts\n');

  await Bun.write(
    join(ctx.source, 'features/alerts/public.ts'),
    `
 import { procedure, ImpRefSchema } from '@impz/api/public';
 import { Label } from './schemas';
 import * as z from 'zod';
 const access={ on:'imp',scope:'exec',fields:['name'] } as const;
 const look={access, refusals:['CONFLICT'],answersWithin:{seconds:42},whenCallerLeaves:'ends',canRepeat:true,onClaimedImp:'refused'} as const;
 const rules={...look,may:['stop']} as const;
 const input=z.strictObject({name:ImpRefSchema,label:Label});
 export const PUBLIC={
  procedures:{imps:{alert:procedure(rules).input(input).output('imp'),look:procedure(look).input(input).output('imp')}},
  impFields:{alertLabel:Label.optional()},
  errors:{
    ALERT_MISSING:{message:'No matching alert',status:409,data:Label,tailor:true},
    ALERT_EXPIRED:{message:'The alert has expired',status:409},
  },
  hookCodes:{stop:['ALERT_MISSING']},
 };
 `,
  );

  await Bun.write(
    join(ctx.source, 'features/alerts/schemas.ts'),
    "export { Label } from './values'; export type { Count } from './kinds';",
  );

  await Bun.write(
    join(ctx.source, 'features/alerts/kinds.ts'),
    "export type Count = import('./limits').Limit;",
  );

  await Bun.write(join(ctx.source, 'features/alerts/limits.ts'), 'export type Limit = number;');

  await Bun.write(
    join(ctx.source, 'features/alerts/values.ts'),
    "import * as z from 'zod';export const Label=z.string().refine(label=>label!=='hidden');",
  );

  await Bun.write(
    join(ctx.source, 'services/meter/public.ts'),
    `
 import { procedure } from '@impz/api/public';
 import * as z from 'zod';
 const read=procedure({access:{on:'host',scope:'read'},refusals:['ALERT_MISSING'],answersWithin:{hours:1},whenCallerLeaves:'ends',canRepeat:true,onClaimedImp:'answers'}).input(z.strictObject({})).output(z.number());
 export const PUBLIC={procedures:{imps:{meter:{list:read}},meter:{list:read}}};
 `,
  );

  await generatePublicApi(ctx.source, ctx.output);

  const projection: unknown = await import(join(ctx.root, 'api/src/index.ts'));
  const legacy = await ctx.readLegacyDeclarations();

  const client = checkPublicContract(projection, legacy);
  const paths = client.procedureOwners;

  expect(paths).toStrictEqual({
    'imps.alert': 'alerts',
    'imps.look': 'alerts',
    'imps.meter.list': 'meter',
    'meter.list': 'meter',
  });

  expect(readFileSync(join(ctx.output, 'alerts/limits.ts'), 'utf8')).toBe(
    'export type Limit = number;',
  );

  const AlertErrorsSchema = z.object({
    ALERT_MISSING: z.unknown().optional(),
    ALERT_EXPIRED: z.unknown().optional(),
  });

  const ProcedureSchema = z
    .object({ '~orpc': z.object({ errorMap: AlertErrorsSchema }) })
    .transform((entry) => entry['~orpc'].errorMap);

  const errors = z
    .object({
      imps: z.object({ alert: ProcedureSchema, look: ProcedureSchema }),
    })
    .parse(client.impContract);

  const stopErrors = { ALERT_MISSING: client.IMP_ERRORS['ALERT_MISSING'] };

  expect(errors).toStrictEqual({
    imps: { alert: stopErrors, look: {} },
  });

  expect(client.impContract).toHaveProperty('imps.meter.list');

  const label: unknown = client.ImpSchema.shape['alertLabel'];

  invariant(label instanceof z.ZodType);

  expect(label.safeParse('hidden').error?.issues).toPartiallyContain({ path: [] });
  expect(client.ImpSchema.shape).toHaveProperty('alertLabel');
});

test.each([
  ['re-export', "export * from '@impz/daemon';"],
  ['type export', "export type { Entry } from '../../other/source';"],
  ['import type', "type End = import('@impz/daemon').End;"],
  ['dynamic', "export const late=import('./secret');"],
  ['unresolved', "import './missing';"],
  ['Bun at initialization', 'export const flag = Bun.env.TEST;'],
  [
    'Bun in refinement',
    "import * as z from 'zod'; export const Label=z.string().refine(x=>Bun.hash(x)>0);",
  ],
  ['Bun through globalThis', "export const flag=globalThis['Bun'];"],
  [
    'Bun through global',
    "import * as z from 'zod'; export const Label=z.string().refine(value=>global['Bun'].hash(value)>0);",
  ],
  ['require', "const db=require('node:fs');"],
  ['cycle into generated API', "import '@impz/api';"],
])('it rejects a transitive %s dependency', async (_name, dependency) => {
  const ctx = setupTest();

  await Bun.write(join(ctx.source, 'services/cache/public.ts'), "export {PUBLIC} from './next';");

  await Bun.write(
    join(ctx.source, 'services/cache/next.ts'),
    `export const PUBLIC={};${dependency}`,
  );

  await Bun.write(join(ctx.source, 'other/source.ts'), 'export type Entry=string;');

  await expect(generatePublicApi(ctx.source, ctx.output)).rejects.toThrow(
    /Nonportable|Unresolved|Dynamic/u,
  );
});

test.each([
  { schema: 'ImpEventSchema', entry: 'imp-event-schema' },
  { schema: 'ForkResultSchema', entry: 'fork-result-schema' },
  { schema: 'ImpSchema', entry: 'imp-schema' },
])('it rejects a part that adds an imp field and imports the whole imp in $schema', async (row) => {
  const ctx = setupTest();

  await Bun.write(join(ctx.source, 'features/fruit/DESIGN.md'), '# Fruit\n');

  await Bun.write(
    join(ctx.source, 'features/fruit/public.ts'),
    `import {${row.schema}} from '@impz/api/public/${row.entry}';
import * as z from 'zod';
export const Fruits=z.array(${row.schema});
export const PUBLIC={impFields:{orchardName:z.string().optional()}};
`,
  );

  await expect(generatePublicApi(ctx.source, ctx.output)).rejects.toThrow(
    /^Invariant failed: fruit\/public\.ts adds an imp field/u,
  );
});

test('it accepts a part that adds an imp field and names the whole imp schema in a comment', async () => {
  const ctx = setupTest();

  await Bun.write(join(ctx.source, 'features/fruit/DESIGN.md'), '# Fruit\n');

  await Bun.write(
    join(ctx.source, 'features/fruit/public.ts'),
    `// the event in @impz/api/public/imp-event-schema shows this field too
import * as z from 'zod';
export const PUBLIC={impFields:{orchardName:z.string().optional()}};
`,
  );

  await generatePublicApi(ctx.source, ctx.output);

  const fields = await Bun.file(join(ctx.output, 'part-fields.ts')).text();

  expect(fields).toContain('orchardName');
});

test.each([
  ['missing access', "access:{on:'host',scope:'read'},", '', /access|Invalid input/u],
  ['duplicate path', 'get:read', 'list:read', /Duplicate procedure/u],
  ['unknown refusal', 'refusals:[]', "refusals:['UNLISTED']", /Unknown error/u],
  ['unknown claim', 'procedures:', "claimCodes:['UNLISTED'],procedures:", /Unknown error/u],
  ['unknown hook', 'procedures:', "hookCodes:{start:['UNLISTED']},procedures:", /Unknown error/u],
  [
    'duplicate field',
    'procedures:',
    'impFields:{rank:z.string().optional()},procedures:',
    /Duplicate imp field/u,
  ],
  [
    'duplicate code',
    'procedures:',
    "errors:{OLD_REPORT:{message:'expired',status:410}},procedures:",
    /Duplicate error/u,
  ],
  [
    'hidden target',
    'z.strictObject({})',
    'z.union([z.strictObject({}),z.strictObject({target:ImpRefSchema})])',
    /Hidden imp/u,
  ],
  [
    'unmarked list',
    'z.strictObject({})',
    'z.strictObject({name:ImpRefSchema.optional()})',
    /Hidden imp/u,
  ],
  [
    'common status',
    'procedures:',
    "errors:{BAD_REQUEST:{message:'oops',status:409}},procedures:",
    /Duplicate error/u,
  ],
  [
    'internal claim',
    'procedures:',
    "errors:{CLAIM_ENDED:{message:'oops',status:409}},procedures:",
    /Duplicate error/u,
  ],
  [
    'changed claim',
    'procedures:',
    "errors:{CLAIM_CHANGED:{message:'oops',status:409}},procedures:",
    /Duplicate error/u,
  ],
  [
    'update field',
    'procedures:',
    'impFields:{warning:z.number().optional()},procedures:',
    /Duplicate imp field/u,
  ],
  [
    'fork field',
    'procedures:',
    'impFields:{left:z.string().optional()},procedures:',
    /Duplicate imp field/u,
  ],
  ['lenient input', 'z.strictObject({})', 'z.object({})', /Lenient input/u],
])('it rejects %s in the second declaration', async (_fault, original, revised, error) => {
  const ctx = setupTest();

  const first = `import * as z from 'zod';
 import {procedure} from '@impz/api/public';
 const read=procedure({access:{on:'none'},refusals:[],answersWithin:{seconds:1},whenCallerLeaves:'ends',canRepeat:true,onClaimedImp:'answers'}).input(z.strictObject({})).output(z.string());
 export const PUBLIC={procedures:{reports:{list:read}},impFields:{rank:z.number().optional()},errors:{OLD_REPORT:{message:'expired',status:410}}};`;

  const second = `import * as z from 'zod';import {procedure,ImpRefSchema} from '@impz/api/public';
 const rules={access:{on:'host',scope:'read'},refusals:[],answersWithin:{seconds:1},whenCallerLeaves:'ends',canRepeat:true,onClaimedImp:'answers'};
 const read=procedure(rules).input(z.strictObject({})).output(z.string());
 export const PUBLIC={procedures:{reports:{get:read}}};`;

  await Bun.write(join(ctx.source, 'features/alpha/public.ts'), first);
  await Bun.write(join(ctx.source, 'features/alpha/DESIGN.md'), '# Alpha\n');
  await Bun.write(join(ctx.source, 'services/beta/public.ts'), second.replace(original, revised));

  await expect(generatePublicApi(ctx.source, ctx.output)).rejects.toThrow(error);
});

test('it preserves held image access for a pin procedure', async () => {
  const ctx = setupTest();

  ctx.install();

  await Bun.write(join(ctx.source, 'features/catalog/DESIGN.md'), '# Catalog\n');

  await Bun.write(
    join(ctx.source, 'features/catalog/public.ts'),
    `
 import { procedure } from '@impz/api/public';
 import * as z from 'zod';
 const pin=procedure({access:{on:'image',scope:'manage',held:true},refusals:[],answersWithin:{seconds:5},whenCallerLeaves:'ends',canRepeat:true,onClaimedImp:'names no imp'}).input(z.strictObject({name:z.string()})).output(z.string());
 export const PUBLIC={procedures:{catalog:{pin}}};
 `,
  );

  await generatePublicApi(ctx.source, ctx.output);

  const projection: unknown = await import(join(ctx.root, 'api/src/index.ts'));
  const legacy = await ctx.readLegacyDeclarations();

  const client = checkPublicContract(projection, legacy);

  expect(client.impContract).toHaveProperty('catalog.pin.~orpc.meta.access.held', true);
});

test('it generates flag schemas and client messages twice from empty output and drops both with the owner', async () => {
  const ctx = setupTest();

  ctx.install();

  const folder = join(ctx.source, 'features/baskets');

  await Bun.write(join(folder, 'DESIGN.md'), '# Baskets\n');

  await Bun.write(
    join(folder, 'public.ts'),
    "export const PUBLIC={flags:{shoppingLists:'has no lists',baskets:'has no baskets'}};",
  );

  rmSync(ctx.output, { recursive: true });

  await generatePublicApi(ctx.source, ctx.output);

  const first = ctx.tree(ctx.output);

  rmSync(ctx.output, { recursive: true });

  await generatePublicApi(ctx.source, ctx.output);

  const projection: unknown = await import(join(ctx.root, 'api/src/index.ts'));

  const schemas = z
    .object({
      SystemFeaturesInfoSchema: z.instanceof(z.ZodObject),
      SystemInfoSchema: z.instanceof(z.ZodObject),
    })
    .parse(projection);

  const info = { ...buildMockSystemInfo(), features: { sessionOffsets: true } };
  const features = { version: info.version, features: info.features };

  expect([
    schemas.SystemInfoSchema.parse(info),
    schemas.SystemFeaturesInfoSchema.parse(features),
  ]).toStrictEqual([info, features]);

  const flags = z
    .object({
      partFlagGaps: z.record(z.string(), z.string()),
      SYSTEM_FEATURES: z.object({ shoppingLists: z.boolean(), baskets: z.boolean() }),
    })
    .parse(projection);

  expect({ tree: ctx.tree(ctx.output), flags }).toStrictEqual({
    tree: first,
    flags: {
      partFlagGaps: { baskets: 'has no baskets', shoppingLists: 'has no lists' },
      SYSTEM_FEATURES: { baskets: false, shoppingLists: false },
    },
  });

  rmSync(folder, { recursive: true });

  await generatePublicApi(ctx.source, ctx.output);

  expect(
    ctx
      .tree(ctx.output)
      .map((entry) => entry.bytes)
      .join('\n'),
  ).not.toContain('baskets');
});

test.each(['sessionOffsets', 'baskets'])('it refuses a second owner for %s', async (flag) => {
  const ctx = setupTest();

  await Bun.write(join(ctx.source, 'features/cart/DESIGN.md'), '# Cart\n');

  await Bun.write(
    join(ctx.source, 'features/cart/public.ts'),
    "export const PUBLIC={flags:{baskets:'has no baskets'}};",
  );

  await Bun.write(join(ctx.source, 'features/checkout/DESIGN.md'), '# Checkout\n');

  await Bun.write(
    join(ctx.source, 'features/checkout/public.ts'),
    `export const PUBLIC={flags:{${flag}:'has no flag'}};`,
  );

  await expect(generatePublicApi(ctx.source, ctx.output)).rejects.toThrow(
    `Duplicate flag: ${flag}`,
  );
});
