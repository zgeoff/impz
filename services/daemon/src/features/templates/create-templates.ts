import { formatImpRef } from '@impz/api';
import type { ImpState } from '@impz/api';
import { toSettledResult, toTagged } from '@zgeoff/std';
import type { Handlers } from '../../api/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { FilesID } from '../../core/tables/types';
import type { Caller, SourceImp, TemplateDeps, TemplateSteps } from './types';

// Copies an imp's disk into saved files, frees the imp, and then names the files as an image.
export function createTemplates<Published>(deps: TemplateDeps<Published>) {
  const captureSource = async (
    call: Caller,
    files: FilesID,
    signal: AbortSignal,
  ): Promise<Refused | SourceImp> => {
    const copy = { hasBegun: false };

    const captured = await toSettledResult(
      deps.withSource(call, signal, async (held) => {
        const refusal = checkSource(held.imp);

        if (refusal !== null) {
          return refusal;
        }

        copy.hasBegun = true;

        await held.capture(files);

        return held.imp;
      }),
    );

    const isMade = captured.status === 'fulfilled' && !isRefused(captured.value);

    if (copy.hasBegun && !isMade) {
      await deps.dropFiles(files);
    }

    if (captured.status === 'rejected') {
      throw captured.reason;
    }

    return captured.value;
  };

  const buildSteps = (name: string, call: Caller): TemplateSteps<SourceImp, Published> => {
    const startedAtMs = deps.now();
    const files = toTagged<FilesID>(`tpl-${deps.newID()}`);

    return {
      copy: async (signal) => {
        // the name is checked before the guest is frozen, and again when it is written
        const taken = await deps.checkNewName(name);

        return taken ?? captureSource(call, files, signal);
      },
      dropCopy: () => deps.dropFiles(files),
      publish: async (imp) => {
        const image = await deps.publishImage(files, {
          name,
          ref: `imp:${imp.name}`,

          // names this template; no registry digest and no Docker image ID has the prefix
          digest: `imp-${deps.newID()}`,
          arch: deps.arch,
          sourceImpID: imp.id,
          publisher: call.caller.principal,
        });

        if (!isRefused(image)) {
          deps.logMade({
            imp: imp.name,
            name,
            durationMs: Math.round(deps.now() - startedAtMs),
          });
        }

        return image;
      },
    };
  };

  const procedures: Handlers<'templates'> = {
    templates: {
      create: async (input, call) => {
        const principal = call.caller.principal;

        const denied = await deps.checkPublisher(principal);

        if (denied !== null) {
          return denied;
        }

        const work = { impID: call.impID, startedBy: deps.formatStarter(principal.id) };

        const begun = await deps.begin(principal.id, () =>
          deps.runOperation(work, buildSteps(input.name, call)),
        );

        return call.answer(begun, deps.showImage);
      },
    },
  };

  return { name: 'templates' as const, procedures };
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
      'NOT_BACKED_UP',
      `imp ${formatImpRef(imp)} is left out of backups, and every backup keeps every image: make the template from an imp that is created with backups on`,
    );
  }

  return null;
}
