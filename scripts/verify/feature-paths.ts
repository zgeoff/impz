import { corePaths } from './core-paths.ts';

// Globs are root-relative, as `git ls-files` prints them, and match with Bun.Glob. A part that
// impd loads at start goes only in the features whose journey runs it: a change that breaks the
// start still fails each journey it flags.

// What only a real VM runs: the guest agent and its protocol, impd's VM layer, the kernel, the host
// container and its Go programs, the dev instance that `local-kvm` starts, and the image its
// journeys boot. Only a change here, or to a KVM feature's own code, needs a KVM host's verdict.
const vm = [
  'agent/**',
  'proto/**',
  'packages/agent-protocol/**',
  'packages/daemon/src/vm/**',
  'kernel/**',
  'host/**',
  '.dockerignore',
  'scripts/dev/**',
  'scripts/lib/**',
  'scripts/impz',
  'scripts/release/build-system-drive.sh',
  'packages/daemon/e2e/fixtures/tiny/Dockerfile',
  'packages/daemon/e2e/fixtures/tiny/rootfs/**',
] as const;

// The MCP server, the public MCP route, and the OAuth sign-in of its service client. The CLI and
// impd import the MCP server at start, but only an MCP journey calls it, so no core path holds it.
const mcpRoute = [
  'packages/mcp/**',
  'packages/daemon/src/surface/{mcp,oauth}/**',
  'packages/daemon/src/surface/create-oauth-routes.ts',
  'packages/daemon/src/identity/oauth/**',
] as const;

// The verify CLI, its commands, its registry, its path map and its targets, which drive or read the
// app under test and never shape it. The first smoke journey runs the CLI end to end, so it alone
// checks a change here. A harness that shapes the app sits in the core paths.
const verifyToolPaths = ['scripts/verify/**'] as const;

// The globs each feature owns, before the smoke journeys take the core paths and every other
// feature's globs too. A feature on a real VM holds the `vm` list on top of these, and never the
// core paths.
const ownPaths = {
  'api-lifecycle': verifyToolPaths,
  'mcp-scope': mcpRoute,
  'mcp-reads': [
    ...mcpRoute,

    // the image list and the page of the event log that `imp_image_list` and `imp_event_list` read
    'packages/daemon/src/surface/{create-image-routes,to-api-image}.ts',
    'packages/daemon/src/platform/events/read-event-page.ts',
  ],
  'cli-create-exec': [
    'packages/cli/**',
    'packages/daemon/src/imps/exec/**',

    // a create restores from a boot template, which impd imports at start from an older impd's folder
    'packages/daemon/src/imps/imps/{start-cold-vm,import-boot-templates}.ts',
  ],
  'sleep-wake': [
    'packages/daemon/src/imps/exec/**',

    // `impz explain` after the wake, and the daemon code that records the boots it reads
    'packages/cli/src/commands/{explain-command,read-last-boot}.ts',
    'packages/cli/src/output/{build-explanation,format-explain,pick-last-boot}.ts',
    'packages/daemon/src/imps/imps/{boot-status,imp-vm-ops,make-wake-imp-vm}.ts',
    'packages/daemon/src/platform/events/read-event-page.ts',
  ],
  'checkpoint-restore-fork': [
    'packages/daemon/src/imp-ops/checkpoints/**',

    // `impz checkpoint pin` and `impz explain`, and the daemon code that pins, keeps and releases
    // a checkpoint
    'packages/cli/src/commands/{checkpoints-command,explain-command,read-last-boot}.ts',
    'packages/cli/src/output/{build-explanation,format-explain,pick-last-boot}.ts',
    'packages/daemon/src/surface/create-checkpoint-routes.ts',
    'packages/daemon/src/platform/db/checkpoint-record.ts',
    'packages/daemon/src/imps/imps/imp-commands.ts',
  ],
} as const satisfies Record<string, readonly string[]>;

type FeatureName = keyof typeof ownPaths;

// The features that run on a real VM. They never take the core paths, which only `local` runs.
const vmFeatures = [
  'cli-create-exec',
  'sleep-wake',
  'checkpoint-restore-fork',
] as const satisfies readonly FeatureName[];

// The journeys on `local` that run for a change to the core paths or to any feature's files:
// together they show that impd starts on stand-in VMs, an imp's lifecycle runs, and a service
// client signs in over MCP. The first one also checks the verify tool.
const smokeFeatures = ['api-lifecycle', 'mcp-scope'] as const satisfies readonly FeatureName[];
const [firstSmokeFeature] = smokeFeatures;

// The first smoke journey alone checks the verify tool, so the other smoke journeys leave its paths
// out.
const everyOwnPath = Object.entries(ownPaths)
  .filter(([name]) => name !== firstSmokeFeature)
  .flatMap(([, paths]) => paths);

export const featurePaths = {
  'api-lifecycle': buildFeaturePaths('api-lifecycle'),
  'mcp-scope': buildFeaturePaths('mcp-scope'),
  'mcp-reads': buildFeaturePaths('mcp-reads'),
  'cli-create-exec': buildFeaturePaths('cli-create-exec'),
  'sleep-wake': buildFeaturePaths('sleep-wake'),
  'checkpoint-restore-fork': buildFeaturePaths('checkpoint-restore-fork'),
} as const satisfies Record<FeatureName, readonly string[]>;

function buildFeaturePaths(name: FeatureName): string[] {
  const isSmoke = smokeFeatures.some((smokeName) => smokeName === name);
  const isVM = vmFeatures.some((vmName) => vmName === name);

  return [
    ...new Set([
      ...ownPaths[name],
      ...(isSmoke ? [...corePaths, ...everyOwnPath] : []),
      ...(isVM ? vm : []),
    ]),
  ];
}

// A path that one of these globs matches counts as no change, even where a feature's glob matches
// it too. Never `**/package.json`: name each manifest, so a new package's manifest stays unmapped
// until you place it.
export const ignoredPaths = [
  // 1. No runtime effect: prose and tests. Never `**/*.md`: a package may read markdown at run time.
  'docs/**',
  '**/README.md',
  '**/CHANGELOG.md',
  'AGENTS.md',
  'CLAUDE.md',
  '**/LICENSE',
  '**/*.test.ts',
  '**/*.test.tsx',
  '**/*_test.go',
  '**/testdata/**',

  // 2. Build, lint, CI and editor wiring, which Bun never reads when it runs the source.
  '**/tsconfig*.json',
  '**/bunfig.toml',
  'rig.config.ts',
  'knip.json',
  '.oxlintrc.json',
  '.oxfmtrc.json',
  '.formatignore',
  '.editorconfig',
  '.gitattributes',
  '.gitignore',
  '.gitleaks.toml',
  '.hadolint.yaml',
  '.env.example',
  'commitlint.config.js',
  'lefthook.yml',
  'audit-ignores.json',
  'socket.yml',
  'review.json',
  'renovate.json',
  'buf.yaml',
  'buf.gen.yaml',
  'agent/.golangci.yml',
  '.agents/**',
  '.claude/**',
  '.codex/**',
  '.github/**',
  'scripts/{ci,dockerfile-difftest,proto,render,src,zfs,verify-gate}/**',
  'scripts/*.{ts,sh,json}',
  'scripts/release/*.ts',

  // the arm64 kernel config that no host verifies yet
  'kernel/config-base-arm64',

  // the macOS VM helper, which only impd on a Mac runs; no journey's host is a Mac yet
  'host/imp-vz/**',
  'scripts/release/{build-cli,build-formula,build-release-assets,build-pulumi-plugin,build-release,check-base-image,check-client-package,check-client-runtimes,check-pulumi-package,check-pulumi-plugin,check-release-image,check-reproducible,check-testing-package,pack-client,pack-pulumi,pack-testing}.sh',

  // 3. The files that Renovate (the root manifest, each package's manifest, the lock file, the Bun
  //    pin, the Go modules) and release-please (the manifest, its config) change. A dependency
  //    bump merges on green CI, and the verify workflow skips the release pull request.
  'package.json',
  'packages/{agent-protocol,api,cli,client,daemon,dashboard,durable,e2e-harness,local-tar,mcp,pulumi,shared,testing}/package.json',
  'scripts/package.json',
  'bun.lock',
  '.bun-version',
  'agent/go.{mod,sum}',
  'agent/tools/go.{mod,sum}',
  'host/{ksm-exec,oci-fetch,uffd-handler}/go.{mod,sum}',
  '.release-please-manifest.json',
  'release-please-config.json',

  // 4. Code that no journey runs: the dashboard, the shipped guest images (the journeys boot the
  //    tiny fixture), the deployment and its Nix module, the installer, the bench scripts, the
  //    ssh2 patch, which only impd's SSH server loads, and the Pulumi provider.
  'packages/dashboard/**',
  'packages/pulumi/**',
  'packages/daemon/bench/**',
  'images/**',
  'deploy/**',
  'flake.nix',
  'flake.lock',
  'install.sh',
  'patches/**',

  // 5. Test doubles and helpers that only tests load.
  'packages/*/src/**/test-utils/**',
  'packages/e2e-harness/**',
  'packages/daemon/e2e/bunfig.toml',
  'packages/daemon/e2e/fixtures/{git,headscale,ra,ws}/**',
  'packages/daemon/e2e/fixtures/tiny/Dockerfile.bare',
] as const;

// A name no package takes: a glob that still matches a file once the file moves into this folder
// matches every package, such as `**/test-utils/**`, so it places none of them.
const probePackage = 'unplaced-package-probe';

// Names each folder under `packages/` that no list places. A glob places a package when it matches
// one of the package's files and stops matching once that file moves to another package's folder.
export function getUnplacedPackages(
  trackedFiles: readonly string[],
  placedGlobs: readonly string[] = [
    ...corePaths,
    ...Object.values(ownPaths).flat(),
    ...vm,
    ...ignoredPaths,
  ],
): string[] {
  const names = new Set(
    trackedFiles.flatMap((path) => {
      const [folder, name, ...rest] = path.split('/');

      return folder === 'packages' && name !== undefined && rest.length > 0 ? [name] : [];
    }),
  );

  const globs = placedGlobs.map((glob) => new Bun.Glob(glob));

  return [...names].filter((name) => {
    const prefix = `packages/${name}/`;

    return !trackedFiles.some((path) => {
      if (!path.startsWith(prefix)) {
        return false;
      }

      const moved = `packages/${probePackage}/${path.slice(prefix.length)}`;

      return globs.some((glob) => {
        const matchesMoved = glob.match(moved);

        return glob.match(path) && matchesMoved === false;
      });
    });
  });
}
