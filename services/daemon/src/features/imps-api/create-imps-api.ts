import type { Imp as ImpView } from '@impz/api';
import type { ApiPart, Call, Handlers } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import { createImpViews } from './create-imp-views';
import type { ImpAsk, ImpsAPIDeps } from './types';

export function createImpsAPI(deps: ImpsAPIDeps) {
  const commands = deps.commands;
  const views = createImpViews(deps);

  // The moment of the call decides what its answer shows, so a credential that expires while the
  // work runs still gets the answer.
  const showAfter = async (
    call: Call,
    reference: string,
    work: (ask: ImpAsk) => Promise<ImpView>,
  ) => {
    const sight = { caller: call.caller, nowMs: deps.clock.now() };

    const imp = await work({ call, reference });

    return views.readCallerImp(sight, imp, reference);
  };

  const showImp: NonNullable<ApiPart['showImp']> = async (imp, sight) => {
    const view = await commands.readImp({ call: { imp }, reference: imp.id });

    return views.readCallerImp(sight, view, imp.id);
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

      remove: async (input, call) => {
        await commands.removeImp({ call, reference: input.name }, input.id);

        return {};
      },

      start: (input, call) => showAfter(call, input.name, commands.startImp),

      stop: (input, call) =>
        showAfter(call, input.name, (ask) => commands.stopImp(ask, input.force ?? false)),

      sleep: (input, call) =>
        showAfter(call, input.name, (ask) => commands.sleepImp(ask, input.force ?? false)),

      wake: (input, call) =>
        showAfter(call, input.name, (ask) => commands.wakeImp(ask, input.restartError)),

      resizeDisk: (input, call) =>
        showAfter(call, input.name, (ask) => commands.resizeDisk(ask, input.diskMib)),

      url: (input, call) => commands.readUrls({ call, reference: input.name }),

      update: async (input, call) => {
        const sight = { caller: call.caller, nowMs: deps.clock.now() };

        const { warning, ...updated } = await commands.updateImp(
          { call, reference: input.name },
          input,
        );

        const shown = await views.readCallerImp(sight, updated, input.name);

        return isRefused(shown) ? shown : { ...shown, ...(warning !== undefined && { warning }) };
      },
    },
  };

  return { name: 'imps-api' as const, procedures, showImp };
}
