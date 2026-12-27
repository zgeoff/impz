import packageJson from '../package.json' with { type: 'json' };
import { loadConfig } from './config';
import { renderNetworkEnv } from './impd/render-network-env';
import { runImpd } from './impd/run-impd';
import { startImpd } from './start-impd';

// The release pipeline checks `impd --version` against the tag it publishes, and
// host/entrypoint.sh runs `impd --network-env`.
if (process.argv[2] === '--version') {
  process.stdout.write(`${packageJson.version}\n`);
} else if (process.argv[2] === '--network-env') {
  process.stdout.write(renderNetworkEnv(process.env));
} else {
  const code = await runImpd(process, (shutdown) => startImpd(loadConfig(process.env), shutdown));

  process.exit(code);
}
