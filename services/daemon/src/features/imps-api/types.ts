import type {
  ImpAttributes,
  Imp as ImpView,
  Operation,
  UpdateResult,
  publicParts,
} from '@impz/api';
import type { Clock } from '@zgeoff/std';
import type * as z from 'zod';
import type { Call, HostCall, PartCaller, Sight } from '../../api/types';
import type { Imp } from '../../core/write-imp/imp';

type Procedures = (typeof publicParts)['imps-api']['procedures']['imps'];

type CreateInput = z.output<Procedures['create']['input']>;

type UpdateInput = z.output<Procedures['update']['input']>;

type Urls = z.output<Procedures['url']['output']>;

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

// Each command decides on the caller and the imp again once it has the imp's turn.
interface ImpCommands {
  readonly listImps: (sight: Sight) => Promise<ImpView[]>;
  readonly readImp: (ask: ReadAsk) => Promise<ImpView>;
  readonly readUrls: (ask: ImpAsk) => Promise<Urls>;
  readonly createImp: (
    input: CreateInput,
    call: Pick<HostCall, 'caller' | 'readCaller'>,
  ) => Promise<CreatedImp>;
  readonly startImp: (ask: ImpAsk) => Promise<ImpView>;
  readonly wakeImp: (ask: ImpAsk, restartError: boolean | undefined) => Promise<ImpView>;
  readonly stopImp: (ask: ImpAsk, isForced: boolean) => Promise<ImpView>;
  readonly sleepImp: (ask: ImpAsk, isForced: boolean) => Promise<ImpView>;
  readonly updateImp: (ask: ImpAsk, change: UpdateInput) => Promise<UpdateResult>;
  readonly resizeDisk: (ask: ImpAsk, diskMib: number) => Promise<ImpView>;
  readonly removeImp: (ask: ImpAsk, id: string | undefined) => Promise<void>;
}

export interface ImpViewDeps {
  readonly readViewImps: (ids: readonly string[]) => Promise<readonly Imp[]>;

  // adds the fields of the other parts; null when no part has any
  readonly readFields:
    | ((views: ImpView[], imps: readonly Imp[], caller: PartCaller) => Promise<ImpView[]>)
    | null;
}

export interface ImpsAPIDeps extends ImpViewDeps {
  readonly commands: ImpCommands;
  readonly clock: Pick<Clock, 'now'>;
}
