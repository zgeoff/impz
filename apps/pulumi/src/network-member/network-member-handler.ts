import { NameSchema } from '@impz/api';
import type { ImpClient } from '@impz/client';
import * as z from 'zod';
import { buildSchemaCheck } from '../check/build-schema-check';
import { callImpd } from '../impd/call-impd';
import { readIfPresent } from '../impd/read-if-present';
import type { ResourceHandler, ResourceState } from '../types';
import { UNKNOWN, splitUnknown } from '../values';
import type { Props } from '../values';

const NetworkMemberInputsSchema = z.strictObject({ network: NameSchema, imp: NameSchema });

export const networkMemberHandler: ResourceHandler = {
  check: buildSchemaCheck(NetworkMemberInputsSchema),
  diff: (olds, news) => {
    const split = splitUnknown(news);

    const replaces = ['network', 'imp'].filter(
      (key) => !split.unknownKeys.has(key) && split.known[key] !== olds[key],
    );

    return { changes: split.unknownKeys.size > 0 || replaces.length > 0, replaces };
  },
  create: createMember,
  read: readMember,
  update: (_client, change) => Promise.resolve({ outs: change.news }),
  remove: async (client, id) => {
    const parsedID = parseMemberID(id);

    await readIfPresent('networks.leave', () =>
      client.networks.leave({ network: parsedID.network, name: parsedID.imp }),
    );
  },
};

async function createMember(
  client: ImpClient,
  props: Props,
  isPreview: boolean,
): Promise<{ readonly id: string; readonly outs: Props }> {
  if (isPreview) {
    const parsed = NetworkMemberInputsSchema.safeParse(props);

    return {
      id: parsed.success ? `${parsed.data.network}/${parsed.data.imp}` : UNKNOWN,
      outs: props,
    };
  }

  const inputs = NetworkMemberInputsSchema.parse(props);

  await callImpd('networks.join', () =>
    client.networks.join({ network: inputs.network, name: inputs.imp }),
  );

  return { id: `${inputs.network}/${inputs.imp}`, outs: props };
}

async function readMember(client: ImpClient, id: string): Promise<ResourceState | null> {
  const parsedID = parseMemberID(id);

  const networks = await callImpd('networks.list', () => client.networks.list());

  const found = networks.find((network) => network.name === parsedID.network);

  if (found === undefined || !found.imps.includes(parsedID.imp)) {
    return null;
  }

  const inputs: Props = { network: parsedID.network, imp: parsedID.imp };

  return { id, inputs, props: inputs };
}

// A member's ID joins the network's name and the imp's with a `/`, which no name in impd holds.
function parseMemberID(id: string): { readonly network: string; readonly imp: string } {
  const [network, imp, ...rest] = id.split('/');

  if (
    network === undefined ||
    imp === undefined ||
    rest.length > 0 ||
    network === '' ||
    imp === ''
  ) {
    throw new Error(`a network member's ID is <network>/<imp>, and ${id} is not`);
  }

  return { network, imp };
}
