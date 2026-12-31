import type { GuestArch } from '@impz/api';
import { isRefused } from '../core/tables/refused';
import type { HeldRecord } from '../core/turns/types';
import { formatOperationPrincipal } from '../platform/db/format-operation-principal';
import type { ImpDatabase } from '../platform/db/open-database';
import { formatImpTarget, readImpByTarget } from '../platform/db/read-imp-by-target';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import type { LiveGuard } from '../platform/db/types';
import { buildConflictError, buildNotFoundError } from '../platform/errors/build-not-found-error';
import { ImpdError } from '../platform/errors/impd-error';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { requireAllowed } from '../services/access/principal/require-allowed';
import type { ImageRecord } from '../services/images/storage/image-record';
import type { Images, NewImage } from '../services/images/types';
import type { createImpdCapture } from './create-impd-capture';
import type { ImpdStorage } from './create-impd-storage';
import { createTemplates } from './create-parts';
import type { TemplateDeps } from './create-parts';

type ImpCapture = ReturnType<ReturnType<ReturnType<typeof createImpdCapture>>['forImps']>;

type Deps = TemplateDeps<ImageRecord, NonNullable<NewImage['check']>>;

interface TurnOptions {
  readonly signal: AbortSignal;
}

interface ImpdTemplateDeps {
  readonly config: { readonly guestArch: GuestArch };
  readonly db: ImpDatabase;
  readonly imps: {
    readonly withImp: <T>(
      source: ImpTarget,
      work: (imp: HeldRecord) => Promise<T>,
      options: TurnOptions,
    ) => Promise<T>;
  };
  readonly captureDisk: ImpCapture['captureDisk'];
  readonly runOperation: Deps['runOperation'];
  readonly templateImages: ImpdStorage['templateImages'];
  readonly requireNewName: Images['requireNewName'];
  readonly now: () => number;
}

export interface ImpdTemplates {
  // `guard` reads the caller again as the image gets its name
  readonly createTemplate: (
    source: Readonly<ImpTarget>,
    name: string,
    guard?: LiveGuard,
  ) => Promise<ImageRecord>;
}

export function createImpdTemplates(deps: Readonly<ImpdTemplateDeps>): ImpdTemplates {
  const images = deps.templateImages;

  const templates = createTemplates<ImageRecord, NonNullable<NewImage['check']>>({
    readSource: async (source) => {
      const imp = await readImpByTarget(deps.db, source);

      if (imp === undefined) {
        throw buildNotFoundError('imp', formatImpTarget(source));
      }

      return { impID: imp.id, source: { ...source, kind: 'resolved', imp } };
    },
    runOperation: deps.runOperation,
    requireNewName: (name) => deps.requireNewName(name, 'imp'),
    withSource: (source, signal, work) =>
      deps.imps.withImp(
        source,
        (imp) =>
          work({
            imp,
            capture: async (files) => {
              await deps.captureDisk(imp, {
                id: files,
                kind: 'template',
                isHidden: true,
                holds: [{ holder: images.newHold.holder, label: null }],
                principal: toStartedBy(source),
              });
            },
          }),
        { signal },
      ),
    publishImage: images.publishImage,
    dropFiles: images.dropFiles,
    arch: deps.config.guestArch,
    newID: () => Bun.randomUUIDv7(),
    now: deps.now,
    logMade: (made) => {
      getImpdLogger('image').with({ imp: made.imp }).info('template {name} in {durationMs}ms', {
        name: made.name,
        durationMs: made.durationMs,
      });
    },
  });

  return {
    createTemplate: async (source, name, guard) => {
      const made = await templates.createTemplate({
        source,
        name,
        startedBy: toStartedBy(source),
        mayPublish: async (queries) => {
          const live = await guard?.(queries);

          if (live !== undefined) {
            requireAllowed(live, 'manage', { on: 'host' });
          }
        },
      });

      if (!isRefused(made)) {
        return made;
      }

      // no typed error of the images calls says that somebody cancelled the operation
      throw made.code === 'CANCELLED'
        ? buildConflictError('image', name, made.message)
        : new ImpdError(made.code, { message: made.message, data: made.data });
    },
  };
}

function toStartedBy(source: Readonly<ImpTarget>): string {
  return source.caller === undefined ? 'impd' : formatOperationPrincipal(source.caller.id);
}
