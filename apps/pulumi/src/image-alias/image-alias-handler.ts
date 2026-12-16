import { NameSchema } from '@impz/api';
import type { ImpClient } from '@impz/client';
import * as z from 'zod';
import { buildSchemaCheck } from '../check/build-schema-check';
import { callImpd } from '../impd/call-impd';
import { readIfPresent } from '../impd/read-if-present';
import type { ResourceHandler, ResourceState } from '../types';
import { UNKNOWN, splitUnknown } from '../values';
import type { Props } from '../values';

const ImageAliasInputsSchema = z.strictObject({ alias: NameSchema, image: NameSchema });

export const imageAliasHandler: ResourceHandler = {
  check: buildSchemaCheck(ImageAliasInputsSchema),
  diff: (olds, news) => {
    const split = splitUnknown(news);
    const isRenamed = !split.unknownKeys.has('alias') && split.known['alias'] !== olds['alias'];
    const isMoved = !split.unknownKeys.has('image') && split.known['image'] !== olds['image'];

    return {
      changes: split.unknownKeys.size > 0 || isRenamed || isMoved,
      replaces: isRenamed ? ['alias'] : [],
    };
  },
  create: createAlias,
  read: readAlias,
  update: async (client, change) => {
    if (!change.isPreview) {
      const inputs = ImageAliasInputsSchema.parse(change.news);

      await callImpd('images.alias', () =>
        client.images.alias({ alias: inputs.alias, image: inputs.image }),
      );
    }

    return { outs: change.news };
  },
  remove: async (client, id) => {
    await readIfPresent('images.unalias', () => client.images.unalias({ alias: id }));
  },
};

// create: true makes impd refuse with CONFLICT when the alias exists, so the program never
// takes over an alias that someone else set.
async function createAlias(
  client: ImpClient,
  props: Props,
  isPreview: boolean,
): Promise<{ readonly id: string; readonly outs: Props }> {
  if (isPreview) {
    const alias = props['alias'];

    return { id: typeof alias === 'string' ? alias : UNKNOWN, outs: props };
  }

  const inputs = ImageAliasInputsSchema.parse(props);

  await callImpd('images.alias', () =>
    client.images.alias({ alias: inputs.alias, image: inputs.image, create: true }),
  );

  return { id: inputs.alias, outs: props };
}

async function readAlias(client: ImpClient, id: string): Promise<ResourceState | null> {
  const images = await callImpd('images.list', () => client.images.list());

  const found = images.find((image) => image.aliases.includes(id));

  if (found === undefined) {
    return null;
  }

  const inputs: Props = { alias: id, image: found.name };

  return { id, inputs, props: inputs };
}
