import { defineRig } from '@zgeoff/rig';

// scripts/test-e2e.sh and scripts/zfs-host-test.sh run the e2e and zfs journeys on a dev instance,
// so rig never runs those two lanes; their limits are the ones the lint rules hold the files to.
export default defineRig({
  // the dashboard's component tests need a DOM, so test:dashboard runs them from its own package
  ignore: ['apps/dashboard/**'],

  // A worker keeps the memory of each file it ran, under a 1.8 GB cap, and each bunfig gets a fresh
  // bun process once the main unit workers exit. The life trials alone reached the cap in one shard,
  // so the heavy files, at 490 to 930 MB each, run in three processes.
  bunfigs: [
    {
      path: 'bunfig.toml',
      files: [
        'scripts/ci/check-old-paths.test.ts',
        'services/daemon/src/core/life/{boot,grow,hooks,leases,match,remove,stop}/**/*.test.ts',
      ],
    },
    {
      path: 'bunfig.life.toml',
      files: ['services/daemon/src/core/life/{load,restart,restore,sleep,start,wake}/**/*.test.ts'],
    },
    {
      path: 'bunfig.isolated.toml',
      files: [
        'services/daemon/src/core/capture/create-memory-capture.test.ts',
        'services/daemon/src/core/capture/create-paused-capture.test.ts',
        'services/daemon/src/features/forks/create-forks.test.ts',
        'services/daemon/src/features/moves/tickets/create-{receiver,sender}.test.ts',
        'services/daemon/src/impd/impd-startup-steps.test.ts',
        'services/daemon/src/imps/imps/imp-vm-ops.test.ts',
      ],
    },

    // The main unit run peaked at 1.4 to 1.6 GB per shard, and at the cap on cf4d13a, where the
    // kernel killed a worker. The platform and vm layers' files, a fifth of the unit files, run in
    // a process of their own.
    {
      path: 'bunfig.layers.toml',
      files: ['services/daemon/src/{platform,vm}/**/*.test.ts'],
    },

    // With those out, the main run of shard 1 still reached the cap on 604 files, so the features
    // and services layers' files, about a quarter of what was left, run in a process too.
    {
      path: 'bunfig.features.toml',
      files: ['services/daemon/src/{features,services}/**/*.test.ts'],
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
