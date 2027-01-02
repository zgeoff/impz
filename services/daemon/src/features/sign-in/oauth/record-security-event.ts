import type { SecurityEvent } from '@zgeoff/mcp-auth';
import type { Log } from '../../../core/tables/types';

export function recordSecurityEvent(log: Log, event: SecurityEvent): void {
  const fields = {
    kind: event.kind,
    outcome: event.outcome,
    reason: event.reason ?? '-',
    path: event.path,
    client: event.client?.name ?? '-',
  };

  const isRefusal = event.outcome === 'rejected' || event.outcome === 'failed';

  if (isRefusal) {
    log.warn('{kind} {outcome} ({reason}) at {path} for {client}', fields);
  } else if (event.reason === undefined) {
    log.info('{kind} {outcome} at {path} for {client}', fields);
  } else {
    log.info('{kind} {outcome} ({reason}) at {path} for {client}', fields);
  }
}
