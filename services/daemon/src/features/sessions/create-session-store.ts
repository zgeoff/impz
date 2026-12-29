import { randomBytes } from 'node:crypto';
import * as z from 'zod';
import type { Transactions } from '../../core/tables/create-transactions';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { OpenTables } from '../../core/tables/tables';
import type { ImpID, Trx } from '../../core/tables/types';
import type { Check } from '../../core/write-imp/ask';
import type { Imp, WritableImp } from '../../core/write-imp/imp';
import type { ImpWriter } from '../../core/write-imp/imp-writer';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { SeenSession } from '../../vm/agent-client/seen-session';
import { SnapshotMetaSchema, encodeSeenSession } from '../../vm/sleep/snapshot-meta';
import { GENERATED_TABLES } from './generated-tables';
import type { Rows } from './generated-tables';

export interface SessionStoreDeps {
  readonly openTables: OpenTables<Rows['perImp']>;
  readonly transact: Transactions['transact'];
  readonly writeImp: ImpWriter['writeImp'];
  readonly readImp: (id: ImpID, trx: Trx) => Promise<Imp | null>;
}

type Folder = Rows['perImp']['session_log_folders'];

interface OpenFolderOptions {
  readonly forStop: true;
}

export function createSessionStore(deps: SessionStoreDeps) {
  const tables = deps.openTables<Rows>(GENERATED_TABLES);

  const readFolder = async (id: ImpID, trx?: Trx) => {
    const [row] = await tables
      .select(trx)
      .from('session_log_folders')
      .where('impID', '=', id)
      .list();

    return row;
  };

  const writeSnapshot = (
    trx: Trx,
    imp: WritableImp,
    sessions: readonly SeenSession[],
    sleepVMID?: string,
  ) =>
    tables.putFor(trx, imp, 'saved_sessions', {
      run: sleepVMID === undefined ? getRun(imp) : JSON.stringify([getRun(imp), sleepVMID]),
      sessions: JSON.stringify(
        sessions.map((entry) => encodeSeenSession({ ...entry, attached: false })),
      ),
    });

  const readLiveImp = async (target: Pick<Imp, 'id' | 'vmID'>, trx: Trx) => {
    const imp = await deps.readImp(target.id, trx);

    return imp?.state === 'running' && imp.vmID === target.vmID ? imp : null;
  };

  const readSnapshot = async (imp: Imp, trx?: Trx, sleepVMID?: string | null) => {
    const [row] = await tables
      .select(trx)
      .from('saved_sessions')
      .where('impID', '=', imp.id)
      .list();

    const saved = row === undefined ? null : readRun(row.run);

    return row !== undefined &&
      saved?.[0] === getRun(imp) &&
      (sleepVMID === undefined || saved[1] === sleepVMID)
      ? SnapshotMetaSchema.shape.sessions.parse(JSON.parse(row.sessions))
      : undefined;
  };

  return {
    readFolder,
    readSnapshot,
    writeSnapshot,
    listFolders: () => tables.select().from('session_log_folders').list(),
    readFolderImp: (id: ImpID, folder: string) =>
      deps.transact(async (trx) => {
        const row = await readFolder(id, trx);

        return row?.folder === folder ? deps.readImp(id, trx) : null;
      }),
    readChecked: <Result>(id: ImpID, check: Check, read: (imp: Imp, trx: Trx) => Promise<Result>) =>
      deps.transact(async (trx) => {
        const imp = await deps.readImp(id, trx);

        if (imp === null || imp.claim?.isHidden === true) {
          return buildRefused('NOT_FOUND', 'The imp no longer exists.');
        }

        const refused = await check(trx, imp);

        return refused ?? read(imp, trx);
      }),
    countSleeping: (id: ImpID, sleep: Pick<ImpRecord, 'wakeCount' | 'sleptAt' | 'sleepVMID'>) =>
      deps.transact(async (trx) => {
        const current = await deps.readImp(id, trx);

        if (
          current?.state !== 'sleeping' ||
          current.wakes !== sleep.wakeCount ||
          current.sleptAtMs !== (sleep.sleptAt?.getTime() ?? null)
        ) {
          return null;
        }

        const snapshot = await readSnapshot(current, trx, sleep.sleepVMID);

        return snapshot?.length ?? null;
      }),
    readLiveFolder: (target: Pick<Imp, 'id' | 'vmID'>) =>
      deps.transact(async (trx) => {
        const imp = await readLiveImp(target, trx);

        return imp === null || imp.claim !== null ? undefined : readFolder(imp.id, trx);
      }),
    openFolder: (target: Pick<Imp, 'id' | 'vmID'>, options?: OpenFolderOptions) =>
      deps.transact(async (trx) => {
        const imp = await readLiveImp(target, trx);

        if (imp === null || (options === undefined && imp.claim !== null)) {
          return null;
        }

        const folder = await readFolder(imp.id, trx);

        if (folder !== undefined) {
          return folder.legacy === 0 || options !== undefined
            ? { ...folder, claimed: imp.claim !== null }
            : null;
        }

        if (imp.claim !== null) {
          return null;
        }

        const proof = await deps.writeImp(trx, { id: imp.id, by: 'impd' }, {});

        if (isRefused(proof)) {
          return proof;
        }

        const row = { folder: randomBytes(16).toString('hex'), legacy: 0 };

        await tables.putFor(trx, proof, 'session_log_folders', row);

        return { impID: imp.id, ...row, claimed: false };
      }),
    finishImport: (row: Folder, folder: string, sessions: readonly SeenSession[] | undefined) =>
      deps.transact(async (trx) => {
        const proof = await deps.writeImp(trx, { id: row.impID, by: 'impd' }, {});

        if (isRefused(proof)) {
          return proof;
        }

        const current = await readFolder(proof.id, trx);

        if (proof.claim !== null || current?.folder !== row.folder || current.legacy === 0) {
          return null;
        }

        if (sessions !== undefined && proof.state === 'sleeping') {
          await writeSnapshot(trx, proof, sessions);
        }

        await tables.putFor(trx, proof, 'session_log_folders', { folder, legacy: 0 });

        return null;
      }),
  };
}

function getRun(imp: Imp): string {
  return `${String(imp.wakes)}/${imp.coldBoots.at(-1)?.bootID ?? ''}`;
}

const CapturedRunSchema = z.tuple([z.string(), z.string()]);

function readRun(value: string): readonly [string, string | undefined] | null {
  if (!value.startsWith('[')) {
    return [value, undefined];
  }

  try {
    const parsed = CapturedRunSchema.safeParse(JSON.parse(value));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
