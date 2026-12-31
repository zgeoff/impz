import { formatImpRef } from '@impz/api';
import type { ImpState } from '@impz/api';
import { toSettledResult, toTagged } from '@zgeoff/std';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { FilesID } from '../../core/tables/types';
import type { CheckedTarget } from '../../core/write-imp/ask';
import type { SourceImp, TemplateDeps, TemplateSteps } from './types';

interface TemplateRequest<PublishCheck> {
  readonly source: CheckedTarget;
  readonly name: string;
  readonly startedBy: string;

  // asks again, in the transaction that names the image, whether the caller may publish it
  readonly mayPublish: PublishCheck;
}

// Copies an imp's disk into saved files, frees the imp, and then names the files as an image.
export function createTemplates<Image, PublishCheck>(deps: TemplateDeps<Image, PublishCheck>) {
  const captureSource = async (
    source: CheckedTarget,
    files: FilesID,
    signal: AbortSignal,
  ): Promise<Refused | SourceImp> => {
    const copy = { hasBegun: false };

    const captured = await toSettledResult(
      deps.withSource(source, signal, async (held) => {
        const refusal = checkSource(held.imp);

        if (refusal !== null) {
          return refusal;
        }

        copy.hasBegun = true;

        await held.capture(files);

        return held.imp;
      }),
    );

    if (captured.status === 'fulfilled') {
      return captured.value;
    }

    if (copy.hasBegun) {
      await deps.dropFiles(files);
    }

    throw captured.reason;
  };

  const buildSteps = (
    source: CheckedTarget,
    request: TemplateRequest<PublishCheck>,
  ): TemplateSteps<SourceImp, Image> => {
    const startedAtMs = deps.now();
    const files = toTagged<FilesID>(`tpl-${deps.newID()}`);

    return {
      copy: async (signal) => {
        // the name is checked before the guest is frozen, and again when it is written
        await deps.requireNewName(request.name);

        return captureSource(source, files, signal);
      },
      dropCopy: () => deps.dropFiles(files),
      publish: async (imp) => {
        const image = await deps.publishImage(files, {
          name: request.name,
          ref: `imp:${imp.name}`,

          // names this template; no registry digest and no Docker image ID has the prefix
          digest: `imp-${deps.newID()}`,
          arch: deps.arch,
          sourceImpID: imp.id,
          check: request.mayPublish,
        });

        deps.logMade({
          imp: imp.name,
          name: request.name,
          durationMs: Math.round(deps.now() - startedAtMs),
        });

        return image;
      },
    };
  };

  return {
    createTemplate: async (request: TemplateRequest<PublishCheck>): Promise<Image | Refused> => {
      const found = await deps.readSource(request.source);

      return deps.runOperation(
        { impID: found.impID, startedBy: request.startedBy },
        buildSteps(found.source, request),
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
