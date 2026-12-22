import { getErrorMessage } from '@impz/shared';
import { createBackgroundWork } from '@zgeoff/std';
import packageJson from '../package.json' with { type: 'json' };
import { loadConfig } from './config';
import { renderNetworkEnv } from './impd/render-network-env';
import { getImpdLogger } from './platform/process/get-impd-logger';
import { startImpd } from './start-impd';

async function main(): Promise<void> {
  const impd = await startImpd(loadConfig(process.env));

  const stopState = { stopping: false };

  const stopping = createBackgroundWork({
    onError: (error, label) => {
      getImpdLogger('stop').fatal('{label} failed: {error}', {
        label,
        error: getErrorMessage(error),
      });

      process.exit(1);
    },
  });

  // A container stop sends SIGTERM, and a sleep keeps each imp's memory across the restart.
  // SIGHUP restarts impd in place, and the next impd re-adopts the running VMs.
  const stopOnSignal = (sleepImps: boolean): void => {
    if (stopState.stopping) {
      return;
    }

    stopState.stopping = true;

    stopping.run('stop impd', async () => {
      await impd.stop({ sleepImps });

      process.exit(0);
    });
  };

  process.on('SIGINT', () => {
    stopOnSignal(true);
  });

  process.on('SIGTERM', () => {
    stopOnSignal(true);
  });

  process.on('SIGHUP', () => {
    stopOnSignal(false);
  });
}

// The release pipeline checks `impd --version` against the tag it publishes, and
// host/entrypoint.sh runs `impd --network-env`.
if (process.argv[2] === '--version') {
  process.stdout.write(`${packageJson.version}\n`);
} else if (process.argv[2] === '--network-env') {
  process.stdout.write(renderNetworkEnv(process.env));
} else {
  await main();
}
