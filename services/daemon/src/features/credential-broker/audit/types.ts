import type { AuditRefusal } from '@impz/api';
import type { AuditedImpFields } from '../types';
import type { openBrokerTables } from './open-broker-tables';

export type BrokerTables = ReturnType<typeof openBrokerTables>;

// the imp of a row, as the row records it
interface AuditedImpRef extends AuditedImpFields {
  readonly id: string | null;
  readonly name: string | null;
}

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
