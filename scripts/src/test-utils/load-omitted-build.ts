import assert from 'node:assert/strict';
import { join, relative } from 'node:path';

const REPO = join(import.meta.dir, '../../..');

// Makes this process read the contract and the part list from a fixture that was generated without
// the feature, and fail when anything still loads one of the feature's files.
export function loadOmittedBuild(fixture: string, feature: string): void {
  Bun.plugin({
    name: `Without ${feature}`,
    setup(build) {
      build.onLoad(
        {
          filter: new RegExp(
            `/(?:libs/api/src/generated/.*\\.ts|services/daemon/src/(?:features/${feature}/.*\\.ts|impd/(?:create-(?:guest-)?parts\\.ts|generated-parts/folders\\.json)))$`,
            'u',
          ),
        },
        async (args) => {
          const file = relative(REPO, args.path);

          assert.ok(!file.startsWith(`services/daemon/src/features/${feature}/`), file);

          return {
            contents: await Bun.file(join(fixture, file)).text(),
            loader: file.endsWith('.json') ? 'json' : 'ts',
          };
        },
      );
    },
  });
}
