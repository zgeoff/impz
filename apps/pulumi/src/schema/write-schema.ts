import packageJson from '../../package.json' with { type: 'json' };
import { buildSchema } from './build-schema';

// Writes schema.json, which `pulumi package gen-sdk` reads. Run it through `bun run gen`.
const path = new URL('../../schema.json', import.meta.url);

await Bun.write(path, `${JSON.stringify(buildSchema(packageJson.version), null, 2)}\n`);
