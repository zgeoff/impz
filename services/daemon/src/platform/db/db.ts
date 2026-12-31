// Written by kysely-codegen from the migrated database: run
// `bun run render:db-schema` after a migration, never edit it by hand.

import type { MoveSendStep, SendOutcome, SendPhase } from "./types";
import type { ApiActor, AuditRefusal, ColdBootCause, GuestArch, ImpKind, ImpState, Scope } from "@impz/api";
import type { ColumnType } from "kysely";

export type Generated<T> = T extends ColumnType<infer S, infer I, infer U>
  ? ColumnType<S, I | undefined, U>
  : ColumnType<T, T | undefined, T>;

export interface Account {
  accessToken: string | null;
  accessTokenExpiresAt: string | null;
  accountId: string;
  createdAt: string;
  id: string;
  idToken: string | null;
  password: string | null;
  providerId: string;
  refreshToken: string | null;
  refreshTokenExpiresAt: string | null;
  scope: string | null;
  updatedAt: string;
  userId: string;
}

export interface ApiAudit {
  actor: ApiActor;
  actor_name: string | null;
  at: number;
  detail: string | null;
  duration_ms: number;
  id: Generated<number>;
  imp_id: string | null;
  imp_name: string | null;
  imp_project: string | null;
  outcome: string;
  procedure: string;
}

export interface ArtifactArrivals {
  id: string;
  stage_key: string;
  storage_key: string;
}

export interface ArtifactHolders {
  artifact_id: string;
  holder: string;
}

export interface Artifacts {
  created_at: number;
  digest: string | null;
  id: string;
  kind: "image" | "template" | "checkpoint" | "sleep" | "boot-template" | "move-disk" | "system-drive" | "checkpoint-history" | "backup" | "watchdog";
  last_used_at: number;
  meta: string | null;
  origin_imp_id: string | null;
  parent_id: string | null;
  part_digests: string | null;
  parts: string;
  seal_deferred: Generated<number>;
  seal_error: string | null;
  seal_failures: Generated<number>;
  seal_retry_at: number | null;
  size_bytes: number;
  source_digest: string | null;
  state: "ready" | "removing";
  storage_key: string;
}

export interface ArtifactTags {
  alias_of: string | null;
  artifact_id: string;
  created_at: number | null;
  name: string;
  ref: string | null;
  scope: string;
}

export interface BackupDiskRevisions {
  imp_id: string;
  revision: Generated<number>;
}

export interface BackupLastSuccess {
  finished_at_ms: number;
  id: Generated<number>;
  snapshot_id: string;
}

export interface BrokerAudit {
  at: number;
  detail: string | null;
  duration_ms: number;
  host: string | null;
  id: Generated<number>;
  imp_id: string;
  imp_labels: string | null;
  imp_name: string;
  imp_owner_iss: string | null;
  imp_owner_sub: string | null;
  imp_project: string | null;
  method: string | null;
  path: string | null;
  reason: AuditRefusal | null;
  request_bytes: number;
  response_bytes: number;
  secret_name: string | null;
  status: number;
}

export interface BrokerTrust {
  certificate: string;
  imp_id: string;
}

export interface CheckpointPins {
  caller: string;
  files_id: string;
  imp_id: string;
}

export interface Checkpoints {
  created_at: number;
  disk_bytes: Generated<number>;
  id: string;
  imp_id: string;
  label: string | null;
  size_bytes: number | null;
}

export interface EgressPolicies {
  allow: string;
  imp_id: string;
  mode: string;
}

export interface EndedSessions {
  expires_at_ms: number;
  id: string;
}

export interface EventLog {
  id: Generated<number>;
  log_id: string;
  pruned_through: number;
}

export interface EventLogOutsideWrites {
  id: Generated<number>;
}

export interface EventPositions {
  id: string;
  position: string;
}

export interface Events {
  at: number;
  kind: string;
  operation_id: string | null;
  payload: string;
  seq: Generated<number>;
  target_id: string | null;
}

export interface Exposures {
  auth: string;
  hash: string | null;
  imp_id: string;
  user: string | null;
}

export interface FileHolds {
  alias_of: string | null;
  artifact_id: string;
  created_at: number | null;
  holder: string;
  label: string | null;
  ref: string | null;
}

export interface Grants {
  filter: string | null;
  imp_id: string;
  repo_pins: string | null;
  scope: string | null;
  secret_generation: Generated<string>;
  secret_name: string;
}

export interface ImageAliases {
  alias: string;
  name: string;
}

export interface ImageFileMetadata {
  arch: GuestArch;
  digest: string;
  files_id: string;
  last_used_at: number;
  received_digest: string | null;
  ref: string;
  source_imp_id: string | null;
}

export interface ImageNames {
  created_at: number;
  name: string;
  ref: string;
}

export interface ImpColdBoots {
  at: number;
  boot_id: string;
  cause: ColdBootCause;
  imp_id: string;
  seq: Generated<number>;
}

export interface ImpLeases {
  created_at: number;
  display: string;
  imp_id: string;
  label: string;
  principal: string;
  until: number | null;
}

export interface ImpLegacyVms {
  imp_id: string;
  pid: number;
}

export interface Imps {
  awake_ms: Generated<number>;
  awake_since: number | null;
  backup: Generated<number>;
  claim_feature: string | null;
  claim_hidden: number | null;
  claim_key: string | null;
  claim_owner_may: string | null;
  claim_refusal: string | null;
  cpu_limit: number | null;
  cpu_weight: Generated<number>;
  created_at: number;
  disk_bytes: Generated<ColumnType<number, number, never>>;
  disk_changed_at_ms: Generated<ColumnType<number, number, never>>;
  disk_grow_pending: Generated<ColumnType<number, number, never>>;
  egress_allow: Generated<string>;
  egress_policy: Generated<string>;
  error: string | null;
  firecracker_version: string | null;
  guest_link: string | null;
  hold_until: number | null;
  host_fault_boot_id: string | null;
  http_port: Generated<number>;
  id: string;
  identity_reset_pending: Generated<number>;
  image_artifact_id: string | null;
  image_digest: Generated<string>;
  image_id: string | null;
  image_name: string | null;
  ip: string;
  jail_uid: number | null;
  kind: Generated<ImpKind>;
  labels: Generated<string>;
  last_active_at: number;
  last_request_at: number | null;
  max_memory_mib: number | null;
  memory_fork_pending: Generated<number>;
  memory_mib: number;
  move_state: string | null;
  move_ticket_id: string | null;
  name: string;
  next_boot_cause: ColdBootCause | null;
  oops_boot_id: string | null;
  oops_hold: Generated<number>;
  owner_iss: string | null;
  owner_sub: string | null;
  project: string | null;
  service_ports: Generated<string>;
  slept_at: number | null;
  slot: number;
  state: ImpState;
  vcpus: number;
  vm_id: string | null;
  wake_count: Generated<number>;
}

export interface MoveHandovers {
  at_ms: number;
  imp_id: string;
  ticket_id: string;
}

export interface MoveLineage {
  id: Generated<number>;
  lineage: string;
}

export interface MoveSendOutcomes {
  at_ms: number;
  outcome: SendOutcome;
  ticket_id: string;
}

export interface MoveSendReads {
  digest: string;
  ticket_id: string;
}

export interface MoveSends {
  created_at: number;
  error: string | null;
  halted: Generated<number>;
  imp_id: string;
  mode: Generated<"files" | "zfs">;
  peer_issuer: string | null;
  peer_url: string | null;
  receipt: string | null;
  step: Generated<MoveSendStep>;
  ticket: string | null;
  total_bytes: number;
  warm: Generated<number>;
}

export interface MoveSendTickets {
  done_at: number | null;
  done_requested_at: number | null;
  expires_at: number;
  id: string;
  imp_id: string;
  imp_name: string;
  imp_project: string | null;
  issued_at: number;
  peer_issuer: string;
  phase: SendPhase;
  secret_sha256: string;
  set_name: string;
}

export interface MoveTickets {
  bytes: number;
  checkpoint_bytes: Generated<number>;
  checkpoints: Generated<number>;
  commit_until: number | null;
  committed_at: number | null;
  disk_bytes: number | null;
  format: Generated<"disk" | "zfs-stream">;
  id: string;
  imp_id: string | null;
  issued_at: number;
  kind: Generated<"stream" | "set">;
  max_checkpoint_disk_bytes: Generated<number>;
  name: string;
  peer_issuer: string | null;
  project: string | null;
  receipt: string | null;
  reissued_from: string | null;
  secret_sha256: string;
  set_secret: string | null;
  slot: number | null;
  stream_by: number;
  stream_bytes: number | null;
  stream_used_at: number | null;
  warm: string | null;
}

export interface NetworkMembers {
  imp_id: string;
  network_id: string;
}

export interface Networks {
  created_at: number;
  id: string;
  name: string;
}

export interface OauthAccessToken {
  authorizationCodeId: string | null;
  clientId: string;
  confirmation: string | null;
  createdAt: string;
  expiresAt: string;
  id: string;
  referenceId: string | null;
  refreshId: string | null;
  requestedUserInfoClaims: string | null;
  resources: string | null;
  revoked: string | null;
  scopes: string;
  sessionId: string | null;
  token: string;
  userId: string | null;
}

export interface OauthClient {
  applicationType: string | null;
  backchannelLogoutSessionRequired: number | null;
  backchannelLogoutUri: string | null;
  clientCredentialsScopes: string | null;
  clientDiscoveryId: string | null;
  clientId: string;
  clientSecret: string | null;
  contacts: string | null;
  createdAt: string | null;
  disabled: number | null;
  dpopBoundAccessTokens: number | null;
  enableEndSession: number | null;
  grantTypes: string | null;
  icon: string | null;
  id: string;
  jwks: string | null;
  jwksUri: string | null;
  metadata: string | null;
  name: string | null;
  policy: string | null;
  postLogoutRedirectUris: string | null;
  redirectUris: string;
  referenceId: string | null;
  requirePKCE: number | null;
  responseTypes: string | null;
  scopes: string | null;
  skipConsent: number | null;
  softwareId: string | null;
  softwareStatement: string | null;
  softwareVersion: string | null;
  subjectType: string | null;
  tokenEndpointAuthMethod: string | null;
  tos: string | null;
  updatedAt: string | null;
  uri: string | null;
  userId: string | null;
}

export interface OauthClientAssertion {
  expiresAt: string;
  id: string;
}

export interface OauthClientResource {
  clientId: string;
  createdAt: string | null;
  id: string;
  metadata: string | null;
  resourceId: string;
}

export interface OauthConsent {
  clientId: string;
  createdAt: string;
  id: string;
  referenceId: string | null;
  requestedUserInfoClaims: string | null;
  resources: string | null;
  scopes: string;
  updatedAt: string;
  userId: string | null;
}

export interface OauthRefreshToken {
  authorizationCodeId: string | null;
  authTime: string | null;
  clientId: string;
  confirmation: string | null;
  createdAt: string;
  expiresAt: string;
  id: string;
  referenceId: string | null;
  requestedUserInfoClaims: string | null;
  resources: string | null;
  revoked: string | null;
  rotatedAt: string | null;
  rotationReplayExpiresAt: string | null;
  rotationReplayResponse: string | null;
  scopes: string;
  sessionId: string | null;
  token: string;
  userId: string;
}

export interface OauthResource {
  accessTokenTtl: number | null;
  allowedScopes: string | null;
  createdAt: string | null;
  customClaims: string | null;
  disabled: number | null;
  dpopBoundAccessTokensRequired: number | null;
  id: string;
  identifier: string;
  metadata: string | null;
  name: string;
  policyVersion: number | null;
  refreshTokenTtl: number | null;
  signingAlgorithm: string | null;
  signingKeyId: string | null;
  updatedAt: string | null;
}

export interface Operations {
  cancel_requested: number;
  created_at: number;
  current_step: string | null;
  ended_at: number | null;
  ending: string | null;
  error_code: string | null;
  error_message: string | null;
  final_step: string | null;
  id: string;
  kind: string;
  params: string;
  parent_id: string | null;
  principal: string;
  result: string | null;
  retry_key: string | null;
  revision: number;
  started_at: number | null;
  state: string;
  target_id: string | null;
}

export interface OperationSteps {
  ended_at: number | null;
  error_code: string | null;
  error_message: string | null;
  name: string;
  operation_id: string;
  position: number;
  started_at: number | null;
  state: string;
  undo_record: string | null;
  undone_at: number | null;
}

export interface OwedFlushes {
  id: string;
  lease_id: string;
  peer_lease_id: string | null;
}

export interface PeerNonces {
  expires_at: number;
  issuer: string;
  nonce: string;
}

export interface PreparedSessions {
  at_ms: number;
  generation: string;
  imp_id: string;
}

export interface ReceiveTickets {
  changed_at_ms: number;
  created_at_ms: number;
  id: string;
  imp_id: string;
  imp_name: string;
  imp_project: string | null;
  left_behind: Generated<string>;
  opened: string | null;
  peer: string;
  phase: "fetching" | "asking" | "here" | "done" | "dropping" | "dropped";
  why: string | null;
}

export interface Reconcilers {
  at: number;
  consecutive_errors: number;
  name: string;
  outcome: string;
  summary: string;
}

export interface SavedServices {
  imp_id: string;
  run: string;
  services: string;
}

export interface SavedSessions {
  imp_id: string;
  run: string;
  sessions: string;
}

export interface SecretFileRemovals {
  created_at: number;
  value_file: string;
}

export interface Secrets {
  created_at: number;
  env: Generated<string>;
  generation: Generated<string>;
  github_app: string | null;
  kind: string;
  name: string;
  oauth: string | null;
  rules: string;
  value_file: Generated<string>;
}

export interface SendTickets {
  changed_at_ms: number;
  created_at_ms: number;
  id: string;
  imp_id: string;
  imp_name: string;
  imp_project: string | null;
  left_behind: Generated<string>;
  move_index: string | null;
  peer: string;
  phase: "preparing" | "offered" | "moved" | "removing" | "removed" | "aborted";
  read_at_ms: number | null;
  rights: string | null;
  sent_by: string | null;
  why: string | null;
}

export interface Session {
  createdAt: string;
  expiresAt: string;
  id: string;
  ipAddress: string | null;
  token: string;
  updatedAt: string;
  userAgent: string | null;
  userId: string;
}

export interface SessionLogFolders {
  folder: string;
  imp_id: string;
  legacy: number;
}

export interface SetIndexes {
  created_at: number;
  digest: string;
  holder: string;
  index_json: string;
  name: string;
}

export interface SlotLeases {
  attachment: string;
  imp_id: string;
  lease_id: string;
  link: string;
  outside_ip: string;
  outside_ip6: string | null;
  slot: Generated<number>;
  state: string;
}

export interface Tokens {
  created_at: number;
  grantable: Generated<string>;
  grants: string | null;
  id: string;
  image_ref_prefix: string | null;
  imps: string | null;
  name: string;
  scope: Scope;
  secret_hash: string;
}

export interface TokenSshKeys {
  comment: string;
  created_at: number;
  fingerprint: string;
  id: string;
  public_key: string;
  token_id: string;
}

export interface TrustedIssuers {
  created_at: number;
  is_grants_kept: Generated<number>;
  issuer: string;
  keys: string;
  kind: string;
  name: string;
  url: string | null;
}

export interface UnsettledAddresses {
  attempt: string;
  former_port: number | null;
  imp_id: string;
  kind: string;
  may_have_sent: Generated<number>;
  service: string;
}

export interface User {
  approvedBy: string | null;
  clientId: string | null;
  createdAt: string;
  email: string;
  emailVerified: number;
  id: string;
  image: string | null;
  lastUsedAt: string | null;
  limits: string | null;
  name: string;
  scopes: string | null;
  updatedAt: string;
}

export interface Verification {
  createdAt: string;
  expiresAt: string;
  id: string;
  identifier: string;
  updatedAt: string;
  value: string;
}

export interface DB {
  account: Account;
  api_audit: ApiAudit;
  artifact_arrivals: ArtifactArrivals;
  artifact_holders: ArtifactHolders;
  artifact_tags: ArtifactTags;
  artifacts: Artifacts;
  backup_disk_revisions: BackupDiskRevisions;
  backup_last_success: BackupLastSuccess;
  broker_audit: BrokerAudit;
  broker_trust: BrokerTrust;
  checkpoint_pins: CheckpointPins;
  checkpoints: Checkpoints;
  egress_policies: EgressPolicies;
  ended_sessions: EndedSessions;
  event_log: EventLog;
  event_log_outside_writes: EventLogOutsideWrites;
  event_positions: EventPositions;
  events: Events;
  exposures: Exposures;
  file_holds: FileHolds;
  grants: Grants;
  image_aliases: ImageAliases;
  image_file_metadata: ImageFileMetadata;
  image_names: ImageNames;
  imp_cold_boots: ImpColdBoots;
  imp_leases: ImpLeases;
  imp_legacy_vms: ImpLegacyVms;
  imps: Imps;
  move_handovers: MoveHandovers;
  move_lineage: MoveLineage;
  move_send_outcomes: MoveSendOutcomes;
  move_send_reads: MoveSendReads;
  move_send_tickets: MoveSendTickets;
  move_sends: MoveSends;
  move_tickets: MoveTickets;
  network_members: NetworkMembers;
  networks: Networks;
  oauthAccessToken: OauthAccessToken;
  oauthClient: OauthClient;
  oauthClientAssertion: OauthClientAssertion;
  oauthClientResource: OauthClientResource;
  oauthConsent: OauthConsent;
  oauthRefreshToken: OauthRefreshToken;
  oauthResource: OauthResource;
  operation_steps: OperationSteps;
  operations: Operations;
  owed_flushes: OwedFlushes;
  peer_nonces: PeerNonces;
  prepared_sessions: PreparedSessions;
  receive_tickets: ReceiveTickets;
  reconcilers: Reconcilers;
  saved_services: SavedServices;
  saved_sessions: SavedSessions;
  secret_file_removals: SecretFileRemovals;
  secrets: Secrets;
  send_tickets: SendTickets;
  session: Session;
  session_log_folders: SessionLogFolders;
  set_indexes: SetIndexes;
  slot_leases: SlotLeases;
  token_ssh_keys: TokenSshKeys;
  tokens: Tokens;
  trusted_issuers: TrustedIssuers;
  unsettled_addresses: UnsettledAddresses;
  user: User;
  verification: Verification;
}
