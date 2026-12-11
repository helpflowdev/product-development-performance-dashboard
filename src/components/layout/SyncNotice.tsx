'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { shortSprintName } from '@/lib/sprint-close-engine';
import {
  STALE_AFTER_MIN,
  SYNC_DONE_EVENT,
  formatAge,
  notifySyncDone,
  triggerLabel,
} from '@/lib/sync-freshness';

interface SyncEntry {
  sprint: string;
  at: string; // ISO, UTC
  trigger: string; // "scheduled" | "manual" | "auto"
}

interface SyncStatus {
  lastSync: SyncEntry | null;
  current: SyncEntry | null;
  autoSyncDue: boolean;
}

type AutoState =
  | { kind: 'idle' }
  | { kind: 'syncing' }
  | { kind: 'synced' }
  | { kind: 'busy' }
  | { kind: 'failed'; error: string };

/** Re-check this often while a page stays open, so the age stays honest. */
const REFRESH_MS = 5 * 60 * 1000;
/** After an automatic sync attempt, this tab waits this long before another. */
const AUTO_RETRY_MS = 15 * 60 * 1000;
/** When another sync holds the lock, look again after this long. */
const BUSY_RECHECK_MS = 60 * 1000;
const ATTEMPT_KEY = 'pd-dashboard:auto-sync-attempt';

function lastAttempt(): number {
  try {
    return Number(sessionStorage.getItem(ATTEMPT_KEY)) || 0;
  } catch {
    return 0;
  }
}

function markAttempt(): void {
  try {
    sessionStorage.setItem(ATTEMPT_KEY, String(Date.now()));
  } catch {
    // Private mode etc. — the in-memory guard still stops repeats in this tab.
  }
}

/**
 * App-wide notice: when the Asana data in the sheet was last synced (the
 * current sprint, else the latest of any sprint), shown at the top of every
 * page. Every report here reads the sheet, so an old sync means recent Asana
 * changes aren't in them yet.
 *
 * When the server says the current sprint is 3+ hours old (autoSyncDue), the
 * notice asks /api/auto-sync to sync it, shows that it is syncing, and then
 * offers a reload. The server re-checks the age, so this can't sync more often
 * than the 3-hour cadence. Amber once the data is older than STALE_AFTER_MIN.
 */
export function SyncNotice() {
  const pathname = usePathname();
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [auto, setAuto] = useState<AutoState>({ kind: 'idle' });
  const running = useRef(false);
  const loadRef = useRef<(fresh: boolean) => Promise<void>>(async () => {});

  const autoSync = useCallback(async () => {
    if (running.current || Date.now() - lastAttempt() < AUTO_RETRY_MS) return;
    running.current = true;
    markAttempt();
    setAuto({ kind: 'syncing' });
    try {
      const res = await fetch('/api/auto-sync', { method: 'POST', cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      switch (data.status) {
        case 'synced':
          setAuto({ kind: 'synced' });
          notifySyncDone(); // reloads this notice with the new time
          break;
        case 'busy':
          setAuto({ kind: 'busy' });
          setTimeout(() => {
            setAuto({ kind: 'idle' });
            loadRef.current(true);
          }, BUSY_RECHECK_MS);
          break;
        case 'failed':
          setAuto({ kind: 'failed', error: String(data.error ?? `HTTP ${res.status}`) });
          break;
        default: // fresh (someone else just synced) or skipped (no current sprint)
          setAuto({ kind: 'idle' });
          if (data.status === 'fresh') loadRef.current(true);
      }
    } catch (err) {
      setAuto({ kind: 'failed', error: err instanceof Error ? err.message : String(err) });
    } finally {
      running.current = false;
    }
  }, []);

  const load = useCallback(
    async (fresh: boolean) => {
      try {
        const res = await fetch(`/api/last-sync${fresh ? '?fresh=1' : ''}`, { cache: 'no-store' });
        if (!res.ok) return;
        const data: SyncStatus = await res.json();
        setStatus(data);
        if (data.autoSyncDue) autoSync();
      } catch {
        // Leave the last known value; the notice is informational.
      } finally {
        setLoaded(true);
        setNow(Date.now());
      }
    },
    [autoSync],
  );

  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  // On first load and on every page change. A new page loads its own data, so
  // the "reload to see it" prompt no longer applies.
  useEffect(() => {
    setAuto((prev) => (prev.kind === 'synced' ? { kind: 'idle' } : prev));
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

  const shown = status?.current ?? status?.lastSync ?? null;
  const ageMin = shown
    ? Math.max(0, Math.round((now - new Date(shown.at).getTime()) / 60000))
    : null;

  if (auto.kind === 'syncing') {
    const what = status?.current ? shortSprintName(status.current.sprint) : 'the current sprint';
    const since = ageMin !== null && status?.current ? ` (last synced ${formatAge(ageMin)})` : '';
    return (
      <div className="px-4 py-2 text-xs text-sky-200 bg-sky-500/10 border-b border-sky-500/30">
        <span className="font-medium">Updating Asana data</span> for {what}
        {since}. This takes about 30 seconds.
      </div>
    );
  }

  if (!shown || ageMin === null) {
    return (
      <div className="px-4 py-2 text-xs text-slate-400 border-b border-white/10">
        Last Asana sync: not recorded yet.
      </div>
    );
  }

  const synced = new Date(shown.at);
  const stale = ageMin > STALE_AFTER_MIN;
  const when = synced.toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });

  if (auto.kind === 'synced') {
    return (
      <div className="px-4 py-2 text-xs text-emerald-200 bg-emerald-500/10 border-b border-emerald-500/30">
        <span className="font-medium">Asana data updated:</span> {when}
        {triggerLabel(shown.trigger)} · {shortSprintName(shown.sprint)} · {formatAge(ageMin)}.{' '}
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="underline underline-offset-2 font-medium hover:text-white"
        >
          Reload the page
        </button>{' '}
        to see the latest numbers.
      </div>
    );
  }

  return (
    <div
      className={`px-4 py-2 text-xs border-b ${
        stale || auto.kind === 'failed'
          ? 'text-amber-200 bg-amber-500/10 border-amber-500/30'
          : 'text-slate-300 border-white/10'
      }`}
    >
      <span className="font-medium">Asana data last synced:</span> {when}
      {triggerLabel(shown.trigger)} · {shortSprintName(shown.sprint)} · {formatAge(ageMin)}
      {auto.kind === 'failed'
        ? `. The automatic sync failed (${auto.error}). Run a sync on Update Sprint Data.`
        : auto.kind === 'busy'
          ? '. Another sync is running; this updates when it finishes.'
          : stale
            ? '. Recent Asana changes may be missing. Run a sync on Update Sprint Data.'
            : ''}
    </div>
  );
}
