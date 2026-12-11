import {
  CLOSE_LOG_MARKER,
  SprintCloseLogRow,
  appendSprintCloseLog,
  readSprintCloseLog,
} from './sheets';
import { shortSprintName } from './sprint-close-engine';
import { groupByAssignee, resolveAssignee } from './sprint-summary-engine';
import { SprintCloseReportLists } from '@/types/sprint-close';
import { TaskRef } from '@/types/sprint-summary';

/**
 * The Sprint Summary's sprint-close sections — Moved to another sprint, Needs
 * manual review, Failed moves — built from the Sprint Close Log. They come from
 * the log, not the synced rows, because a moved task is no longer in the
 * closing sprint. Each task is listed once, by its latest log entry.
 */

const TASK_ACTIONS = new Set(['move', 'carry-over', 'review']);

/** Pure: build the lists from one sprint's log rows. null when none are task rows. */
export function buildSprintCloseReportLists(
  rows: SprintCloseLogRow[],
): SprintCloseReportLists | null {
  const latest = new Map<string, SprintCloseLogRow>();
  for (const r of rows) {
    if (r.taskGid && TASK_ACTIONS.has(r.action)) latest.set(r.taskGid, r);
  }
  if (latest.size === 0) return null;

  const moved: { assignee: string; ref: TaskRef }[] = [];
  const review: { assignee: string; ref: TaskRef }[] = [];
  const failed: { assignee: string; ref: TaskRef }[] = [];

  for (const r of latest.values()) {
    const assignee = resolveAssignee(r.assignee.trim());
    const title = r.task.trim() || r.link || '(untitled task)';
    if (r.result === 'failed') {
      failed.push({ assignee, ref: { title: `${title} (${r.detail})`, url: r.link } });
    } else if (r.action === 'move' && r.result === 'done') {
      moved.push({ assignee, ref: { title: `${title} → ${shortSprintName(r.to)}`, url: r.link } });
    } else if (r.action === 'review') {
      review.push({ assignee, ref: { title: `${title} (${r.detail})`, url: r.link } });
    }
  }

  return {
    movedTasks: groupByAssignee(moved),
    reviewTasks: groupByAssignee(review),
    failedTasks: groupByAssignee(failed),
    movedCount: moved.length,
    reviewCount: review.length,
    failedCount: failed.length,
  };
}

/**
 * Read the log and build the lists for a sprint. Never throws: the summary must
 * still render (and send) if the log can't be read — it just goes without
 * these sections.
 */
export async function loadSprintCloseReportLists(
  sprintName: string,
): Promise<SprintCloseReportLists | null> {
  try {
    return buildSprintCloseReportLists(await readSprintCloseLog(sprintName));
  } catch (e) {
    console.warn('[sprint-close-report] Could not read the Sprint Close Log:', String(e));
    return null;
  }
}

/**
 * Note in the Sprint Close Log that the Sprint Summary went to Asana, so the
 * scheduled run doesn't post it again. Manual sends record it too; they are
 * never blocked by it (delete the auto-created subtask and send again to redo).
 * Never throws.
 */
export async function recordSummaryPosted(
  sprintName: string,
  run: string,
  taskUrl: string | undefined,
): Promise<void> {
  try {
    await appendSprintCloseLog([
      {
        loggedAt: new Date().toISOString(),
        sprint: sprintName,
        run,
        taskGid: '',
        task: '',
        link: taskUrl ?? '',
        assignee: '',
        action: CLOSE_LOG_MARKER.summaryPosted,
        from: '',
        to: '',
        result: 'done',
        detail: '',
      },
    ]);
  } catch (e) {
    console.warn('[sprint-close-report] Could not record the summary post:', String(e));
  }
}
