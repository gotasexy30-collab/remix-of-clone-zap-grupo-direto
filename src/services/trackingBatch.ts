import { supabase } from '@/integrations/supabase/client';

type TrackedRow = { event_name: string; session_id: string; slug: string };
type Entry = { row: TrackedRow; resolve: () => void; reject: (error: unknown) => void };
let queue: Entry[] = [];
let scheduled = false;

// Agrupa somente eventos da mesma execução; não deduplica nem muda sua semântica.
export function insertTrackedEvent(row: TrackedRow): Promise<void> {
  return new Promise((resolve, reject) => {
    queue.push({ row, resolve, reject });
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      const batch = queue;
      queue = [];
      scheduled = false;
      void (async () => {
        try {
          const { error } = await supabase.from('tracked_events').insert(batch.map(entry => entry.row));
          if (error) throw error;
          batch.forEach(entry => entry.resolve());
        } catch (error) { batch.forEach(entry => entry.reject(error)); }
      })();
    });
  });
}
