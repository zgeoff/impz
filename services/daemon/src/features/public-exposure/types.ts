import type { PublicAuth } from '@impz/api';
import type { Refused } from '../../core/tables/refused';
import type { OpenTables } from '../../core/tables/tables';
import type { ImpID, Log, Trx } from '../../core/tables/types';
import type { Imp } from '../../core/write-imp/imp';
import type { ImpWriter } from '../../core/write-imp/imp-writer';
import type { FoundLabel, ProxyRoute } from '../../services/wake-proxy/types';
import type { Rows } from './generated-tables';

export interface Exposure {
  readonly auth: PublicAuth;

  // null unless the auth is basic
  readonly user: string | null;

  // the sha256 of the credential; null only without auth
  readonly hash: string | null;
}

export interface ImpChange {
  readonly before: Imp | null;
  readonly after: Imp | null;
}

interface PublicPlace {
  // what the DNS records point at
  readonly address: string;

  // the operator publishes them as 443 and 80
  readonly ports: { readonly https: number; readonly http: number };
}

export interface PublicDns {
  readonly setA: (name: string, address: string, owner: string) => Promise<void>;
  readonly listA: (domain: string, owner: string) => Promise<ReadonlyMap<string, string>>;
  readonly removeA: (name: string, owner: string) => Promise<void>;
}

interface PublicListeners {
  readonly readAddresses: () => Promise<readonly string[]>;
  readonly ports: PublicPlace['ports'];
  readonly routing: {
    readonly readRoute: (label: string | null, request: Request) => Promise<ProxyRoute>;
    readonly mayRedirect: (label: string | null) => Promise<boolean>;
    readonly redirectPort: number;
    readonly hint: string;
  };
}

export interface ExposureStoreDeps {
  readonly openTables: OpenTables<Rows['perImp']>;
}

export interface PublicExposureDeps {
  readonly transact: <T>(
    work: (trx: Trx, atMs: number) => Promise<T | Refused>,
  ) => Promise<T | Refused>;
  readonly appendChange: (trx: Trx, id: ImpID, reason: 'exposed') => Promise<void>;
  readonly imps: Pick<ImpWriter, 'writeImp'> & {
    readonly listImps: (which: 'shown') => Promise<readonly Imp[]>;
    readonly followImps: (which: 'shown', listener: (change: ImpChange) => void) => () => void;
    readonly readImp: (id: string) => Promise<Imp | null>;
  };
  readonly findKnownLabel: (label: string) => FoundLabel | null;

  // null: impd serves no HTTPS, and has no names to keep records for
  readonly site: {
    readonly domain: string;
    readonly openListeners: (set: PublicListeners) => { readonly close: () => Promise<void> };
    readonly dns: PublicDns;

    // null: the host has no public address, so no imp is served
    readonly place: PublicPlace | null;
  } | null;
  readonly nowMs: () => number;

  // a new random credential on each call
  readonly mintSecret: () => string;
  readonly log: Log;

  // aborted once impd stops: a pass under way then changes nothing more
  readonly stopping: AbortSignal;
}
