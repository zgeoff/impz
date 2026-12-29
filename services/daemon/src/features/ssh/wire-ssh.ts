import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import type { AgentExecRequest, ExecStream } from '../../vm/agent-client/exec-stream';
import { createSsh } from './create-ssh';
import type { SshSettings } from './read-ssh-config';
import type { SshGatewayDeps } from './ssh-gateway';
import type { SshBackend } from './types';

type SshActor = Pick<Parameters<SshBackend['openExec']>[3], 'actor' | 'caller'>;

type WakeRefusal = Parameters<SshGatewayDeps['recordWakeRefusal']>[0];

interface SshWiring extends Omit<SshGatewayDeps, 'hostKey' | 'backend' | 'recordWakeRefusal'> {
  readonly imps: Pick<SshBackend, 'openGuest' | 'openDial' | 'openListener' | 'openAccept'> & {
    readonly readImpRecord: SshBackend['readImp'];
    readonly openExec: (
      name: string,
      request: AgentExecRequest,
      feature: AgentFeature | undefined,
      target: Readonly<ImpTarget>,
    ) => Promise<ExecStream>;
  };
  readonly recordWakeRefusal: (
    call: WakeRefusal & { readonly procedure: 'ssh' },
    error: unknown,
  ) => void;
  readonly recordOpen: (
    call: SshActor & { readonly procedure: 'ssh'; readonly name: string },
    open: (target: Readonly<ImpTarget>) => Promise<ExecStream>,
  ) => Promise<ExecStream>;
}

export function wireSsh(config: SshSettings & { readonly dataDir: string }, wiring: SshWiring) {
  const { imps, recordOpen, recordWakeRefusal, ...gateway } = wiring;

  return createSsh({
    settings: { port: config.sshPort, dataDir: config.dataDir },
    gateway: {
      ...gateway,
      recordWakeRefusal: (call, error) => {
        recordWakeRefusal({ ...call, procedure: 'ssh' }, error);
      },
      backend: {
        openGuest: imps.openGuest,
        openDial: imps.openDial,
        openListener: imps.openListener,
        openAccept: imps.openAccept,
        readImp: imps.readImpRecord,
        openExec: (name, request, feature, who) =>
          recordOpen(
            {
              procedure: 'ssh',
              name,
              actor: who.actor,
              ...(who.caller !== undefined && { caller: who.caller }),
            },
            async (target) => {
              await who.requireAccess();

              return imps.openExec(name, request, feature, { ...target, signal: who.signal });
            },
          ),
      },
    },
  });
}
