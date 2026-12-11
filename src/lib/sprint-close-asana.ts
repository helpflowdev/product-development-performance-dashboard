import {
  CloseTaskRaw,
  addTaskToProjectSection,
  fetchAsanaProjects,
  fetchProjectSections,
  fetchSprintTasksForClose,
  fetchSubtasksForClose,
  fetchTaskForClose,
  fetchTaskStoriesForClose,
  findProjectInWorkspace,
  removeTaskFromProject,
} from './asana';
import { toDateString } from './date-utils';
import { parseSprintWindow } from './scheduled-sync';
import {
  CLOSE_LOG_MARKER,
  SprintCloseLogRow,
  appendSprintCloseLog,
} from './sheets';
import {
  buildSprintClosePlan,
  decisionKey,
  isActionable,
  shortSprintName,
} from './sprint-close-engine';
import {
  CloseApplyResult,
  CloseDecision,
  CloseTaskFacts,
  SprintCloseApplyResponse,
  SprintClosePlan,
  SprintProject,
} from '@/types/sprint-close';

/**
 * Sprint Close — Asana side. Reads the closing sprint live from Asana, gathers
 * the facts the rules need (src/lib/sprint-close-engine.ts), and applies the
 * resulting moves. Every action is written to the sheet's Sprint Close Log.
 *
 * Safety when applying, per task:
 *   - Re-read the task first. Skip it if it was completed or left the sprint
 *     since the plan was made.
 *   - Add it to the destination BEFORE removing it from the closing sprint, so
 *     a failure can leave it in two sprints but never in none.
 *   - Never add it to a sprint it is already in (no duplicates).
 *   - Completed tasks and other sprints' tasks are never touched.
 * Re-running is safe: work already done is no longer in the plan.
 */

type LogFn = (message: string) => void;

/** Recurring markers: daily, weekly, sprintly, monthly. (MT) confirmed 2026-12-10. */
const RECURRING = /\((?:DT|WT|ST|MT)\)/i;
const SPRINT_NAME_IN_TEXT = /Sprint #\d{4}\.Q\d\.S\d+[^()]*\(\d{4}-\d{4}\)/g;
const IN_PROGRESS_STATUS = /^(in progress|wip)$/i;

/** Parse a sprint project name into a SprintProject, or null if it isn't one. */
function toSprintProject(gid: string, name: string): SprintProject | null {
  const w = parseSprintWindow(name);
  if (!w) return null;
  return { gid, name: w.name, start: toDateString(w.start), end: toDateString(w.end) };
}

/** Sprint projects in the (dept) Development team, oldest first. */
export async function loadSprintProjects(): Promise<SprintProject[]> {
  const projects = await fetchAsanaProjects();
  const sprints: SprintProject[] = [];
  for (const p of projects) {
    const s = toSprintProject(p.gid, p.name);
    if (s) sprints.push(s);
  }
  return sprints.sort((a, b) => a.start.localeCompare(b.start));
}

/** Run `fn` over `items` with at most `limit` in flight. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function customNumber(raw: CloseTaskRaw, field: string): number {
  const f = raw.custom_fields?.find((c) => c.name === field);
  return typeof f?.number_value === 'number' ? f.number_value : 0;
}

function hasInProgressStatus(raw: CloseTaskRaw): boolean {
  return (raw.custom_fields ?? []).some(
    (c) => c.name === 'Status' && !!c.enum_value && IN_PROGRESS_STATUS.test(c.enum_value.name),
  );
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/**
 * Signs of progress for an unfinished, non-recurring task, plus the earlier
 * sprints it was ever in (from its activity feed). Reads its stories, and its
 * subtasks when it has any. Throws on a failed read — a task whose activity
 * couldn't be read must not be judged "not started".
 */
async function gatherProgress(
  raw: CloseTaskRaw,
  sprint: SprintProject,
): Promise<{ progress: string[]; earlierFromHistory: string[] }> {
  const progress: string[] = [];

  const hrsActual = customNumber(raw, 'Hrs Actual');
  if (hrsActual > 0) progress.push(`Hrs Actual ${hrsActual}`);
  if (hasInProgressStatus(raw)) progress.push('status In progress');

  const stories = await fetchTaskStoriesForClose(raw.gid);
  const comments = stories.filter((s) => s.resource_subtype === 'comment_added').length;
  if (comments > 0) progress.push(plural(comments, 'comment'));

  // Earlier sprints from "added to / removed from Sprint #…" events — catches a
  // task that was moved out of an earlier sprint and so no longer shows there.
  const earlierFromHistory = new Set<string>();
  for (const s of stories) {
    if (s.resource_subtype !== 'added_to_project' && s.resource_subtype !== 'removed_from_project') {
      continue;
    }
    for (const name of s.text?.match(SPRINT_NAME_IN_TEXT) ?? []) {
      const w = parseSprintWindow(name);
      if (w && toDateString(w.start) < sprint.start) earlierFromHistory.add(w.name);
    }
  }

  if ((raw.num_subtasks ?? 0) > 0) {
    const subtasks = await fetchSubtasksForClose(raw.gid);
    const done = subtasks.filter((s) => s.completed).length;
    if (done > 0) progress.push(`${done} of ${subtasks.length} subtasks done`);
    else if (
      subtasks.some((s) =>
        (s.custom_fields ?? []).some((c) => c.name === 'Hrs Actual' && (c.number_value ?? 0) > 0),
      )
    ) {
      progress.push('hours logged on a subtask');
    }
  }

  return { progress, earlierFromHistory: [...earlierFromHistory] };
}

/** Build the facts for one task of the closing sprint. */
async function toFacts(raw: CloseTaskRaw, sprint: SprintProject): Promise<CloseTaskFacts> {
  const memberships = raw.memberships ?? [];
  const sectionName =
    memberships.find((m) => m.project?.gid === sprint.gid)?.section?.name ?? null;

  const otherSprints: SprintProject[] = [];
  const earlier = new Set<string>();
  for (const m of memberships) {
    if (!m.project || m.project.gid === sprint.gid) continue;
    const s = toSprintProject(m.project.gid, m.project.name);
    if (!s) continue;
    otherSprints.push(s);
    if (s.start < sprint.start) earlier.add(s.name);
  }

  const recurring = RECURRING.test(raw.name);
  let progress: string[] = [];
  if (!raw.completed && !recurring) {
    const gathered = await gatherProgress(raw, sprint);
    progress = gathered.progress;
    for (const name of gathered.earlierFromHistory) earlier.add(name);
  }

  return {
    gid: raw.gid,
    name: raw.name,
    url: raw.permalink_url,
    assignee: raw.assignee?.name ?? 'Unassigned',
    completed: raw.completed,
    dueOn: raw.due_on ?? null,
    recurring,
    isSubtask: !!raw.parent,
    sectionName,
    otherSprints,
    progress,
    earlierSprints: [...earlier],
  };
}

/**
 * Read the closing sprint from Asana and decide every task. Read-only.
 * Throws when the sprint can't be found or a read fails.
 */
export async function computeSprintClosePlan(
  sprintName: string,
  log: LogFn = () => {},
): Promise<SprintClosePlan> {
  const sprints = await loadSprintProjects();
  let sprint = sprints.find((s) => s.name === sprintName.trim()) ?? null;
  if (!sprint) {
    // Not in the Development team list — look it up workspace-wide.
    const found = await findProjectInWorkspace(sprintName.trim());
    sprint = found ? toSprintProject(found.gid, found.name) : null;
    if (sprint) sprints.push(sprint);
  }
  if (!sprint) throw new Error(`Sprint project not found in Asana: ${sprintName}`);

  log(`Reading tasks of ${sprint.name}...`);
  const raws = await fetchSprintTasksForClose(sprint.gid);
  log(`${raws.length} tasks. Checking activity on the unfinished ones...`);

  const closing = sprint;
  const facts = await mapLimit(raws, 6, (raw) => toFacts(raw, closing));
  return buildSprintClosePlan(facts, closing, sprints);
}

/** What one apply call should do. */
export interface ApplyOptions {
  /** Label written to the log's Run column. */
  run: string;
  /**
   * Keys (decisionKey) the person approved in the preview. When set, any
   * decision not in it is skipped. Omitted by the scheduled run, which applies
   * what the rules decide at run time.
   */
  approvedKeys?: Set<string>;
  /** Epoch ms after which no new task is started (the server's time limit). */
  deadline: number;
  log?: LogFn;
}

function logRow(
  plan: SprintClosePlan,
  run: string,
  d: CloseDecision,
  action: string,
  result: string,
  detail: string,
  to = '',
): SprintCloseLogRow {
  return {
    loggedAt: new Date().toISOString(),
    sprint: plan.sprint.name,
    run,
    taskGid: d.task.gid,
    task: d.task.name,
    link: d.task.url,
    assignee: d.task.assignee,
    action,
    from: plan.sprint.name,
    to,
    result,
    detail,
  };
}

/**
 * Apply a plan's moves and carry-overs. Stops starting new tasks at
 * `deadline`; the response's `done` is false then, and calling again (with a
 * freshly computed plan) finishes the rest. On the call that finishes, the
 * tasks needing review and an APPLY COMPLETE marker are logged too.
 */
export async function applySprintClosePlan(
  plan: SprintClosePlan,
  opts: ApplyOptions,
): Promise<SprintCloseApplyResponse> {
  const log = opts.log ?? (() => {});
  const closing = plan.sprint;
  const actionable = plan.decisions.filter(isActionable);
  const results: CloseApplyResult[] = [];
  const logRows: SprintCloseLogRow[] = [];
  let remaining = 0;

  // Section lookup per destination, so a task keeps its section name.
  const sectionCache = new Map<string, Promise<Map<string, string>>>();
  function sectionsOf(projectGid: string): Promise<Map<string, string>> {
    let p = sectionCache.get(projectGid);
    if (!p) {
      p = fetchProjectSections(projectGid)
        .then((list) => new Map(list.map((s) => [s.name.trim(), s.gid])))
        .catch(() => new Map<string, string>()); // no section match → default section
      sectionCache.set(projectGid, p);
    }
    return p;
  }

  async function applyOne(d: CloseDecision): Promise<void> {
    if (Date.now() > opts.deadline) {
      remaining++;
      return;
    }
    const dest = d.destination!;
    const action = d.action as 'move' | 'carry-over';
    const base = {
      gid: d.task.gid,
      name: d.task.name,
      url: d.task.url,
      assignee: d.task.assignee,
      action,
      from: closing.name,
      to: dest.name,
    };
    const finish = (result: CloseApplyResult['result'], detail: string) => {
      results.push({ ...base, result, detail });
      logRows.push(logRow(plan, opts.run, d, action, result, detail, dest.name));
    };

    if (opts.approvedKeys && !opts.approvedKeys.has(decisionKey(d))) {
      finish('skipped', 'Changed since the preview, not applied');
      return;
    }

    let current: CloseTaskRaw;
    try {
      current = await fetchTaskForClose(d.task.gid);
    } catch (e) {
      finish('failed', `Couldn't re-read the task: ${String(e).replace('Error: ', '')}`);
      return;
    }
    const inProjects = new Set(
      (current.memberships ?? []).map((m) => m.project?.gid).filter(Boolean),
    );
    if (current.completed) {
      finish('skipped', 'Completed since the plan was made');
      return;
    }
    if (!inProjects.has(closing.gid)) {
      finish('skipped', `No longer in ${shortSprintName(closing.name)}`);
      return;
    }

    if (!inProjects.has(dest.gid)) {
      const sectionGid = d.task.sectionName
        ? (await sectionsOf(dest.gid)).get(d.task.sectionName.trim())
        : undefined;
      const added = await addTaskToProjectSection(d.task.gid, dest.gid, sectionGid);
      if (!added.ok) {
        finish('failed', `Couldn't add to ${shortSprintName(dest.name)}: ${added.error}`);
        return;
      }
    }

    if (action === 'move') {
      const removed = await removeTaskFromProject(d.task.gid, closing.gid);
      if (!removed.ok) {
        finish(
          'failed',
          `Added to ${shortSprintName(dest.name)} but couldn't remove from ${shortSprintName(closing.name)} (it is in both now): ${removed.error}`,
        );
        return;
      }
      finish('done', `Moved to ${shortSprintName(dest.name)}`);
    } else {
      finish('done', `Added to ${shortSprintName(dest.name)}, kept in ${shortSprintName(closing.name)}`);
    }
  }

  log(`Applying ${actionable.length} move(s) and carry-over(s)...`);
  await mapLimit(actionable, 3, applyOne);

  const done = remaining === 0;
  if (done) {
    for (const d of plan.decisions) {
      if (d.action === 'review') logRows.push(logRow(plan, opts.run, d, 'review', 'flagged', d.reason));
    }
    const failed = results.filter((r) => r.result === 'failed').length;
    logRows.push({
      loggedAt: new Date().toISOString(),
      sprint: closing.name,
      run: opts.run,
      taskGid: '',
      task: '',
      link: '',
      assignee: '',
      action: CLOSE_LOG_MARKER.applyComplete,
      from: closing.name,
      to: plan.nextSprint?.name ?? '',
      result: failed > 0 ? 'failed' : 'done',
      detail: `${plan.counts.review} for review; ${failed} failed in the last pass`,
    });
  }

  // The moves already happened in Asana; a log failure must not hide that.
  try {
    await appendSprintCloseLog(logRows);
  } catch (e) {
    log(`Warning: couldn't write the Sprint Close Log: ${String(e)}`);
  }

  const count = (r: CloseApplyResult['result']) => results.filter((x) => x.result === r).length;
  return {
    sprint: closing.name,
    done,
    results,
    counts: { done: count('done'), skipped: count('skipped'), failed: count('failed'), remaining },
  };
}
