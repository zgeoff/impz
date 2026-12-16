import { NameSchema } from '@impz/api';
import type { ImpClient } from '@impz/client';
import * as z from 'zod';
import { buildSchemaCheck } from '../check/build-schema-check';
import { callImpd } from '../impd/call-impd';
import { readIfPresent } from '../impd/read-if-present';
import type { ResourceHandler, ResourceState } from '../types';
import { UNKNOWN, splitUnknown } from '../values';
import type { Props } from '../values';

const NetworkInputsSchema = z.strictObject({ name: NameSchema });

export const networkHandler: ResourceHandler = {
  check: buildSchemaCheck(NetworkInputsSchema),
  diff: (olds, news) => {
    const split = splitUnknown(news);
    const isRenamed = !split.unknownKeys.has('name') && split.known['name'] !== olds['name'];

    return {
      changes: split.unknownKeys.size > 0 || isRenamed,
      replaces: isRenamed ? ['name'] : [],
    };
  },
  create: createNetwork,
  read: readNetwork,
  update: (_client, change) => Promise.resolve({ outs: change.news }),
  remove: async (client, id) => {
    await readIfPresent('networks.delete', () => client.networks.delete({ name: id }));
  },
};

async function createNetwork(
  client: ImpClient,
  props: Props,
  isPreview: boolean,
): Promise<{ readonly id: string; readonly outs: Props }> {
  if (isPreview) {
    const name = props['name'];

    return { id: typeof name === 'string' ? name : UNKNOWN, outs: props };
  }

  const inputs = NetworkInputsSchema.parse(props);

  await callImpd('networks.create', () => client.networks.create({ name: inputs.name }));

  return { id: inputs.name, outs: props };
}

async function readNetwork(client: ImpClient, id: string): Promise<ResourceState | null> {
  const networks = await callImpd('networks.list', () => client.networks.list());

  if (!networks.some((network) => network.name === id)) {
    return null;
  }

  return { id, inputs: { name: id }, props: { name: id } };
}
