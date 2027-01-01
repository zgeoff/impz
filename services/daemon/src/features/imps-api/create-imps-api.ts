import type { ApiPart, Call, Handlers } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import { createImpViews } from './create-imp-views';
import { readExplanation } from './read-explanation';
import type { ImpAsk, ImpsAPIDeps, SeenImp } from './types';

export function createImpsAPI(deps: ImpsAPIDeps) {
  const commands = deps.commands;
  const views = createImpViews(deps);

  // The moment of the call decides what its answer shows, so a credential that expires while the
  // work runs still gets the answer.
  const showAfter = async (
    call: Call,
    reference: string,
    work: (ask: ImpAsk) => Promise<SeenImp>,
  ) => {
    const sight = { caller: call.caller, nowMs: deps.clock.now() };

    const imp = await work({ call, reference });

    return views.readCallerImp(sight, imp, reference);
  };

  // answers with the operation of the work, which goes on when the call's wait is over
  const answerLife = async (
    call: Call,
    reference: string,
    work: (ask: ImpAsk) => Promise<SeenImp>,
  ) => {
    const sight = { caller: call.caller, nowMs: deps.clock.now() };

    const begun = await deps.begin(call.caller.principal.id, () => work({ call, reference }));

    return call.answer(begun, (imp) => views.readCallerImp(sight, imp, reference));
  };

  const showImp: NonNullable<ApiPart['showImp']> = async (imp, sight) => {
    const seen = await commands.readImp({ call: { imp }, reference: imp.id });

    return views.readCallerImp(sight, seen, imp.id);
  };

  const procedures: Handlers<'imps-api'> = {
    imps: {
      create: async (input, call) => {
        const created = await commands.createImp(input, call);

        if (created.imp !== null) {
          call.recordImp(created.imp);
        }

        return created.operation;
      },

      list: async (_, call) => {
        const sight = { caller: call.caller, nowMs: deps.clock.now() };

        const imps = await commands.listImps(sight);

        return views.readCallerImps(sight, imps);
      },

      get: (input, call) => showAfter(call, input.name, commands.readImp),

      explain: async (input, call) => {
        const sight = { caller: call.caller, nowMs: deps.clock.now() };

        const imp = await views.readVisibleImp(sight, call.imp.id, input.name);

        return isRefused(imp) ? imp : readExplanation(deps, imp);
      },

      remove: async (input, call) => {
        const begun = await deps.begin(call.caller.principal.id, () =>
          commands.removeImp({ call, reference: input.name }, input.id),
        );

        return call.answer(begun, () => Promise.resolve(null));
      },

      start: (input, call) => answerLife(call, input.name, commands.startImp),

      stop: (input, call) =>
        answerLife(call, input.name, (ask) => commands.stopImp(ask, input.force ?? false)),

      sleep: (input, call) =>
        answerLife(call, input.name, (ask) => commands.sleepImp(ask, input.force ?? false)),

      wake: (input, call) =>
        answerLife(call, input.name, (ask) => commands.wakeImp(ask, input.restartError)),

      resizeDisk: (input, call) =>
        showAfter(call, input.name, (ask) => commands.resizeDisk(ask, input.diskMib)),

      url: async (input, call) => {
        const sight = { caller: call.caller, nowMs: deps.clock.now() };

        const imp = await views.readVisibleImp(sight, call.imp.id, input.name);

        if (isRefused(imp)) {
          return imp;
        }

        const read = await deps.readAddresses(imp);

        return {
          addresses: read.addresses,
          ...(read.missing.length > 0 && { missing: read.missing }),
        };
      },

      update: async (input, call) => {
        const sight = { caller: call.caller, nowMs: deps.clock.now() };

        const begun = await deps.begin(call.caller.principal.id, () =>
          commands.updateImp({ call, reference: input.name }, input),
        );

        return call.answer(begun, async (updated) => {
          const shown = await views.readCallerImp(sight, updated.imp, input.name);

          return isRefused(shown) || updated.warning === undefined
            ? shown
            : { ...shown, warning: updated.warning };
        });
      },
    },
  };

  return { name: 'imps-api' as const, procedures, showImp };
}
