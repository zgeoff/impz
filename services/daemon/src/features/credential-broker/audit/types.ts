import type { AuditRefusal } from '@impz/api';
import type { openBrokerTables } from './open-broker-tables';

export type BrokerTables = ReturnType<typeof openBrokerTables>;

export interface NewAuditEntry {
  readonly impId: string;

  readonly impName: string;
  readonly secretName: string | null;
  readonly at: Date;
  readonly method: string | null;
  readonly host: string | null;
  readonly path: string | null;
  readonly status: number;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly durationMs: number;
  readonly reason: AuditRefusal | null;

  // why a refused request was refused, beyond its reason; null for none
  readonly detail?: string | null;
}
