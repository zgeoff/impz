// who may call a procedure, and which input fields name the imp
interface NoAccess {
  readonly on: 'none';
}

interface HostAccess {
  readonly on: 'host' | 'image' | 'any';
  readonly scope: 'read' | 'exec' | 'manage';
}

interface ImpAccess {
  readonly on: 'imp';
  readonly scope: 'read' | 'exec' | 'manage';
  readonly fields: readonly string[];

  // the call copies the imp or sends it away
  readonly isCopied?: true;
}

interface GrantAccess {
  readonly on: 'grant';
  readonly scope: 'manage';
  readonly fields: readonly string[];
  readonly secretField: string;
}

export type ProcedureAccess = NoAccess | HostAccess | ImpAccess | GrantAccess;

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
  readonly answersWithin: AnswerLimit;
  readonly whenCallerLeaves: 'goes on' | 'ends';

  // whether the same call twice does no more than once: yes, no, or with a key in the input
  readonly canRepeat: boolean | 'with a key';

  // what a test expects of it for an imp that somebody claims
  readonly onClaimedImp: 'refused' | 'answers' | 'names no imp';
}
