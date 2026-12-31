import type { AuditRefusal } from '@impz/api';
import type { AuditedImpRef } from '../../../platform/db/list-visible-rows';
import type { openBrokerTables } from './open-broker-tables';

export type BrokerTables = ReturnType<typeof openBrokerTables>;

export interface AuditQuery {
  // null for the rows of every imp
  readonly impID: string | null;
  readonly limit: number;

  // null when the caller may see every row that the query finds
  readonly isVisible: ((imp: AuditedImpRef) => boolean) | null;
}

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
