import { main } from '@pulumi/pulumi/provider';
import packageJson from '../package.json' with { type: 'json' };
import { createImpzProvider } from './provider/create-impz-provider';
import { buildSchema } from './schema/build-schema';

const impzProvider = createImpzProvider({
  version: packageJson.version,
  schema: JSON.stringify(buildSchema(packageJson.version)),
  env: process.env,
});

await main(impzProvider, process.argv.slice(2));
