import { defineRig } from '@zgeoff/rig';

// scripts/test-e2e.sh and scripts/zfs-host-test.sh run the e2e and zfs journeys on a dev instance,
// so rig never runs those two lanes; their limits are the ones the lint rules hold the files to.
export default defineRig({
  // the dashboard's component tests need a DOM, so test:dashboard runs them from its own package
  ignore: ['apps/dashboard/**'],

  // A worker keeps the memory of each file it ran, under a 1.8 GB cap. So the kill trials and the
  // heaviest unit files, which peak at 490 to 670 MB alone, run once the main unit workers release
  // theirs. The TypeScript compilers of the old-path checks start then too.
  bunfigs: [
    {
      path: 'bunfig.toml',
      files: ['services/daemon/src/core/life/**/*.test.ts'],
    },

    // rig makes one bun test run, with fresh workers, for each bunfig path, so this link to
    // bunfig.toml splits the heavy files in two. One run of them all peaked at 1.3 to 1.6 GB a
    // shard, and went over the cap when the order gave one worker more of the heaviest files.
    {
      path: 'bunfig.heavy.toml',
      files: [
        'scripts/ci/check-old-paths.test.ts',
        'services/daemon/src/core/capture/create-paused-capture.test.ts',
        'services/daemon/src/features/forks/create-fork.test.ts',
        'services/daemon/src/imp-ops/moves/create-set-move-receive.test.ts',
        'services/daemon/src/imps/imps/create-vm-reconciler.test.ts',
        'services/daemon/src/imps/imps/imp-vm-ops.test.ts',
        'services/daemon/src/vm/runtime/create-memory-capture.test.ts',
      ],
    },
  ],
  lanes: {
    e2e: { limit: '60s' },
    zfs: { limit: '60s' },
    headscale: { limit: '15s', start: 'services/daemon/src/test-utils/prepare-docker-lane.ts' },
    pebble: { limit: '5s', start: 'services/daemon/src/test-utils/prepare-docker-lane.ts' },
    'small-fs': { limit: '15s' },

    // each test runs the pulumi CLI, which starts the provider plugin, through a whole up
    pulumi: { limit: '60s' },
  },
});
