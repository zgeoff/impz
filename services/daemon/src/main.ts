import packageJson from '../package.json' with { type: 'json' };
import { ImpDataDirSchema, loadConfig } from './config';
import { renderNetworkEnv } from './impd/render-network-env';
import { runImpd } from './impd/run-impd';
import { runDatabaseCheck, startImpd } from './start-impd';

// The release pipeline checks `impd --version` against the tag it publishes, and
// host/entrypoint.sh runs `impd --network-env`.
if (process.argv[2] === '--version') {
  process.stdout.write(`${packageJson.version}\n`);
} else if (process.argv[2] === '--network-env' && process.argv[3] === '--check-database') {
  const dataDir = process.env['IMP_DATA_DIR'];
  const configured = dataDir === '' ? undefined : dataDir;

  await runDatabaseCheck(ImpDataDirSchema.parse(configured));

  process.stdout.write('ok\n');
} else if (process.argv[2] === '--network-env') {
  process.stdout.write(renderNetworkEnv(process.env));
} else {
  const code = await runImpd(process, (shutdown) => startImpd(loadConfig(process.env), shutdown));

  process.exit(code);
}
