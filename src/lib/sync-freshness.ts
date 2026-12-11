/**
 * Shared "last synced" helpers for the burndown line and the app-wide notice
 * (src/components/layout/SyncNotice.tsx). Client-safe: no I/O.
 */

/**
 * Past this, the scheduled sync (every 3 hours, see
 * .github/workflows/scheduled-sync.yml) has missed a run — an hour of slack on
 * top of the normal gap.
 */
export const STALE_AFTER_MIN = 240;

/**
 * Opening the dashboard syncs the current sprint once its data is at least
 * this old (src/lib/auto-sync.ts) — the same 3-hour cadence as the schedule,
 * which GitHub often skips. The server checks this itself, so however many
 * people open the dashboard, it never syncs more often than this.
 */
export const AUTO_SYNC_AFTER_MIN = 180;

/** " (scheduled)" / " (manual)" / " (auto)" after the sync time, or nothing. */
export function triggerLabel(trigger: string): string {
  return trigger === 'scheduled' || trigger === 'manual' || trigger === 'auto'
    ? ` (${trigger})`
    : '';
}

export function formatAge(minutes: number): string {
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / (24 * 60))} days ago`;
}

/** Window event fired after a sync finishes in this tab, so the notice refreshes. */
export const SYNC_DONE_EVENT = 'asana-sync-done';

export function notifySyncDone(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(SYNC_DONE_EVENT));
}
