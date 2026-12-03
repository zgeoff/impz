// A Bun program that uses the plugin with no generated SDK: a custom resource of type
// impz:index:Whoami.
import * as pulumi from '@pulumi/pulumi';

class Whoami extends pulumi.CustomResource {
  declare public readonly impdVersion: pulumi.Output<string>;

  declare public readonly clientVersion: pulumi.Output<string>;

  declare public readonly runtime: pulumi.Output<string>;

  public constructor(name: string, args: { label: string }, opts?: pulumi.CustomResourceOptions) {
    super(
      'impz:index:Whoami',
      name,
      { label: args.label, impdVersion: undefined, clientVersion: undefined, runtime: undefined },
      opts,
    );
  }
}

const pluginDownloadURL = process.env.SPIKE_PLUGIN_URL;

const whoami = new Whoami(
  'host',
  { label: 'spike' },
  pluginDownloadURL === undefined ? {} : { version: '0.0.1', pluginDownloadURL },
);

export const impdVersion = whoami.impdVersion;
export const clientVersion = whoami.clientVersion;
export const providerRuntime = whoami.runtime;
