import type { Image, ImageBuildPhase, ImageOpEvent } from '@impz/api';
import invariant from 'tiny-invariant';
import { toApiImage } from '../../api/to-api-image';
import type { Handlers, ImageCall } from '../../api/types';
import type { Refused } from '../../core/tables/refused';
import type { ImageRecord } from '../../platform/db/image-record';
import type { ImpQueries } from '../../platform/db/open-database';
import type { LiveCredential, LiveGuard } from '../../platform/db/types';
import type { ImageAdds } from './adds/create-image-adds';
import type { Images } from './types';

type Principal = LiveCredential['principal'];

type AddProcedures = Handlers<'images'>['images'];

type AddInput = Parameters<AddProcedures['add']>[0];

interface AddOptions {
  readonly signal: AbortSignal;
  readonly setPhase?: (phase: ImageBuildPhase) => void;

  // hears the exact image that the registry gave
  readonly onResolved: (reference: string) => void;
}

interface TemplateRequest {
  readonly source: NonNullable<ImageCall['source']>;
  readonly caller: Principal;
  readonly name: string;
  readonly guard: LiveGuard;
}

interface StreamOptions {
  readonly firstPhase: ImageBuildPhase;
  readonly signal: AbortSignal;
  readonly record: (failure: unknown) => void;
}

interface AddReport {
  readonly setPhase: (phase: ImageBuildPhase) => void;
}

type StreamAdd = (
  add: (signal: AbortSignal, report: AddReport) => Promise<Image>,
  options: Readonly<StreamOptions>,
) => AsyncGenerator<ImageOpEvent, Refused | undefined>;

interface AuditedAdd {
  readonly caller: Principal;

  // the imp that a template is made from
  readonly source: ImageCall['source'];
  readonly startedAtMs: number;
  readonly reference: string | null;
}

export interface ImagesPartDeps {
  readonly images: Pick<
    Images,
    | 'listImages'
    | 'listImageAliases'
    | 'removeImage'
    | 'updateImagePin'
    | 'updateImageAlias'
    | 'removeImageAlias'
  > &
    Pick<ImageAdds, 'addImage'>;
  readonly createTemplate: (request: Readonly<TemplateRequest>) => Promise<ImageRecord>;
  readonly requireLive: (principal: Principal, queries?: ImpQueries) => Promise<LiveCredential>;
  readonly streamAdd: StreamAdd;

  // The call that started a stream has answered before the add ends, so the add records itself.
  readonly recordAdd: (add: Readonly<AuditedAdd>, failure: unknown) => void;
  readonly nowMs: () => number;
}

export function createImagesPart(deps: Readonly<ImagesPartDeps>) {
  const images = deps.images;

  const buildGuard =
    (principal: Principal): LiveGuard =>
    (queries) =>
      deps.requireLive(principal, queries);

  const readApiImage = async (image: ImageRecord): Promise<Image> => {
    const aliases = await images.listImageAliases([image.name]);

    return toApiImage(image, aliases.get(image.name) ?? []);
  };

  const addImage = async (
    input: AddInput,
    call: ImageCall,
    options: Readonly<AddOptions>,
  ): Promise<Image> => {
    const caller = call.caller.principal;
    const guard = buildGuard(caller);

    if ('ref' in input) {
      try {
        const image = await images.addImage(input.ref, input.name, { ...options, guard });

        return await readApiImage(image);
      } catch (error) {
        // The end of the credential stops the pull, which fails with an error that says nothing of it.
        if (call.caller.ended.aborted) {
          await deps.requireLive(caller);
        }

        throw error;
      }
    }

    invariant(call.source, 'The access check found the source of the template.');

    const image = await deps.createTemplate({
      source: call.source,
      caller,
      name: input.name,
      guard,
    });

    return readApiImage(image);
  };

  const streamImage = (input: AddInput, call: ImageCall): ReturnType<StreamAdd> => {
    const audited: { reference: string | null } = { reference: null };
    const startedAtMs = deps.nowMs();

    return deps.streamAdd(
      (signal, report) =>
        addImage(input, call, {
          signal,
          setPhase: report.setPhase,
          onResolved: (reference) => {
            audited.reference = reference;
          },
        }),
      {
        firstPhase: 'imp' in input ? 'copy' : 'pull',
        signal: call.signal,
        record: (failure) => {
          deps.recordAdd(
            { caller: call.caller.principal, source: call.source, startedAtMs, ...audited },
            failure,
          );
        },
      },
    );
  };

  const updatePin = async (name: string, isPinned: boolean, caller: Principal): Promise<Image> => {
    const image = await images.updateImagePin(
      name,
      { isPinned, subject: `${caller.kind}:${caller.display}` },
      null,
      buildGuard(caller),
    );

    return readApiImage(image);
  };

  const procedures: Handlers<'images'> = {
    images: {
      list: async () => {
        const listed = await images.listImages();
        const aliases = await images.listImageAliases(listed.map((image) => image.name));

        return listed.map((image) => toApiImage(image, aliases.get(image.name) ?? []));
      },
      add: (input, call) =>
        addImage(input, call, { signal: call.signal, onResolved: call.recordDetail }),
      addStream: (input, call) => Promise.resolve(streamImage(input, call)),
      remove: async (input, call) => {
        await images.removeImage(input.name, buildGuard(call.caller.principal));

        return {};
      },
      pin: (input, call) => updatePin(input.name, true, call.caller.principal),
      unpin: (input, call) => updatePin(input.name, false, call.caller.principal),
      alias: async (input, call) => {
        const image = await images.updateImageAlias(
          input.alias,
          input.image,
          input.create,
          buildGuard(call.caller.principal),
        );

        return readApiImage(image);
      },
      unalias: async (input, call) => {
        await images.removeImageAlias(input.alias, buildGuard(call.caller.principal));

        return {};
      },
    },
  };

  return { name: 'images' as const, procedures };
}
