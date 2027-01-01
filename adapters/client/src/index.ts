export type {
  ApiCall,
  Changed,
  Checkpoint,
  DetachReason,
  ExecRequirement,
  Identity,
  Image,
  ImageBuildPhase,
  ImageBuildProgress,
  Imp,
  ImpEvent,
  ImpState,
  Scope,
  ColdBoot,
  ColdBootCause,
  InvalidResumeData,
  NoSessionData,
  Operation,
  OperationState,
  OperationStep,
  PreviousGeneration,
  ResumeFrom,
  ResumeResult,
  Session,
  SessionLog,
  SessionLogRead,
  SessionOutput,
  SshKey,
  SystemInfo,
  Token,
} from '@impz/api';

export { ORPCError, isDefinedError, safe } from '@orpc/client';
export { CLIENT_VERSION } from './features/check-server';
export type { CheckServerOptions, ServerCheck } from './features/check-server';
export { createImpClient } from './create-imp-client';
export type { ImpClient, ImpClientOptions } from './create-imp-client';
export type { BuildContext, CreateImageOptions } from './images/run-image-build';
export type { RequireAwakeOptions } from './require-awake';
export { openExecSession } from './exec/open-exec-session';
export { openToolExec } from './exec/open-tool-exec';
export type { ToolExec, ToolExecOptions } from './exec/open-tool-exec';
export { formatValidationIssues } from './connection/format-validation-issues';
export { readErrorStatus } from './connection/read-error-status';
export { UnknownProcedureError } from './connection/unknown-procedure-error';
export { resolveImpdWebSocketUrl } from './connection/resolve-impd-web-socket-url';
export { readWithoutIdleLimit } from './connection/read-without-idle-limit';
export type { NoIdleLimitInit } from './connection/read-without-idle-limit';
export { watchEvents } from './events/watch-events';
export type { EventSource, WatchEventsOptions, WatchReconnect } from './events/watch-events';

export {
  MissingFeatureError,
  collectMissingFeatures as findMissingFeatures,
  readFeatures,
  requireFeatures,
} from './features/require-features';

export type {
  FeatureNeeds,
  FeatureSource,
  ImpdFeature,
  ImpdFeatures,
} from './features/require-features';

export type {
  ExecOutcome,
  ExecSession,
  ExecSessionOptions,
  ExecSocket,
  ExecStarted,
} from './exec/open-exec-session';

export { OperationError } from './operations/operation-error';
export { waitForOperation } from './operations/wait-for-operation';
export type { WaitForOperationOptions } from './operations/wait-for-operation';
export { openForwardTunnel } from './tunnel/open-forward-tunnel';

export type {
  ForwardTunnel,
  ForwardTunnelEnd,
  ForwardTunnelOptions,
} from './tunnel/open-forward-tunnel';

export { openReverseForward } from './tunnel/open-reverse-forward';

export type {
  ReverseForward,
  ReverseForwardEnd,
  ReverseForwardOptions,
  ReverseGuest,
  ReverseListening,
  ReverseRelay,
  ReverseRelayHandlers,
} from './tunnel/open-reverse-forward';

export { ExecError } from './exec/exec-error';
export type { ExecClientErrorCode } from './exec/exec-error';
export { InvalidResumeError } from './exec/invalid-resume-error';
export { InvalidStateError } from './exec/invalid-state-error';
export type { InvalidStateData } from './exec/invalid-state-error';
export { NoSessionError } from './exec/no-session-error';
export { CONSOLE_SHELL, EXEC_REQUIREMENTS, formatImpRef } from '@impz/api';

export type {
  AttachOptions,
  ConsoleOptions,
  ExecExit,
  ExecHandle,
  ExecOptions,
  RunOptions,
  RunResult,
} from './exec/open-exec';
