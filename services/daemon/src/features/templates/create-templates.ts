import { formatImpRef } from '@impz/api';
import type { GuestArch, ImpState } from '@impz/api';
import { toSettledResult, toTagged } from '@zgeoff/std';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { FilesID } from '../../core/tables/types';
import type { CheckedTarget } from '../../core/write-imp/ask';
import { buildCancelledRefusal } from './create-template-operation';
import type { TemplateWork } from './create-template-operation';

interface TemplateRequest<PublishCheck> {
  readonly source: CheckedTarget;
  readonly name: string;
  readonly startedBy: string;

  // asks again, in the transaction that names the image, whether the caller may publish it
  readonly mayPublish: PublishCheck;
}

interface SourceImp {
  readonly id: string;
  readonly name: string;
  readonly project: string | null;
  readonly state: ImpState;
  readonly isBackedUp: boolean;
}

// the source imp while this feature has its turn
interface HeldSource {
  readonly imp: SourceImp;

  // copies the disk into saved files that wait for a name; wakes a sleeping imp first
  readonly capture: (files: FilesID) => Promise<void>;
}

interface NewTemplate<PublishCheck> {
  readonly name: string;
  readonly ref: string;
  readonly digest: string;
  readonly arch: GuestArch;
  readonly sourceImpID: string;
  readonly check: PublishCheck;
}

interface MadeTemplate {
  readonly imp: string;
  readonly name: string;
  readonly durationMs: number;
}

export interface TemplateDeps<Image, PublishCheck> {
  readonly readImpID: (source: CheckedTarget) => Promise<string>;
  readonly runOperation: <T>(
    work: TemplateWork,
    make: (signal: AbortSignal) => Promise<T | Refused>,
  ) => Promise<T | Refused>;

  // refuses a name that an alias, another kind of image or impd itself has
  readonly requireNewName: (name: string) => Promise<unknown>;

  // the signal ends the wait for the turn, and nothing after it
  readonly withSource: <T>(
    source: CheckedTarget,
    signal: AbortSignal,
    work: (held: HeldSource) => Promise<T>,
  ) => Promise<T>;

  // names the files in one transaction, and drops them when it refuses
  readonly publishImage: (files: FilesID, image: NewTemplate<PublishCheck>) => Promise<Image>;
  readonly dropFiles: (files: FilesID) => Promise<void>;
  readonly arch: GuestArch;
  readonly newID: () => string;
  readonly now: () => number;
  readonly logMade: (made: MadeTemplate) => void;
}

// Copies an imp's disk into saved files, frees the imp, and then names the files as an image.
export function createTemplates<Image, PublishCheck>(deps: TemplateDeps<Image, PublishCheck>) {
  const captureHeld = (
    request: TemplateRequest<PublishCheck>,
    files: FilesID,
    signal: AbortSignal,
  ) =>
    deps.withSource(request.source, signal, async (held): Promise<Refused | SourceImp> => {
      const refusal = checkSource(held.imp);

      if (refusal !== null) {
        return refusal;
      }

      await held.capture(files);

      return held.imp;
    });

  // the source once its disk is saved; anything else leaves no files
  const captureSource = async (
    request: TemplateRequest<PublishCheck>,
    files: FilesID,
    signal: AbortSignal,
  ): Promise<Refused | SourceImp> => {
    const captured = await toSettledResult(captureHeld(request, files, signal));

    if (captured.status === 'fulfilled' && !isRefused(captured.value) && !signal.aborted) {
      return captured.value;
    }

    await deps.dropFiles(files);

    if (signal.aborted) {
      return buildCancelledRefusal();
    }

    if (captured.status === 'rejected') {
      throw captured.reason;
    }

    return captured.value;
  };

  const makeTemplate = async (
    request: TemplateRequest<PublishCheck>,
    signal: AbortSignal,
  ): Promise<Image | Refused> => {
    const startedAtMs = deps.now();

    // the name is checked before the guest is frozen, and again when it is written
    await deps.requireNewName(request.name);

    const files = toTagged<FilesID>(`tpl-${deps.newID()}`);

    const source = await captureSource(request, files, signal);

    if (isRefused(source)) {
      return source;
    }

    const image = await deps.publishImage(files, {
      name: request.name,
      ref: `imp:${source.name}`,

      // names this template; no registry digest and no Docker image ID has the prefix
      digest: `imp-${deps.newID()}`,
      arch: deps.arch,
      sourceImpID: source.id,
      check: request.mayPublish,
    });

    deps.logMade({
      imp: source.name,
      name: request.name,
      durationMs: Math.round(deps.now() - startedAtMs),
    });

    return image;
  };

  return {
    createTemplate: async (request: TemplateRequest<PublishCheck>): Promise<Image | Refused> => {
      const impID = await deps.readImpID(request.source);

      return deps.runOperation({ impID, startedBy: request.startedBy }, (signal) =>
        makeTemplate(request, signal),
      );
    },
  };
}

const COPYABLE: readonly ImpState[] = ['running', 'sleeping', 'stopped', 'error'];

function checkSource(imp: SourceImp): Refused | null {
  if (!COPYABLE.includes(imp.state)) {
    return buildRefused(
      'INVALID_STATE',
      `cannot template an imp that is ${imp.state} (allowed: ${COPYABLE.join(', ')})`,
      { state: imp.state, allowed: COPYABLE },
    );
  }

  if (!imp.isBackedUp) {
    return buildRefused(
      'PRECONDITION_FAILED',
      `imp ${formatImpRef(imp)} is left out of backups, and every backup keeps every image: make the template from an imp that is created with backups on`,
    );
  }

  return null;
}
