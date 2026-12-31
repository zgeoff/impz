import { defineRig } from '@zgeoff/rig';

// scripts/test-e2e.sh and scripts/zfs-host-test.sh run the e2e and zfs journeys on a dev instance,
// so rig never runs those two lanes; their limits are the ones the lint rules hold the files to.
export default defineRig({
  // the dashboard's component tests need a DOM, so test:dashboard runs them from its own package
  ignore: ['apps/dashboard/**'],

  // Alone, the move receive trials peak at 670 MB, the VM reconciler's tests at 554 and those of the
  // VM ops at 493. Near the end of a shard, such a file took the main unit workers to the 1.8 GB cap.
  // These run once those workers release their memory, as do the compilers of the old-path checks.
  bunfigs: [
    {
      path: 'bunfig.toml',
      files: [
        'scripts/ci/check-old-paths.test.ts',
        'services/daemon/src/core/capture/create-paused-capture.test.ts',
        'services/daemon/src/core/life/**/*.test.ts',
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
