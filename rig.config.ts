import { defineRig } from '@zgeoff/rig';

// scripts/test-e2e.sh and scripts/zfs-host-test.sh run the e2e and zfs journeys on a dev instance,
// so rig never runs those two lanes; their limits are the ones the lint rules hold the files to.
export default defineRig({
  // the dashboard's component tests need a DOM, so test:dashboard runs them from its own package
  ignore: ['apps/dashboard/**'],

  // The move receive trials alone peak around 670 MB while restarting both test daemons.
  // Run them with the core life trials so the main unit workers release their memory first.
  // Run the old-path checks here too so their TypeScript compilers start after that release.
  bunfigs: [
    {
      path: 'bunfig.toml',
      files: [
        'scripts/ci/check-old-paths.test.ts',
        'services/daemon/src/core/life/**/*.test.ts',
        'services/daemon/src/imp-ops/moves/create-set-move-receive.test.ts',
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
