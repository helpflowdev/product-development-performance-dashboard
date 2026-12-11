'use client';

import { useCallback, useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { shortSprintName } from '@/lib/sprint-close-engine';
import { STALE_AFTER_MIN, SYNC_DONE_EVENT, formatAge } from '@/lib/sync-freshness';

interface LatestSync {
  sprint: string;
  at: string; // ISO, UTC
  trigger: string; // "scheduled" | "manual"
}

/** Re-check this often while a page stays open, so the age stays honest. */
const REFRESH_MS = 5 * 60 * 1000;

/**
 * App-wide notice: when the Asana data in the sheet was last synced (any
 * sprint), shown at the top of every page. Every report here reads the sheet,
 * so an old sync means recent Asana changes aren't in them yet. Amber once the
 * scheduled sync has missed a run (same threshold as the burndown).
 */
export function SyncNotice() {
  const pathname = usePathname();
  const [lastSync, setLastSync] = useState<LatestSync | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async (fresh: boolean) => {
    try {
      const res = await fetch(`/api/last-sync${fresh ? '?fresh=1' : ''}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      setLastSync(data.lastSync ?? null);
    } catch {
      // Leave the last known value; the notice is informational.
    } finally {
      setLoaded(true);
      setNow(Date.now());
    }
  }, []);

  // On first load and on every page change.
  useEffect(() => {
    load(false);
  }, [pathname, load]);

  // Periodic refresh, plus right after a sync finishes in this tab.
  useEffect(() => {
    const timer = setInterval(() => load(false), REFRESH_MS);
    const onSync = () => load(true);
    window.addEventListener(SYNC_DONE_EVENT, onSync);
    return () => {
      clearInterval(timer);
      window.removeEventListener(SYNC_DONE_EVENT, onSync);
    };
  }, [load]);

  if (!loaded) return null;

  if (!lastSync) {
    return (
      <div className="px-4 py-2 text-xs text-slate-400 border-b border-white/10">
        Last Asana sync: not recorded yet.
      </div>
    );
  }

  const synced = new Date(lastSync.at);
  const ageMin = Math.max(0, Math.round((now - synced.getTime()) / 60000));
  const stale = ageMin > STALE_AFTER_MIN;
  const when = synced.toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  const how =
    lastSync.trigger === 'scheduled' ? ' (scheduled)' : lastSync.trigger === 'manual' ? ' (manual)' : '';

  return (
    <div
      className={`px-4 py-2 text-xs border-b ${
        stale
          ? 'text-amber-200 bg-amber-500/10 border-amber-500/30'
          : 'text-slate-300 border-white/10'
      }`}
    >
      <span className="font-medium">Asana data last synced:</span> {when}
      {how} · {shortSprintName(lastSync.sprint)} · {formatAge(ageMin)}
      {stale && '. Recent Asana changes may be missing. Run a sync on Update Sprint Data.'}
    </div>
  );
}
