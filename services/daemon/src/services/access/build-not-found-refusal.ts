import { buildRefused } from '../../core/tables/refused';

export function buildNotFoundRefusal(kind: 'imp' | 'token' | 'ssh-key' | 'secret', name: string) {
  return buildRefused('NOT_FOUND', `${kind} ${name} not found`, { kind, name });
}
