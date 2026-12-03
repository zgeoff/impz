import { CLIENT_VERSION, createImpClient } from '@impz/client';
// A throwaway provider with one resource, impz:index:Whoami. Create asks impd (through
// @impz/client, imported as workspace source) for its version and keeps it as an output.
import * as provider from '@pulumi/pulumi/provider';

const impl: provider.Provider = {
  version: process.env.SPIKE_PROVIDER_VERSION ?? '0.0.1',

  async create(urn, inputs) {
    const url = process.env.IMP_URL;

    if (url === undefined) {
      throw new Error('IMP_URL is not set');
    }

    const client = createImpClient({ url, token: process.env.IMP_TOKEN });

    const info = await client.system.info();

    return {
      id: `whoami-${info.version}`,
      outs: {
        label: inputs.label,
        impdVersion: info.version,
        clientVersion: CLIENT_VERSION,
        runtime: typeof Bun === 'undefined' ? `node ${process.version}` : `bun ${Bun.version}`,
      },
    };
  },

  async delete() {},
};

await provider.main(impl, process.argv.slice(2));
