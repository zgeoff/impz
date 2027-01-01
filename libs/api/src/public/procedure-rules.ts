// who may call a procedure, and which input fields name the imp
interface NoAccess {
  readonly on: 'none';
}

interface AuditedAccess {
  readonly audit?: false | 'refusals';
}

interface HostAccess extends AuditedAccess {
  readonly on: 'host';
  readonly scope: 'read' | 'exec' | 'manage';
}

interface ImageAccess extends AuditedAccess {
  readonly on: 'image';
  readonly held?: true;
  readonly scope: 'read' | 'exec' | 'manage';
}

interface AnyAccess {
  readonly on: 'any';
  readonly filter?: never;
  readonly scope: 'read' | 'exec' | 'manage';
  readonly audit?: false;
}

interface FilteredListAccess {
  readonly on: 'any';
  readonly scope: 'read' | 'exec';
  readonly filter: 'name';
  readonly audit: false;
}

interface ImpAccess extends AuditedAccess {
  readonly on: 'imp';
  readonly scope: 'read' | 'exec' | 'manage';
  readonly fields: readonly string[];

  // the call copies the imp or sends it away
  readonly isCopied?: true;
}

// A call that makes an imp, in the place that its `project` and `labels` name.
interface CreateAccess extends AuditedAccess {
  readonly on: 'create';
  readonly scope: 'manage';
}

interface GrantAccess {
  readonly audit?: false;
  readonly on: 'grant';
  readonly scope: 'manage';
  readonly fields: readonly string[];
  readonly secretField: string;
}

export type ProcedureAccess =
  | NoAccess
  | HostAccess
  | ImageAccess
  | AnyAccess
  | FilteredListAccess
  | ImpAccess
  | CreateAccess
  | GrantAccess;

interface WithinSeconds {
  readonly seconds: number;
}

interface WithinHours {
  readonly hours: number;
}

// How long a client waits for an answer. It says nothing about the server, which cuts no call that
// waits for an imp, for an operation or for a stream.
export type AnswerLimit = WithinSeconds | WithinHours;

export interface ProcedureRules {
  readonly access: ProcedureAccess;

  // the codes of its own; the generator adds the shared ones
  readonly refusals: readonly string[];

  // It may start or stop an imp. The generator adds the core's codes for that, and those that parts
  // declare for their hook.
  readonly may?: readonly ('start' | 'stop')[];
  readonly answersWithin: AnswerLimit | null;
  readonly whenCallerLeaves: 'goes on' | 'ends';

  // whether the same call twice does no more than once: yes, no, or with a key in the input
  readonly canRepeat: boolean | 'with a key';

  // what a test expects of it for an imp that somebody claims
  readonly onClaimedImp: 'refused' | 'answers' | 'names no imp';
}
