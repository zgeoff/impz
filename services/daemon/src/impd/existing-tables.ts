import type { CoreTable } from '../core/tables/tables';
import type { DB } from '../platform/db/db';
import type { PART_COLUMNS } from './generated-parts/part-columns';

type ExistingTable = Exclude<Exclude<keyof DB, CoreTable>, keyof typeof PART_COLUMNS>;

const EXISTING: Partial<Record<ExistingTable, true>> = {
  account: true,
  artifact_holders: true,
  artifact_tags: true,
  artifacts: true,
  backup_disk_revisions: true,
  backup_last_success: true,
  broker_audit: true,
  broker_sessions: true,
  checkpoints: true,
  grants: true,
  image_aliases: true,
  image_removals: true,
  images: true,
  imp_legacy_vms: true,
  move_handovers: true,
  move_lineage: true,
  move_send_outcomes: true,
  move_send_reads: true,
  move_send_tickets: true,
  move_sends: true,
  move_tickets: true,
  network_members: true,
  networks: true,
  oauthAccessToken: true,
  oauthClient: true,
  oauthClientAssertion: true,
  oauthClientResource: true,
  oauthConsent: true,
  oauthRefreshToken: true,
  oauthResource: true,
  peer_nonces: true,
  secret_file_removals: true,
  secrets: true,
  session: true,
  set_indexes: true,
  trusted_issuers: true,
  user: true,
  verification: true,
};

export const EXISTING_TABLES = [
  ...Object.keys(EXISTING),
  'upgrade_markers',
  'oauth_passkeys',
  'oauth_enrollment_tokens',
];
