import type { Image, ImageBuildPhase } from '@impz/api';
import { runImageOp } from '../api/run-image-op';
import type { ImageOpStreamOptions } from '../api/run-image-op';
import { toApiImage } from '../api/to-api-image';
import type { Principal } from '../platform/caller/types';
import type { ImageRecord } from '../platform/db/create-image';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { mergeSignals } from '../platform/process/merge-signals';
import type { AuditDetail, ResolvedImps } from '../services/access/types';
import type { RpcContext, RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { requireResolvedImp } from './require-resolved-imp';

export function createImageRoutes(os: RpcImplementer, deps: RouterDeps) {
  const readApiImage = async (image: ImageRecord): Promise<Image> => {
    const aliases = await deps.images.listImageAliases([image.name]);

    return toApiImage(image, aliases.get(image.name) ?? []);
  };

  return {
    list: os.images.list.handler(async () => {
      const images = await deps.images.listImages();
      const aliases = await deps.images.listImageAliases(images.map((image) => image.name));

      return images.map((image) => toApiImage(image, aliases.get(image.name) ?? []));
    }),
    add: os.images.add.handler(async (context) => {
      const input = context.input;
      const signal = mergeSignals(context.signal, context.context.ends);

      const onResolved = (reference: string): void => {
        context.context.auditDetail.value = reference;
      };

      // a template copies the imp the access check resolved, which the audit records
      const image =
        'imp' in input
          ? await deps.templates.createTemplate(
              readTemplateTarget(context.context, input.imp),
              input.name,
              context.context.requireLive,
            )
          : await deps.images.addImage(input.ref, input.name, {
              signal,
              onResolved,
              guard: context.context.requireLive,
            });

      return readApiImage(image);
    }),
    addStream: os.images.addStream.handler((context) => {
      const input = context.input;
      const firstPhase = 'imp' in input ? 'copy' : 'pull';

      const onResolved = (reference: string): void => {
        context.context.auditDetail.value = reference;
      };

      return runImageOp(
        async (signal, report) => {
          const image =
            'imp' in input
              ? await deps.templates.createTemplate(
                  readTemplateTarget(context.context, input.imp),
                  input.name,
                  context.context.requireLive,
                )
              : await deps.images.addImage(input.ref, input.name, {
                  signal,
                  setPhase: report.setPhase,
                  onResolved,
                  guard: context.context.requireLive,
                });

          return readApiImage(image);
        },
        buildImageOpOptions(deps, context, 'images.addStream', firstPhase),
      );
    }),
    remove: os.images.remove.handler(async (context) => {
      await deps.images.removeImage(context.input.name, context.context.requireLive);

      return {};
    }),
    pin: os.images.pin.handler(async (context) => {
      const image = await deps.images.updateImagePin(
        context.input.name,
        {
          isPinned: true,
          subject: `${context.context.principal.kind}:${context.context.principal.display}`,
        },
        null,
        context.context.requireLive,
      );

      return readApiImage(image);
    }),
    unpin: os.images.unpin.handler(async (context) => {
      const image = await deps.images.updateImagePin(
        context.input.name,
        {
          isPinned: false,
          subject: `${context.context.principal.kind}:${context.context.principal.display}`,
        },
        null,
        context.context.requireLive,
      );

      return readApiImage(image);
    }),
    alias: os.images.alias.handler(async (context) => {
      const image = await deps.images.updateImageAlias(
        context.input.alias,
        context.input.image,
        context.input.create,
        context.context.requireLive,
      );

      return readApiImage(image);
    }),
    unalias: os.images.unalias.handler(async (context) => {
      await deps.images.removeImageAlias(context.input.alias, context.context.requireLive);

      return {};
    }),
  };
}

// the imp an image's `imp` field resolved to, which the template copies by its ID, with the caller
// that the imp's lock checks
function readTemplateTarget(
  call: Readonly<{ imps: ResolvedImps; principal: Principal }>,
  reference: string,
): ImpTarget {
  return {
    kind: 'resolved',
    imp: requireResolvedImp(call.imps, 'imp', reference),
    caller: call.principal,
  };
}

interface ImageOpCall {
  readonly context: RpcContext & {
    readonly auditDetail: Readonly<AuditDetail>;
    readonly imps: ResolvedImps;
  };
  readonly input: unknown;
  readonly signal?: AbortSignal | undefined;
}

function buildImageOpOptions(
  deps: RouterDeps,
  call: Readonly<ImageOpCall>,
  procedure: string,
  firstPhase: ImageBuildPhase,
): ImageOpStreamOptions {
  const startedAt = deps.now();

  return {
    firstPhase,
    signal: call.signal ?? new AbortController().signal,
    keepaliveMs: deps.imageKeepaliveMs,
    ...(deps.imageKeepaliveRepeat !== undefined && { repeat: deps.imageKeepaliveRepeat }),
    now: deps.now,
    record: (failure) => {
      deps.access.recordCall(
        {
          procedure,
          input: call.input,
          principal: call.context.principal,
          imps: call.context.imps,
          startedAt,
          detail: call.context.auditDetail.value,
        },
        failure,
      );
    },
  };
}
