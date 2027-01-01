import type { Image, ImageBuildPhase, ImageOpEvent } from '@impz/api';
import { toSettledResult } from '@zgeoff/std';
import type { Handlers, ImageCall, LiveCredential, LiveGuard, Principal } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { ImageAdds } from './adds/create-image-adds';
import { toApiImage } from './to-api-image';
import type { ImageRecord, Images } from './types';

type AddProcedures = Handlers<'images'>['images'];

type AddInput = Parameters<AddProcedures['add']>[0];

interface AddOptions {
  readonly signal: AbortSignal;
  readonly setPhase?: (phase: ImageBuildPhase) => void;

  // hears the exact image that the registry gave
  readonly onResolved: (reference: string) => void;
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
  add: (signal: AbortSignal, report: AddReport) => Promise<Image | Refused>,
  options: Readonly<StreamOptions>,
) => AsyncGenerator<ImageOpEvent, Refused | undefined>;

interface AuditedAdd {
  readonly caller: Principal;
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
  readonly readLive: (
    principal: Principal,
    ...queries: Parameters<LiveGuard>
  ) => Promise<LiveCredential | Refused>;
  readonly streamAdd: StreamAdd;

  // The call that started a stream has answered before the add ends, so the add records itself.
  readonly recordAdd: (add: Readonly<AuditedAdd>, failure: unknown) => void;
  readonly nowMs: () => number;
}

export function createImagesPart(deps: Readonly<ImagesPartDeps>) {
  const images = deps.images;

  const makeGuard =
    (principal: Principal): LiveGuard =>
    (queries) =>
      deps.readLive(principal, queries);

  const readApiImage = async (image: ImageRecord | Refused): Promise<Image | Refused> => {
    if (isRefused(image)) {
      return image;
    }

    const aliases = await images.listImageAliases([image.name]);

    return toApiImage(image, aliases.get(image.name) ?? []);
  };

  const addImage = async (
    input: AddInput,
    call: ImageCall,
    options: Readonly<AddOptions>,
  ): Promise<Image | Refused> => {
    const caller = call.caller.principal;
    const guard = makeGuard(caller);

    const added = await toSettledResult(
      Promise.try(async () => {
        const image = await images.addImage(input.ref, input.name, { ...options, guard });

        return readApiImage(image);
      }),
    );

    if (added.status === 'fulfilled' && !isRefused(added.value)) {
      return added.value;
    }

    // The end of the credential stops the pull, which fails with an error that says nothing of it.
    const live = call.caller.ended.aborted ? await deps.readLive(caller) : null;

    if (isRefused(live)) {
      return live;
    }

    if (added.status === 'rejected') {
      throw added.reason;
    }

    return added.value;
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
        firstPhase: 'pull',
        signal: call.signal,
        record: (failure) => {
          deps.recordAdd({ caller: call.caller.principal, startedAtMs, ...audited }, failure);
        },
      },
    );
  };

  const updatePin = async (
    name: string,
    isPinned: boolean,
    caller: Principal,
  ): Promise<Image | Refused> => {
    const image = await images.updateImagePin(
      name,
      { isPinned, subject: `${caller.kind}:${caller.display}` },
      null,
      makeGuard(caller),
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
        const refused = await images.removeImage(input.name, makeGuard(call.caller.principal));

        return refused ?? {};
      },
      pin: (input, call) => updatePin(input.name, true, call.caller.principal),
      unpin: (input, call) => updatePin(input.name, false, call.caller.principal),
      alias: async (input, call) => {
        const image = await images.updateImageAlias(
          input.alias,
          input.image,
          input.create,
          makeGuard(call.caller.principal),
        );

        return readApiImage(image);
      },
      unalias: async (input, call) => {
        const refused = await images.removeImageAlias(
          input.alias,
          makeGuard(call.caller.principal),
        );

        return refused ?? {};
      },
    },
  };

  return { name: 'images' as const, procedures };
}
