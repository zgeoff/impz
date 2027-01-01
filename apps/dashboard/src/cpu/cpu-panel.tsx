import type { Imp } from '@impz/client';
import { waitForImpChange } from '@impz/client/internal';
import { formatBytes, formatDuration } from '@impz/shared';
import { useMutation } from '@tanstack/react-query';
import { Button } from '../button/button';
import { ErrorText } from '../error-text/error-text';
import { readInteger, readText } from '../forms/read-text';
import { formatCpuUse } from '../imp-details/format-relative-time';
import { useImpd } from '../impd/impd';
import { useRefresh } from '../impd/use-refresh';
import styles from './cpu-panel.module.css';

interface CpuPanelProps {
  readonly imp: Imp;
}

interface CpuChange {
  readonly cpuLimit: number | null;
  readonly cpuWeight: number | undefined;
}

export function CpuPanel(props: CpuPanelProps) {
  const impd = useImpd();
  const refresh = useRefresh();
  const imp = props.imp;
  const limit = imp.cpu?.limit ?? null;
  const weight = imp.cpu?.weight ?? 100;

  const update = useMutation({
    mutationFn: async (change: CpuChange) => {
      const changed = await impd.client.imps.update({
        name: imp.id,
        cpuLimit: change.cpuLimit,
        ...(change.cpuWeight !== undefined && { cpuWeight: change.cpuWeight }),
      });

      return waitForImpChange(impd.client, changed);
    },
    onSettled: refresh,
  });

  return (
    <section className={styles['panel']}>
      <h2>CPU</h2>
      <ResourceDetails imp={imp} />
      {imp.allowedActions?.includes('update') === true && (
        <form
          key={`${String(limit)}-${String(weight)}`}
          className={styles['form']}
          onSubmit={(event) => {
            event.preventDefault();

            const form = new FormData(event.currentTarget);

            const limitText = readText(form, 'limit');

            update.mutate({
              cpuLimit: limitText === undefined ? null : Number(limitText),
              cpuWeight: readInteger(form, 'weight'),
            });
          }}
        >
          <label className={styles['field']}>
            Limit (CPUs)
            <input
              name="limit"
              type="number"
              min="0.1"
              step="any"
              placeholder="none"
              defaultValue={limit ?? ''}
            />
          </label>
          <label className={styles['field']}>
            Weight
            <input name="weight" type="number" min="1" max="10000" defaultValue={weight} />
          </label>
          <Button type="submit" disabled={update.isPending}>
            {update.isPending ? 'Saving…' : 'Save'}
          </Button>
        </form>
      )}
      <ErrorText error={update.error} />
    </section>
  );
}

function ResourceDetails(props: CpuPanelProps) {
  const imp = props.imp;
  const sample = imp.resources?.sample;

  return (
    <dl className={styles['details']}>
      <dt>CPU now</dt>
      <dd>{imp.state === 'running' ? formatCpuUse(imp) : 'not awake'}</dd>
      {sample !== undefined && (
        <>
          <dt>Throttled</dt>
          <dd>{formatDuration(sample.cpuThrottledMs)}</dd>
          <dt>Network</dt>
          <dd>
            {formatBytes(sample.netRxBytes)} in, {formatBytes(sample.netTxBytes)} out
          </dd>
        </>
      )}
      {imp.resources !== undefined && (
        <>
          <dt>Wakes</dt>
          <dd>{imp.resources.wakeCount}</dd>
          <dt>Awake for</dt>
          <dd>{formatDuration(imp.resources.awakeMs)}</dd>
        </>
      )}
    </dl>
  );
}
