import { resolve } from 'node:path';
import type { ImpClient } from '@impz/client';
import { listContextEntries } from '@impz/local-tar';
import { toSettledResult } from '@zgeoff/std';
import { callImpd } from '../impd/call-impd';
import { removeImage } from '../impd/remove-image';
import type { CheckOutcome, ResourceDiff, ResourceHandler, ResourceState } from '../types';
import { UNKNOWN, collectFailures, splitUnknown } from '../values';
import type { Props } from '../values';
import { ImageInputsSchema } from './image-inputs-schema';
import { ImageStateSchema } from './image-state-schema';
import { probeSourceChanged } from './probe-source-changed';
import { putImage } from './put-image';
import type { ImageChange } from './types';

const BUILD_DIGEST_PREFIX = 'imp-build-';

export const imageHandler: ResourceHandler = {
  check: checkImage,
  diff: diffImage,
  create: createImage,
  read: readImage,
  update: updateImage,
  remove: (client, id) => removeImage(client, id),
};

async function checkImage(_olds: Props, news: Props): Promise<CheckOutcome> {
  const split = splitUnknown(news);
  const parsed = ImageInputsSchema.safeParse(split.known);

  if (!parsed.success) {
    return { inputs: news, failures: collectFailures(parsed.error, split.unknownKeys) };
  }

  const source = parsed.data.source;

  if ('ref' in source) {
    return { inputs: news, failures: [] };
  }

  const dockerfile = source.build.dockerfile ?? 'Dockerfile';

  // The reason names neither the path nor the error: the context may be a Pulumi secret.
  const entries = await toSettledResult(
    listContextEntries(resolve(source.build.context), dockerfile),
  );

  return {
    inputs: news,
    failures:
      entries.status === 'fulfilled'
        ? []
        : [
            {
              property: 'source.build.context',
              reason: 'the context folder or its Dockerfile cannot be read',
            },
          ],
  };
}

async function diffImage(olds: Props, news: Props): Promise<ResourceDiff> {
  const split = splitUnknown(news);
  const old = ImageStateSchema.parse(olds);
  const next = ImageInputsSchema.partial().parse(split.known);
  const isRenamed = !split.unknownKeys.has('name') && next.name !== old.name;
  const isSourceKnown = !split.unknownKeys.has('source') && next.source !== undefined;
  const probed = next.source === undefined ? false : await probeSourceChanged(old, next.source);
  const isSourceChanged = isSourceKnown && probed;

  const isPinChanged =
    !split.unknownKeys.has('pinned') && (next.pinned ?? false) !== (old.pinned ?? false);

  return {
    changes: split.unknownKeys.size > 0 || isRenamed || isSourceChanged || isPinChanged,
    replaces: isRenamed ? ['name'] : [],
  };
}

async function createImage(
  client: ImpClient,
  props: Props,
  isPreview: boolean,
): Promise<{ readonly id: string; readonly outs: Props }> {
  if (isPreview) {
    const name = props['name'];

    return { id: typeof name === 'string' ? name : UNKNOWN, outs: buildPreviewOuts(props) };
  }

  const inputs = ImageInputsSchema.parse(props);

  const put = await putImage(client, inputs);

  return { id: inputs.name, outs: buildOuts(props, put.image.digest, put.contextDigest) };
}

function buildPreviewOuts(props: Props): Props {
  const source = ImageInputsSchema.shape.source.safeParse(props['source']);
  const isBuild = source.success && 'build' in source.data;

  return {
    ...props,
    digest: UNKNOWN,
    ...(isBuild && { contextDigest: UNKNOWN }),
  };
}

function buildOuts(props: Props, digest: string, contextDigest: string | null): Props {
  return { ...props, digest, ...(contextDigest !== null && { contextDigest }) };
}

async function readImage(
  client: ImpClient,
  id: string,
  props: Props,
): Promise<ResourceState | null> {
  const images = await callImpd('images.list', () => client.images.list());

  const found = images.find((image) => image.name === id);

  // a template of the same name is not this image
  if (found === undefined || found.source === 'imp') {
    return null;
  }

  const prior = ImageStateSchema.partial().safeParse(props).data ?? {};

  // impd tags a build `imp/<name>:latest` and gives it a digest of its own, with this prefix; an
  // OCI pull of the same ref holds the registry's digest instead
  const isBuilt =
    found.ref === `imp/${found.name}:latest` && found.digest.startsWith(BUILD_DIGEST_PREFIX);

  // impd keeps no record of a build's context, so a build's inputs stay as state holds them
  if (prior.source === undefined && isBuilt) {
    throw new Error(
      `image ${id} was not added from an OCI ref, so it cannot be imported: impd keeps no record of a build's context`,
    );
  }

  const priorBuild =
    isBuilt && prior.source !== undefined && 'build' in prior.source ? prior.source : null;

  const source = priorBuild ?? { ref: found.ref };
  const isPinKept = prior.pinned !== undefined || found.pinned;

  const inputs: Props = {
    name: found.name,
    source,
    ...(isPinKept && { pinned: found.pinned }),
  };

  return {
    id,
    inputs,
    props: {
      ...inputs,
      digest: found.digest,
      ...(priorBuild !== null &&
        prior.contextDigest !== undefined &&
        found.digest === prior.digest && { contextDigest: prior.contextDigest }),
    },
  };
}

async function updateImage(
  client: ImpClient,
  change: ImageChange,
): Promise<{ readonly outs: Props }> {
  if (change.isPreview) {
    return { outs: buildPreviewOuts(change.news) };
  }

  const old = ImageStateSchema.parse(change.olds);
  const inputs = ImageInputsSchema.parse(change.news);

  const isSourceChanged = await probeSourceChanged(old, inputs.source);

  if (isSourceChanged) {
    const put = await putImage(client, inputs);

    return { outs: buildOuts(change.news, put.image.digest, put.contextDigest) };
  }

  // only the pin changed
  const pinned =
    inputs.pinned === true
      ? await callImpd('images.pin', () => client.images.pin({ name: inputs.name }))
      : await callImpd('images.unpin', () => client.images.unpin({ name: inputs.name }));

  return { outs: buildOuts(change.news, pinned.digest, old.contextDigest ?? null) };
}
