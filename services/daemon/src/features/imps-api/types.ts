import type {
  ImpAttributes,
  ImpKind,
  Imp as ImpView,
  Operation,
  UpdateResult,
  publicParts,
} from '@impz/api';
import type { Clock } from '@zgeoff/std';
import type * as z from 'zod';
import type { ApiPart, Call, HostCall, PartCaller, Sight } from '../../api/types';
import type { Imp } from '../../core/write-imp/imp';

type Procedures = (typeof publicParts)['imps-api']['procedures']['imps'];

type CreateInput = z.output<Procedures['create']['input']>;

type UpdateInput = z.output<Procedures['update']['input']>;

export type Urls = z.output<Procedures['url']['output']>;

export type Explained = z.output<Procedures['explain']['output']>;

// one call on an imp, with the text that its caller named the imp by
export interface ImpAsk {
  readonly call: Pick<Call, 'imp' | 'caller' | 'by'>;
  readonly reference: string;
}

interface ReadAsk {
  readonly call: Pick<Call, 'imp'>;
  readonly reference: string;
}

interface CreatedImp {
  readonly operation: Operation;

  // null once the create's imp is gone
  readonly imp: Pick<ImpAttributes, 'id' | 'name' | 'project'> | null;
}

// An imp at the moment of its read, when `awakeMs` also counts the time since its last wake.
export interface SeenImp extends Omit<Imp, 'coldBoots' | 'isBusy' | 'uses'> {
  readonly kind: ImpKind;
  readonly ip: string;

  // the VM whose memory a sleeping imp has: undefined where only the saved memory can tell, and null
  // for an event that named none
  readonly sleepVMID: string | null | undefined;
}

interface UpdatedImp extends Pick<UpdateResult, 'warning'> {
  readonly imp: SeenImp;
}

// Each command decides on the caller and the imp again once it has the imp's turn.
interface ImpCommands {
  // the imps that the caller may see at the moment of the read
  readonly listImps: (sight: Sight) => Promise<readonly SeenImp[]>;

  // repairs the state of the imp first, from its VM
  readonly readImp: (ask: ReadAsk) => Promise<SeenImp>;

  // the imp as impd last stored it
  readonly readStoredImp: (ask: ImpAsk) => Promise<SeenImp>;
  readonly createImp: (
    input: CreateInput,
    call: Pick<HostCall, 'caller' | 'readCaller'>,
  ) => Promise<CreatedImp>;
  readonly startImp: (ask: ImpAsk) => Promise<SeenImp>;
  readonly wakeImp: (ask: ImpAsk, restartError: boolean | undefined) => Promise<SeenImp>;
  readonly stopImp: (ask: ImpAsk, isForced: boolean) => Promise<SeenImp>;
  readonly sleepImp: (ask: ImpAsk, isForced: boolean) => Promise<SeenImp>;
  readonly updateImp: (ask: ImpAsk, change: UpdateInput) => Promise<UpdatedImp>;
  readonly resizeDisk: (ask: ImpAsk, diskMib: number) => Promise<SeenImp>;
  readonly removeImp: (ask: ImpAsk, id: string | undefined) => Promise<void>;
}

interface MeasuredShares {
  // from each share that answered in time, the fields of each imp, in the order of the imps
  readonly values: readonly (readonly object[])[];

  // the names of the other shares
  readonly missing: readonly string[];
}

export interface BaseViewDeps {
  readonly now: () => number;
  readonly findPort: (slot: number) => number;
  readonly formatLocalURL: (label: string) => string;
  readonly readDiskUsage: (impID: string) => ImpView['diskUsage'];

  // the proxied requests that an imp has open now
  readonly countProxyUses: (impID: string) => number;

  // what the parts of impd measure of these imps now
  readonly readShares: (imps: readonly SeenImp[]) => Promise<MeasuredShares>;
}

export interface URLDeps extends Pick<BaseViewDeps, 'findPort' | 'formatLocalURL'> {
  // null for a label that impd serves no certificate for
  readonly formatHTTPSURL: (label: string) => string | null;

  // null for an imp that is not on the internet
  readonly readPublicURL: (imp: SeenImp) => Promise<string | null>;

  // null for an imp with no name of its own on the tailnet
  readonly readServiceURL: (imp: SeenImp) => string | null;

  // the name that the tailnet has for this host; null on a host that is on none
  readonly readTailnetHost: (() => Promise<string>) | null;
}

export interface ImpViewDeps {
  readonly readBaseViews: (imps: readonly SeenImp[]) => Promise<ImpView[]>;
  readonly readViewImps: (ids: readonly string[]) => Promise<readonly Imp[]>;

  // the work on an imp that failed halfway and waits for an impd that can finish it; null for an
  // imp with none
  readonly findParked: (impID: string) => Explained['parked'];

  // adds the fields of the other parts; null when no part has any
  readonly readFields:
    | ((views: ImpView[], imps: readonly Imp[], caller: PartCaller) => Promise<ImpView[]>)
    | null;
}

export interface ExplainDeps extends Pick<ImpViewDeps, 'findParked'> {
  // the first answer that a part gives
  readonly explainAwake: NonNullable<ApiPart['explainAwake']>;

  // why an imp that sleeps can't wake with its memory; empty for any other imp
  readonly readColdReasons: (imp: Pick<Imp, 'id' | 'state'>) => Promise<readonly string[]>;
}

export interface ImpsAPIDeps extends ImpViewDeps, ExplainDeps {
  readonly commands: ImpCommands;
  readonly urls: URLDeps;
  readonly clock: Pick<Clock, 'now'>;
}
