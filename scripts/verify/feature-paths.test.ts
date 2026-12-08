import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { collectFeatureScopes, isGlobMatch } from '@wringer/core';
import * as z from 'zod';
import { createVerifyRegistry } from './create-verify-registry.ts';
import { getUnplacedPackages } from './feature-paths.ts';

async function setupTest() {
  const gateSchema = z.object({
    match: z.string(),
    skills: z.array(z.string()),
  });

  const rootDir = join(import.meta.dir, '..', '..');
  const rulesPath = join(rootDir, '.claude', 'skill-gate.json');

  const rulesJSON: unknown = await Bun.file(rulesPath).json();

  const rules = z.object({ gates: z.array(gateSchema) }).parse(rulesJSON);
  const registry = createVerifyRegistry();
  const scopes = collectFeatureScopes(registry);

  const trackedText = await Bun.$`git ls-files`.cwd(rootDir).text();

  return {
    rules,
    trackedPaths: trackedText.trim().split('\n'),
    isIgnored: (path: string) => isGlobMatch(path, registry.ignore),
    collectFlagged: (path: string) =>
      isGlobMatch(path, registry.ignore)
        ? []
        : scopes.filter((scope) => isGlobMatch(path, scope.globs)).map((scope) => scope.name),
  };
}

test('it asks for the verify skill before an edit to each file that a feature or shared path holds', async () => {
  const ctx = await setupTest();

  const verifyGlobs = ctx.rules.gates
    .filter((gate) => gate.skills.includes('verify'))
    .map((gate) => gate.match);

  const mapped = ctx.trackedPaths.filter((path) => ctx.collectFlagged(path).length > 0);

  expect(mapped.filter((path) => !isGlobMatch(path, verifyGlobs))).toStrictEqual([]);
});

test.each([
  {
    path: 'packages/cli/src/commands/events-command.ts',
    flagged: ['api-lifecycle', 'mcp-scope'],
  },
  {
    path: 'packages/cli/src/commands/new-command.ts',
    flagged: ['api-lifecycle', 'mcp-scope', 'cli-create-exec'],
  },
  {
    path: 'packages/cli/src/exec/advance-exec.ts',
    flagged: ['api-lifecycle', 'mcp-scope', 'cli-create-exec'],
  },
  {
    path: 'packages/cli/src/output/format-explain.ts',
    flagged: ['api-lifecycle', 'mcp-scope', 'sleep-wake', 'checkpoint-restore-fork'],
  },
  {
    path: 'packages/cli/src/commands/token-command.ts',
    flagged: ['api-lifecycle', 'mcp-scope'],
  },
  {
    path: 'packages/daemon/src/imps/imps/boot-status.ts',
    flagged: ['api-lifecycle', 'mcp-scope', 'sleep-wake'],
  },
  {
    path: 'packages/daemon/src/surface/create-image-routes.ts',
    flagged: ['api-lifecycle', 'mcp-scope', 'mcp-reads'],
  },
  {
    path: 'packages/daemon/src/surface/to-api-image.ts',
    flagged: ['api-lifecycle', 'mcp-scope', 'mcp-reads'],
  },
  {
    path: 'packages/daemon/src/platform/events/read-event-page.ts',
    flagged: ['api-lifecycle', 'mcp-scope', 'mcp-reads', 'sleep-wake'],
  },
  {
    path: 'packages/mcp/src/tools/imp-tools.ts',
    flagged: ['api-lifecycle', 'mcp-scope', 'mcp-reads', 'checkpoint-restore-fork'],
  },
  {
    path: 'packages/daemon/src/surface/mcp/create-mcp-endpoint.ts',
    flagged: ['api-lifecycle', 'mcp-scope', 'mcp-reads'],
  },
  {
    path: 'packages/daemon/src/surface/oauth/public-listener.ts',
    flagged: ['api-lifecycle', 'mcp-scope', 'mcp-reads'],
  },
  {
    path: 'packages/daemon/src/identity/oauth/build-service-caller.ts',
    flagged: ['api-lifecycle', 'mcp-scope', 'mcp-reads'],
  },
  {
    path: 'packages/daemon/src/imps/exec/exec-session.ts',
    flagged: ['api-lifecycle', 'mcp-scope', 'cli-create-exec', 'sleep-wake'],
  },
  {
    path: 'packages/daemon/src/imp-ops/checkpoints/checkpoint-service.ts',
    flagged: ['api-lifecycle', 'mcp-scope', 'checkpoint-restore-fork'],
  },
  {
    path: 'packages/daemon/e2e/fixtures/tiny/Dockerfile',
    flagged: ['cli-create-exec', 'sleep-wake', 'checkpoint-restore-fork'],
  },
  {
    path: 'agent/cmd/imp-agent/main.go',
    flagged: ['cli-create-exec', 'sleep-wake', 'checkpoint-restore-fork'],
  },
  {
    path: 'host/Dockerfile',
    flagged: ['cli-create-exec', 'sleep-wake', 'checkpoint-restore-fork'],
  },
])('it flags only the features whose journey reaches $path', async (row) => {
  const ctx = await setupTest();

  expect(
    ctx.collectFlagged(row.path).toSorted((left, right) => left.localeCompare(right)),
  ).toStrictEqual(row.flagged.toSorted((left, right) => left.localeCompare(right)));
});

test.each([
  'packages/daemon/src/main.ts',
  'packages/daemon/src/impd/create-impd.ts',
  'packages/daemon/src/surface/create-app.ts',
  'packages/daemon/src/surface/create-imp-routes.ts',
  'packages/daemon/src/surface/require-call-access.ts',
  'packages/daemon/src/surface/procedure-access.ts',
  'packages/daemon/src/platform/events/event-bus.ts',
  'packages/daemon/src/platform/events/open-event-stream.ts',
  'packages/daemon/src/surface/create-event-routes.ts',
  'packages/testing/src/stand-in/start-test-impd.ts',
  'packages/client/src/index.ts',
  'packages/api/src/index.ts',
  'packages/durable/src/index.ts',
])(
  'it flags only the smoke features, and none on a real VM, for the core file %s',
  async (path) => {
    const ctx = await setupTest();

    expect(ctx.collectFlagged(path)).toStrictEqual(['api-lifecycle', 'mcp-scope']);
  },
);

test.each([
  'packages/daemon/src/vm/sleep/snapshot-meta.ts',
  'packages/agent-protocol/src/index.ts',
  'scripts/impz',
  'scripts/lib/repo-root.ts',
])('it flags the smoke features and each feature on a real VM for %s', async (path) => {
  const ctx = await setupTest();

  expect(ctx.collectFlagged(path)).toStrictEqual([
    'api-lifecycle',
    'mcp-scope',
    'cli-create-exec',
    'sleep-wake',
    'checkpoint-restore-fork',
  ]);
});

test.each([
  'scripts/verify/create-verify-registry.ts',
  'scripts/verify/feature-paths.ts',
  'scripts/verify/run-kvm-impd.ts',
])('it flags only the first smoke feature for the verify tool file %s', async (path) => {
  const ctx = await setupTest();

  expect(ctx.collectFlagged(path)).toStrictEqual(['api-lifecycle']);
});

test.each([
  'package.json',
  'bun.lock',
  '.bun-version',
  'packages/cli/package.json',
  'packages/daemon/package.json',
  'scripts/package.json',
  'agent/go.mod',
  'agent/go.sum',
  'host/ksm-exec/go.mod',
  'host/oci-fetch/go.sum',
])('it flags no feature for %s, which a dependency bump changes', async (path) => {
  const ctx = await setupTest();

  expect(ctx.collectFlagged(path)).toStrictEqual([]);
  expect(ctx.isIgnored(path)).toBe(true);
});

test.each([
  'packages/daemon/src/test-utils/surface/build-stub-mcp-transport.ts',
  'packages/cli/src/test-utils/run-cli-in-process.ts',
  'packages/mcp/src/test-utils/create-mcp-server.ts',
])('it flags no feature for %s, which no journey runs', async (path) => {
  const ctx = await setupTest();

  expect(ctx.collectFlagged(path)).toStrictEqual([]);
});

test('it places every package folder in a list', async () => {
  const ctx = await setupTest();

  expect(getUnplacedPackages(ctx.trackedPaths)).toStrictEqual([]);
});

test('it leaves a new package folder unmapped, with its manifest and source', () => {
  const tracked = [
    'packages/cli/src/index.ts',
    'packages/new-thing/package.json',
    'packages/new-thing/src/index.ts',
    'packages/new-thing/src/test-utils/make-thing.ts',
  ];

  expect(getUnplacedPackages(tracked)).toStrictEqual(['new-thing']);
});

test('it leaves a new package folder unmapped by a glob that matches every package', () => {
  expect(
    getUnplacedPackages(['packages/new-thing/src/index.ts'], ['packages/*/src/**', '**/*.test.ts']),
  ).toStrictEqual(['new-thing']);
});

test('it leaves a new package folder unmapped by a glob that only starts with its name', () => {
  expect(getUnplacedPackages(['packages/fir/package.json'], ['packages/fir*/**'])).toStrictEqual([
    'fir',
  ]);
});

test('it places a package that a brace glob names', () => {
  expect(
    getUnplacedPackages(['packages/fir/src/index.ts'], ['packages/{fir,spruce}/**']),
  ).toStrictEqual([]);
});

test('it flags no feature for the files of a new package folder', async () => {
  const ctx = await setupTest();

  expect(ctx.collectFlagged('packages/new-thing/src/index.ts')).toStrictEqual([]);
  expect(ctx.isIgnored('packages/new-thing/src/index.ts')).toBe(false);
  expect(ctx.isIgnored('packages/new-thing/package.json')).toBe(false);
});

test('it maps every tracked file to a feature or the ignore list', async () => {
  const ctx = await setupTest();

  expect(
    ctx.trackedPaths.filter(
      (path) => !ctx.isIgnored(path) && ctx.collectFlagged(path).length === 0,
    ),
  ).toStrictEqual([]);
});
