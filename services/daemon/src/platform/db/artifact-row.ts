import type { Selectable } from 'kysely';
import type { DB } from './db';

export type ArtifactRow = Selectable<DB['artifacts']>;
