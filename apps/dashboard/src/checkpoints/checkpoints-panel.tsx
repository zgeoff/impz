import { formatImpRef } from '@impz/client';
import type { Checkpoint, Imp } from '@impz/client';
import { waitForChangeEnd } from '@impz/client/internal';
import { formatBytes } from '@impz/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../button/button';
import { ErrorText } from '../error-text/error-text';
import { readText } from '../forms/read-text';
import { formatRelativeTime } from '../imp-details/format-relative-time';
import { WAITS } from '../impd/constants';
import { useImpd } from '../impd/impd';
import { SLOW } from '../impd/live';
import { useRefresh } from '../impd/use-refresh';
import { ForkDialog } from '../imps/fork-dialog';
import { ConfirmDialog } from '../modal/confirm-dialog';
import tableStyles from '../table/table.module.css';
import styles from './checkpoints-panel.module.css';

interface CheckpointsPanelProps {
  readonly imp: Pick<Imp, 'id' | 'name' | 'project' | 'allowedActions'>;
  readonly nowMs: number;
}

type Pending =
  | { readonly kind: 'restore' | 'delete' | 'fork'; readonly checkpoint: Checkpoint }
  | { readonly kind: 'none' };

export function CheckpointsPanel(props: CheckpointsPanelProps) {
  const impd = useImpd();
  const refresh = useRefresh();
  const [pending, setPending] = useState<Pending>({ kind: 'none' });
  const allowed = props.imp.allowedActions ?? [];

  // a call on a checkpoint of an imp asks for the same right as a change of the imp
  const canUpdate = allowed.includes('update');

  const checkpoints = useQuery({
    ...impd.query.checkpoints.list.queryOptions({ input: { name: props.imp.id } }),
    ...SLOW,
  });

  const create = useMutation({
    mutationFn: async (label: string | undefined) => {
      const made = await impd.client.checkpoints.create({
        name: props.imp.id,
        ...(label !== undefined && { label }),
        ...WAITS,
      });

      await waitForChangeEnd(impd.client, made);
    },
    onSettled: refresh,
  });

  const handleDialogChange = (open: boolean): void => {
    if (!open) {
      setPending({ kind: 'none' });
    }
  };

  return (
    <section className={styles['panel']}>
      <h2>Checkpoints</h2>
      {canUpdate && (
        <form
          className={styles['create']}
          onSubmit={(event) => {
            event.preventDefault();

            const form = event.currentTarget;

            create.mutate(readText(new FormData(form), 'label'));
            form.reset();
          }}
        >
          <input name="label" placeholder="label (optional)" maxLength={64} aria-label="Label" />
          <Button type="submit" disabled={create.isPending}>
            {create.isPending ? 'Checkpointing…' : 'Checkpoint now'}
          </Button>
        </form>
      )}
      <ErrorText error={create.error ?? checkpoints.error} />
      {checkpoints.data !== undefined && checkpoints.data.length === 0 && (
        <p className={styles['empty']}>No checkpoints yet.</p>
      )}
      {checkpoints.data !== undefined && checkpoints.data.length > 0 && (
        <table className={tableStyles['table']}>
          <thead>
            <tr>
              <th>Checkpoint</th>
              <th>Taken</th>
              <th>Size</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {checkpoints.data.map((checkpoint) => (
              <tr key={checkpoint.id}>
                <td>{checkpoint.label ?? <code>{checkpoint.id}</code>}</td>
                <td>{formatRelativeTime(checkpoint.createdAt, props.nowMs)}</td>
                <td>
                  {checkpoint.sizeBytes === undefined ? '' : formatBytes(checkpoint.sizeBytes)}
                </td>
                <td className={tableStyles['actions']}>
                  {canUpdate && (
                    <Button
                      onClick={() => {
                        setPending({ kind: 'restore', checkpoint });
                      }}
                    >
                      Restore
                    </Button>
                  )}
                  {allowed.includes('copy') && (
                    <Button
                      onClick={() => {
                        setPending({ kind: 'fork', checkpoint });
                      }}
                    >
                      Fork
                    </Button>
                  )}
                  {canUpdate && (
                    <Button
                      tone="danger"
                      onClick={() => {
                        setPending({ kind: 'delete', checkpoint });
                      }}
                    >
                      Delete
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {pending.kind === 'restore' && (
        <ConfirmDialog
          open
          onOpenChange={handleDialogChange}
          title={`Restore ${formatImpRef(props.imp)}?`}
          description={`The disk goes back to ${formatCheckpoint(pending.checkpoint)}; what changed since is lost.`}
          confirmLabel="Restore"
          onConfirm={async () => {
            const restored = await impd.client.checkpoints.restore({
              name: props.imp.id,
              checkpoint: pending.checkpoint.id,
              ...WAITS,
            });

            await waitForChangeEnd(impd.client, restored);
            await refresh();
          }}
        />
      )}
      {pending.kind === 'delete' && (
        <ConfirmDialog
          open
          onOpenChange={handleDialogChange}
          title="Delete the checkpoint?"
          description={`${formatCheckpoint(pending.checkpoint)} is deleted for good.`}
          confirmLabel="Delete"
          onConfirm={async () => {
            await impd.client.checkpoints.remove({
              name: props.imp.id,
              checkpoint: pending.checkpoint.id,
            });

            await refresh();
          }}
        />
      )}
      {pending.kind === 'fork' && (
        <ForkDialog
          open
          onOpenChange={handleDialogChange}
          source={props.imp}
          checkpoint={pending.checkpoint.id}
        />
      )}
    </section>
  );
}

function formatCheckpoint(checkpoint: Checkpoint): string {
  return checkpoint.label === undefined ? `checkpoint ${checkpoint.id}` : `“${checkpoint.label}”`;
}
