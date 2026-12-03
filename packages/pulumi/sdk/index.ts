// *** WARNING: this file was written by bun run gen in packages/pulumi. ***
// *** Do not edit by hand. ***

import * as pulumi from '@pulumi/pulumi';
import * as utilities from './utilities';
import { Provider } from './provider';
import { Grant } from './grant';
import { Image } from './image';
import { ImageAlias } from './imageAlias';
import { Network } from './network';
import { NetworkMember } from './networkMember';
import { Secret } from './secret';
import { Template } from './template';
import { Token } from './token';
import * as types from './types';

export { Provider } from './provider';
export type { ProviderArgs } from './provider';
export { Grant } from './grant';
export type { GrantArgs } from './grant';
export { Image } from './image';
export type { ImageArgs } from './image';
export { ImageAlias } from './imageAlias';
export type { ImageAliasArgs } from './imageAlias';
export { Network } from './network';
export type { NetworkArgs } from './network';
export { NetworkMember } from './networkMember';
export type { NetworkMemberArgs } from './networkMember';
export { Secret } from './secret';
export type { SecretArgs } from './secret';
export { Template } from './template';
export type { TemplateArgs } from './template';
export { Token } from './token';
export type { TokenArgs } from './token';
export { types };
export * from './getIdentityJwks';

pulumi.runtime.registerResourceModule('impz', 'index', {
  version: utilities.getVersion(),
  construct: (name: string, type: string, urn: string): pulumi.Resource => {
    switch (type) {
      case 'impz:index:Grant':
        return new Grant(name, undefined as never, { urn });
      case 'impz:index:Image':
        return new Image(name, undefined as never, { urn });
      case 'impz:index:ImageAlias':
        return new ImageAlias(name, undefined as never, { urn });
      case 'impz:index:Network':
        return new Network(name, undefined as never, { urn });
      case 'impz:index:NetworkMember':
        return new NetworkMember(name, undefined as never, { urn });
      case 'impz:index:Secret':
        return new Secret(name, undefined as never, { urn });
      case 'impz:index:Template':
        return new Template(name, undefined as never, { urn });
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
