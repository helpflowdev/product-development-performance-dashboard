import { getLastSync, readSyncLogEntries, SyncLogEntry } from '@/lib/sheets';
import { parseSprintWindow, resolveScheduledSprint } from '@/lib/scheduled-sync';
import { syncSprintData } from '@/lib/sync-engine';
import { todayInTimezone, toDateString } from '@/lib/date-utils';
import { AUTO_SYNC_AFTER_MIN } from '@/lib/sync-freshness';

/**
 * Sync on open. The 3-hourly GitHub Actions schedule (scheduled-sync.yml) is
 * best-effort: in Dec 2026 GitHub started only 1–2 of its 8 daily runs, so the
 * data was often 9–17 hours old. So when someone opens the dashboard and the
 * current sprint's last sync is AUTO_SYNC_AFTER_MIN or older, the "last synced"
 * notice (SyncNotice) asks for a sync here.
 *
 * The server decides, not the page: runAutoSync re-checks the age before doing
 * anything, and syncSprintData's run lock turns away a second sync while one is
 * running. However many people open the dashboard, the current sprint is never
 * synced more often than every AUTO_SYNC_AFTER_MIN.
 */

function minutesSince(iso: string, now: number): number {
  return (now - Date.parse(iso)) / 60_000;
}

/**
 * The Sync Log entry of the sprint whose dates cover `today` — read from the
 * sprint name, so the notice needs no Asana call. Null when no synced sprint
 * covers today (a new sprint that hasn't been synced yet, or a gap).
 */
export function pickCurrentEntry(entries: SyncLogEntry[], today: Date): SyncLogEntry | null {
  let best: { entry: SyncLogEntry; start: number } | null = null;
  for (const entry of entries) {
    const w = parseSprintWindow(entry.sprint);
    if (!w || w.start > today || today > w.end) continue;
    if (!best || w.start.getTime() > best.start) best = { entry, start: w.start.getTime() };
  }
  return best?.entry ?? null;
}

export interface SyncStatus {
  /** The most recent sync of any sprint. */
  lastSync: SyncLogEntry | null;
  /** The current sprint's last sync, when that sprint has been synced. */
  current: SyncLogEntry | null;
  /** The current sprint looks old (or unsynced): the page should ask for a sync. */
  autoSyncDue: boolean;
}

/** What the "last synced" notice shows, and whether to ask for a sync. Never throws. */
export async function getSyncStatus(now = Date.now()): Promise<SyncStatus> {
  const entries = await readSyncLogEntries();
  // Sync Log unreadable: show nothing, and don't start syncs against a sheet
  // that can't even be read.
  if (!entries) return { lastSync: null, current: null, autoSyncDue: false };

  let lastSync: SyncLogEntry | null = null;
  for (const e of entries) {
    if (!lastSync || Date.parse(e.at) > Date.parse(lastSync.at)) lastSync = e;
  }
  const current = pickCurrentEntry(entries, todayInTimezone());
  const autoSyncDue = !current || minutesSince(current.at, now) >= AUTO_SYNC_AFTER_MIN;
  return { lastSync, current, autoSyncDue };
}

export type AutoSyncResult =
  | { status: 'synced'; sprint: string; totalTasks: number; durationMs: number }
  | { status: 'fresh'; sprint: string; at: string }
  | { status: 'busy'; sprint: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; sprint?: string; error: string };

/**
 * Sync the current sprint if its last sync is AUTO_SYNC_AFTER_MIN or older.
 * Finds the sprint the same way the scheduled sync does (Asana, not the page's
 * guess). Never throws.
 */
export async function runAutoSync(): Promise<AutoSyncResult> {
  const log = (message: string) => console.log(`[auto-sync] ${message}`);
  let sprintName: string | undefined;
  try {
    const today = todayInTimezone();
    const sprint = await resolveScheduledSprint('current', today, log);
    if (!sprint) {
      const reason = `no sprint covers ${toDateString(today)}`;
      log(`Nothing to sync: ${reason}.`);
      return { status: 'skipped', reason };
    }
    sprintName = sprint.name;

    const last = await getLastSync(sprint.name);
    if (last && minutesSince(last.at, Date.now()) < AUTO_SYNC_AFTER_MIN) {
      return { status: 'fresh', sprint: sprint.name, at: last.at };
    }

    log(`Syncing ${sprint.name} (last synced ${last?.at ?? 'never'})`);
    const result = await syncSprintData(sprint.name, log, 'auto');
    if (result.lockBusy) return { status: 'busy', sprint: sprint.name };
    if (!result.success) {
      return { status: 'failed', sprint: sprint.name, error: result.error ?? 'Sync failed' };
    }
    return {
      status: 'synced',
      sprint: sprint.name,
      totalTasks: result.totalTasks,
      durationMs: result.durationMs,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`Error: ${message}`);
    return { status: 'failed', sprint: sprintName, error: message };
  }
}
