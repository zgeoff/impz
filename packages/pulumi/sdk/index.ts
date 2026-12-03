// *** WARNING: this file was written by bun run gen in packages/pulumi. ***
// *** Do not edit by hand. ***

import * as pulumi from '@pulumi/pulumi';
import * as utilities from './utilities';
import { Provider } from './provider';
import { Grant } from './grant';
import { Secret } from './secret';
import { Token } from './token';
import * as types from './types';

export { Provider } from './provider';
export type { ProviderArgs } from './provider';
export { Grant } from './grant';
export type { GrantArgs } from './grant';
export { Secret } from './secret';
export type { SecretArgs } from './secret';
export { Token } from './token';
export type { TokenArgs } from './token';
export { types };

pulumi.runtime.registerResourceModule('impz', 'index', {
  version: utilities.getVersion(),
  construct: (name: string, type: string, urn: string): pulumi.Resource => {
    switch (type) {
      case 'impz:index:Grant':
        return new Grant(name, undefined as never, { urn });
      case 'impz:index:Secret':
        return new Secret(name, undefined as never, { urn });
      case 'impz:index:Token':
        return new Token(name, undefined as never, { urn });
      default:
        throw new Error(`unknown resource type ${type}`);
    }
  },
});

pulumi.runtime.registerResourcePackage('impz', {
  version: utilities.getVersion(),
  constructProvider: (name: string, type: string, urn: string): pulumi.ProviderResource => {
    if (type !== 'pulumi:providers:impz') {
      throw new Error(`unknown provider type ${type}`);
    }

    return new Provider(name, undefined, { urn });
  },
});
