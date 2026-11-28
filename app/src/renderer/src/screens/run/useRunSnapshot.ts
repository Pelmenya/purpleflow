import { useCallback, useEffect, useRef, useState } from 'react';
import { bridge } from '../../lib/api';
import { onCoreEvent } from '../../lib/store';

type RunSnapshot = Awaited<ReturnType<NonNullable<typeof bridge.webRun>['readSnapshot']>>;

/** В браузере план, дифф и версия решения меняются только вместе; повторные события сливаются в одно следующее чтение. */
export function useRunSnapshot(runId: string): { snapshot: RunSnapshot | null; reload: () => void } {
  const [current, setCurrent] = useState<{ runId: string; snapshot: RunSnapshot | null }>({ runId, snapshot: null });
  const reloadRef = useRef<(() => void) | null>(null);
  const reload = useCallback(() => reloadRef.current?.(), []);

  useEffect(() => {
    const webRun = bridge.webRun;
    if (!webRun) return;
    let alive = true;
    let reading = false;
    let queued = false;
    setCurrent({ runId, snapshot: null });

    const load = () => {
      if (!alive) return;
      if (reading) {
        queued = true;
        return;
      }
      reading = true;
      void webRun
        .readSnapshot(runId)
        .then((snapshot) => {
          if (alive) setCurrent({ runId, snapshot });
        })
        .catch(() => {
          if (alive) setCurrent({ runId, snapshot: null });
        })
        .finally(() => {
          reading = false;
          if (!queued) return;
          queued = false;
          load();
        });
    };
    reloadRef.current = load;
    load();
    const off = onCoreEvent((event) => {
      if (event.type === 'run.updated' && event.run.id === runId) load();
    });
    return () => {
      alive = false;
      off();
      if (reloadRef.current === load) reloadRef.current = null;
    };
  }, [runId]);

  return { snapshot: current.runId === runId ? current.snapshot : null, reload };
}
