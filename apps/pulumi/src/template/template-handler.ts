import { NameSchema } from '@impz/api';
import type { ImpClient } from '@impz/client';
import { waitForTemplate } from '@impz/client/internal';
import * as z from 'zod';
import { buildSchemaCheck } from '../check/build-schema-check';
import { callImpd } from '../impd/call-impd';
import { removeImage } from '../impd/remove-image';
import type { ResourceHandler, ResourceState } from '../types';
import { UNKNOWN, splitUnknown } from '../values';
import type { Props } from '../values';

const TemplateInputsSchema = z.strictObject({
  name: NameSchema,
  imp: NameSchema,
  triggers: z.array(z.string()).optional(),
});

// impd names the imp a template copied in its ref
const IMP_REF_PREFIX = 'imp:';

export const templateHandler: ResourceHandler = {
  check: buildSchemaCheck(TemplateInputsSchema),
  diff: (olds, news) => {
    const split = splitUnknown(news);
    const isRenamed = !split.unknownKeys.has('name') && split.known['name'] !== olds['name'];

    // a new imp or new triggers take a fresh copy under the same name, which impd allows in place
    const isRecopied = ['imp', 'triggers'].some(
      (key) =>
        !split.unknownKeys.has(key) &&
        JSON.stringify(split.known[key] ?? null) !== JSON.stringify(olds[key] ?? null),
    );

    return {
      changes: split.unknownKeys.size > 0 || isRenamed || isRecopied,
      replaces: isRenamed ? ['name'] : [],
    };
  },
  create: (client, props, isPreview) => copyTemplate(client, props, isPreview),
  read: readTemplate,
  update: async (client, change) => {
    const copied = await copyTemplate(client, change.news, change.isPreview);

    return { outs: copied.outs };
  },
  remove: (client, id) => removeImage(client, id),
};

async function copyTemplate(
  client: ImpClient,
  props: Props,
  isPreview: boolean,
): Promise<{ readonly id: string; readonly outs: Props }> {
  if (isPreview) {
    const name = props['name'];

    return {
      id: typeof name === 'string' ? name : UNKNOWN,
      outs: { ...props, digest: UNKNOWN },
    };
  }

  const inputs = TemplateInputsSchema.parse(props);

  const image = await callImpd('templates.create', async () => {
    const changed = await client.templates.create({
      imp: inputs.imp,
      name: inputs.name,
      waitSeconds: 25,
    });

    return waitForTemplate(client, changed, { name: inputs.name });
  });

  return { id: inputs.name, outs: { ...props, digest: image.digest } };
}

async function readTemplate(
  client: ImpClient,
  id: string,
  props: Props,
): Promise<ResourceState | null> {
  const images = await callImpd('images.list', () => client.images.list());

  const found = images.find((image) => image.name === id);

  // an OCI image of the same name is not this template
  if (found === undefined || found.source !== 'imp') {
    return null;
  }

  // impd keeps no record of a template's triggers, so the state's triggers stay
  const prior = TemplateInputsSchema.partial().strip().parse(props);

  const inputs: Props = {
    name: found.name,
    imp: found.ref.replace(IMP_REF_PREFIX, ''),
    ...(prior.triggers !== undefined && { triggers: prior.triggers }),
  };

  return { id, inputs, props: { ...inputs, digest: found.digest } };
}
