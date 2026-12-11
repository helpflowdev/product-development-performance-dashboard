import {
  CloseAction,
  CloseDecision,
  CloseTaskFacts,
  SprintClosePlan,
  SprintProject,
} from '@/types/sprint-close';

/**
 * Sprint Close rules — decides what happens to each task when a sprint ends.
 * Pure (no I/O): src/lib/sprint-close-asana.ts gathers the facts and applies
 * the result.
 *
 * From the Use Case "Automate End-of-Sprint Reporting and Task Management"
 * (Asana 1221121152274898), checked in this order:
 *   1. Completed                → stays in the sprint (counted in the report).
 *   2. Recurring (DT/WT/ST/MT)  → each open instance MOVES to the sprint whose
 *                                 dates include its due date. An instance due
 *                                 inside the closing sprint was missed: it stays
 *                                 as incomplete. No due date → review.
 *   3. Already in a later sprint → nothing to do (never added twice).
 *   4. Progress, or was in an earlier sprint → CARRY OVER: added to the next
 *                                 sprint, kept in this one.
 *   5. No progress, due after the sprint end → MOVE to the sprint covering the
 *                                 due date.
 *   6. Anything else (no due date, not started but due within the sprint, no
 *      sprint covers the due date) → REVIEW: listed, left untouched.
 *
 * When unsure the rules lean to carry-over, which keeps the task in both
 * sprints, rather than a move, which takes it out of this one.
 */

const ACTIONS: CloseAction[] = [
  'completed',
  'move',
  'carry-over',
  'already-there',
  'stays',
  'review',
];

/** "Sprint #2026.Q4.S6 (1217-1230)" → "Q4.S6" for short reasons. */
export function shortSprintName(name: string): string {
  const m = name.match(/\.(Q\d\.S\d+)/);
  return m ? m[1] : name;
}

/** "2026-12-18" → "12/18". */
function shortDate(isoDate: string): string {
  const [, m, d] = isoDate.split('-');
  return `${m}/${d}`;
}

/** Sort key for "Sprint #2026.Q4.S3 …" names (later sprints sort higher). */
function sprintOrder(name: string): number {
  const m = name.match(/#(\d{4})\.Q(\d)\.S(\d+)/);
  return m ? Number(m[1]) * 1000 + Number(m[2]) * 100 + Number(m[3]) : 0;
}

/** "was in Q4.S4" / "was in Q4.S4 and 3 earlier sprints". */
function describeEarlier(names: string[]): string {
  const sorted = [...names].sort((a, b) => sprintOrder(b) - sprintOrder(a));
  const latest = shortSprintName(sorted[0]);
  const more = sorted.length - 1;
  if (more === 0) return `was in ${latest}`;
  return `was in ${latest} and ${more} earlier sprint${more === 1 ? '' : 's'}`;
}

/** The sprint that starts first after `sprint` ends, or null. */
export function resolveNextSprint(
  sprint: SprintProject,
  sprints: SprintProject[],
): SprintProject | null {
  let next: SprintProject | null = null;
  for (const s of sprints) {
    if (s.gid === sprint.gid || s.start <= sprint.end) continue;
    if (next === null || s.start < next.start) next = s;
  }
  return next;
}

type Covering =
  | { kind: 'one'; sprint: SprintProject }
  | { kind: 'none' }
  | { kind: 'many'; names: string[] };

/** The sprint whose date range includes `date` (other than the closing one). */
function sprintCovering(
  date: string,
  sprints: SprintProject[],
  closing: SprintProject,
): Covering {
  const hits = sprints.filter(
    (s) => s.gid !== closing.gid && s.start <= date && date <= s.end,
  );
  if (hits.length === 1) return { kind: 'one', sprint: hits[0] };
  if (hits.length === 0) return { kind: 'none' };
  return { kind: 'many', names: hits.map((s) => shortSprintName(s.name)) };
}

function decision(
  task: CloseTaskFacts,
  action: CloseAction,
  reason: string,
  destination: SprintProject | null = null,
): CloseDecision {
  return { task, action, destination, reason };
}

/** Decide one task. See the rule order at the top of this file. */
export function decideTask(
  task: CloseTaskFacts,
  sprint: SprintProject,
  nextSprint: SprintProject | null,
  sprints: SprintProject[],
): CloseDecision {
  // 1. Completed tasks stay where they are.
  if (task.completed) return decision(task, 'completed', 'Completed');

  // 2. Recurring tasks follow their due date.
  if (task.recurring) {
    if (!task.dueOn) return decision(task, 'review', 'Recurring task with no due date');
    if (task.dueOn <= sprint.end) {
      return decision(
        task,
        'stays',
        `Missed recurring instance (due ${shortDate(task.dueOn)}), stays as incomplete`,
      );
    }
    const cover = sprintCovering(task.dueOn, sprints, sprint);
    if (cover.kind === 'one') {
      return decision(
        task,
        'move',
        `Recurring, due ${shortDate(task.dueOn)}`,
        cover.sprint,
      );
    }
    return decision(
      task,
      'review',
      cover.kind === 'none'
        ? `Recurring, due ${shortDate(task.dueOn)}: no sprint covers that date yet`
        : `Recurring, due ${shortDate(task.dueOn)}: more than one sprint covers that date (${cover.names.join(', ')})`,
    );
  }

  // 3. Already in a later sprint — nothing to add.
  const later = task.otherSprints.filter((s) => s.start > sprint.end);
  if (later.length > 0) {
    return decision(
      task,
      'already-there',
      `Already in ${later.map((s) => shortSprintName(s.name)).join(', ')}`,
    );
  }

  // 4. Started, or carried before → carry over to the next sprint.
  const signs = [...task.progress];
  if (task.earlierSprints.length > 0) signs.push(describeEarlier(task.earlierSprints));
  if (signs.length > 0) {
    if (!nextSprint) {
      return decision(
        task,
        'review',
        `Has progress (${signs.join('; ')}) but the next sprint wasn't found`,
      );
    }
    return decision(task, 'carry-over', `Has progress: ${signs.join('; ')}`, nextSprint);
  }

  // 5–6. Not started.
  if (!task.dueOn) return decision(task, 'review', 'Not started and has no due date');
  if (task.dueOn <= sprint.end) {
    return decision(
      task,
      'review',
      `Not started, due ${shortDate(task.dueOn)} (not after the sprint end)`,
    );
  }
  const cover = sprintCovering(task.dueOn, sprints, sprint);
  if (cover.kind === 'one') {
    return decision(
      task,
      'move',
      `Not started, due ${shortDate(task.dueOn)}`,
      cover.sprint,
    );
  }
  return decision(
    task,
    'review',
    cover.kind === 'none'
      ? `Not started, due ${shortDate(task.dueOn)}: no sprint covers that date yet`
      : `Not started, due ${shortDate(task.dueOn)}: more than one sprint covers that date (${cover.names.join(', ')})`,
  );
}

/** Decide every task of the closing sprint. */
export function buildSprintClosePlan(
  tasks: CloseTaskFacts[],
  sprint: SprintProject,
  sprints: SprintProject[],
): SprintClosePlan {
  const nextSprint = resolveNextSprint(sprint, sprints);
  const decisions = tasks.map((t) => decideTask(t, sprint, nextSprint, sprints));

  const counts = Object.fromEntries(ACTIONS.map((a) => [a, 0])) as Record<
    CloseAction,
    number
  >;
  for (const d of decisions) counts[d.action]++;

  return {
    sprint,
    nextSprint,
    decisions,
    counts,
    computedAt: new Date().toISOString(),
  };
}

/** Decisions that change Asana (the ones Apply acts on). */
export function isActionable(d: CloseDecision): boolean {
  return d.action === 'move' || d.action === 'carry-over';
}

/**
 * Identifies a decision for approval: Apply only acts on a task whose action
 * and destination are the same as in the preview the person approved.
 */
export function decisionKey(d: CloseDecision): string {
  return `${d.task.gid}:${d.action}:${d.destination?.gid ?? ''}`;
}
