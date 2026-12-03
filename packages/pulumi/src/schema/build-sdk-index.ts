// The SDK's index.ts as an ES module, which Bun runs: the one that `pulumi package gen-sdk`
// writes uses CommonJS's `exports` and `require`.
export function buildSdkIndex(resources: readonly string[]): string {
  // the generator names a file after the resource, with its first letter in lowercase
  const files = resources.map((name) => `${name.slice(0, 1).toLowerCase()}${name.slice(1)}`);

  const exports = resources
    .map(
      (name, index) =>
        `export { ${name} } from './${files[index]}';\nexport type { ${name}Args } from './${files[index]}';`,
    )
    .join('\n');

  const imports = resources
    .map((name, index) => `import { ${name} } from './${files[index]}';`)
    .join('\n');

  const cases = resources
    .map(
      (name) =>
        `      case 'impz:index:${name}':\n        return new ${name}(name, undefined as never, { urn });`,
    )
    .join('\n');

  return `// *** WARNING: this file was written by bun run gen in packages/pulumi. ***
// *** Do not edit by hand. ***

import * as pulumi from '@pulumi/pulumi';
import * as utilities from './utilities';
import { Provider } from './provider';
${imports}
import * as types from './types';

export { Provider } from './provider';
export type { ProviderArgs } from './provider';
${exports}
export { types };
export * from './getIdentityJwks';

pulumi.runtime.registerResourceModule('impz', 'index', {
  version: utilities.getVersion(),
  construct: (name: string, type: string, urn: string): pulumi.Resource => {
    switch (type) {
${cases}
      default:
        throw new Error(\`unknown resource type \${type}\`);
    }
  },
});

pulumi.runtime.registerResourcePackage('impz', {
  version: utilities.getVersion(),
  constructProvider: (name: string, type: string, urn: string): pulumi.ProviderResource => {
    if (type !== 'pulumi:providers:impz') {
      throw new Error(\`unknown provider type \${type}\`);
    }

    return new Provider(name, undefined, { urn });
  },
});
`;
}
