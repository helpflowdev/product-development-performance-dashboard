/**
 * Sprint Close types — the end-of-sprint task review that decides, per task,
 * whether it stays, moves to another sprint, is carried over to the next sprint,
 * or needs a person to look at it. Rules: src/lib/sprint-close-engine.ts.
 */

import type { AssigneeTaskGroup } from './sprint-summary';

/** A sprint project with its date range (YYYY-MM-DD, team timezone). */
export interface SprintProject {
  gid: string;
  name: string;
  start: string;
  end: string;
}

/**
 * One task of the closing sprint, with every fact the rules look at. Built from
 * live Asana data (src/lib/sprint-close-asana.ts).
 */
export interface CloseTaskFacts {
  gid: string;
  name: string;
  url: string;
  assignee: string;
  completed: boolean;
  dueOn: string | null; // YYYY-MM-DD
  recurring: boolean; // title has (DT) / (WT) / (ST) / (MT)
  isSubtask: boolean;
  /** Section the task sits in within the closing sprint (kept when it moves). */
  sectionName: string | null;
  /** Other sprint projects the task is in right now. */
  otherSprints: SprintProject[];
  /**
   * Signs that work has started. Empty = no progress found. Each entry is a
   * short plain-language reason ("2 comments", "Hrs Actual 1.5", …).
   */
  progress: string[];
  /** Earlier sprints the task was in (current or past membership). */
  earlierSprints: string[];
}

/**
 * What the sprint close does with a task:
 *   completed     — done; stays in the closing sprint, untouched.
 *   move          — removed from the closing sprint and added to `destination`.
 *   carry-over    — added to the next sprint; stays in the closing sprint too.
 *   already-there — unfinished but already in a later sprint; nothing to do.
 *   stays         — a missed recurring instance; stays as incomplete.
 *   review        — the rules can't decide; listed for a person, untouched.
 */
export type CloseAction =
  | 'completed'
  | 'move'
  | 'carry-over'
  | 'already-there'
  | 'stays'
  | 'review';

export interface CloseDecision {
  task: CloseTaskFacts;
  action: CloseAction;
  destination: SprintProject | null; // for move / carry-over
  reason: string;
}

export interface SprintClosePlan {
  sprint: SprintProject;
  nextSprint: SprintProject | null;
  decisions: CloseDecision[];
  counts: Record<CloseAction, number>;
  computedAt: string;
}

/** Outcome of applying one decision. */
export interface CloseApplyResult {
  gid: string;
  name: string;
  url: string;
  assignee: string;
  action: 'move' | 'carry-over';
  from: string;
  to: string;
  result: 'done' | 'skipped' | 'failed';
  detail: string;
}

export interface SprintCloseApplyResponse {
  sprint: string;
  /** false when the time budget ran out — call again to finish (safe to repeat). */
  done: boolean;
  results: CloseApplyResult[];
  counts: { done: number; skipped: number; failed: number; remaining: number };
}

/** Lists the Sprint Summary report adds from the Sprint Close Log. */
export interface SprintCloseReportLists {
  movedTasks: AssigneeTaskGroup[];
  reviewTasks: AssigneeTaskGroup[];
  failedTasks: AssigneeTaskGroup[];
  movedCount: number;
  reviewCount: number;
  failedCount: number;
}
