// The same resource, through an explicit provider resource that carries config. Config
// is the way a program hands impd's URL and token to the plugin.
import * as pulumi from '@pulumi/pulumi';

class Whoami extends pulumi.CustomResource {
  declare public readonly impdVersion: pulumi.Output<string>;

  public constructor(name: string, opts: pulumi.CustomResourceOptions) {
    super('impz:index:Whoami', name, { label: 'explicit', impdVersion: undefined }, opts);
  }
}

// The URL points at a port where nothing listens. The plugin ignores it.
const host = new pulumi.ProviderResource('impz', 'host', {
  url: 'http://127.0.0.1:1',
  token: pulumi.secret('not-the-token'),
});

export const impdVersion = new Whoami('explicit', { provider: host }).impdVersion;
