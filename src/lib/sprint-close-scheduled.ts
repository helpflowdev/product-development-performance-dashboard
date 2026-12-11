import { timingSafeEqual } from 'crypto';
import { todayInTimezone, toDateString } from './date-utils';
import { withMidSprintNote } from './mid-sprint';
import { mapRowsToSprintRows } from './row-mapper';
import {
  CLOSE_LOG_MARKER,
  appendSprintCloseLog,
  fetchSheetRows,
  readSprintCloseLog,
} from './sheets';
import {
  applySprintClosePlan,
  computeSprintClosePlan,
  loadSprintProjects,
} from './sprint-close-asana';
import { buildSprintCloseReportLists, recordSummaryPosted } from './sprint-close-report';
import { generateFocusSummary } from './sprint-focus-summary';
import { computeSprintSummary, getNonRecurringTaskTitles } from './sprint-summary-engine';
import { sendSprintSummaryToAsana } from './sprint-summary-asana';
import { SprintProject } from '@/types/sprint-close';

/**
 * Scheduled end-of-sprint run — the day after a sprint ends, 6:17 PM PST
 * (.github/workflows/sprint-close.yml). Two endpoints, called in order with the
 * existing syncs in between, because each request must finish within 60s:
 *
 *   /api/cron/close-sprint?mode=preview|apply
 *       preview — work out the plan and log a PREVIEW line; change nothing.
 *                 Someone then reviews and applies it on the Sprint Close page.
 *       apply   — make the moves (called repeatedly until done: true).
 *   /api/cron/sprint-summary
 *       post the Sprint Summary to Asana, once the close is applied.
 *
 * Which sprint: the one that ended 1–3 days ago (team timezone). The extra two
 * days only let a missed run catch up; the Sprint Close Log's APPLY COMPLETE /
 * SUMMARY POSTED markers stop a sprint being closed or reported twice.
 *
 * Both need "Authorization: Bearer <CRON_SECRET>" when CRON_SECRET is set (like
 * the sync endpoints). Apply additionally needs the SPRINT_CLOSE_PASSCODE in an
 * "x-sprint-close-passcode" header — it moves tasks, so it is never open.
 */

const CATCH_UP_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Stop starting new moves after this long, inside the 60s request limit. */
export const APPLY_BUDGET_MS = 40_000;

/** True when the request carries the CRON_SECRET (or none is configured). */
function cronAuthorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  return !secret || request.headers.get('authorization') === `Bearer ${secret}`;
}

/**
 * Check a passcode against SPRINT_CLOSE_PASSCODE. False when the variable isn't
 * set: applying is off until someone sets it.
 */
export function sprintClosePasscodeOk(provided: string | null | undefined): boolean {
  const expected = process.env.SPRINT_CLOSE_PASSCODE;
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Local-midnight Date for a YYYY-MM-DD string (comparable with todayInTimezone). */
function localDate(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/** The sprint that ended 1–CATCH_UP_DAYS days before `today`, latest first. */
export async function findSprintToClose(today: Date): Promise<SprintProject | null> {
  const sprints = await loadSprintProjects();
  const ended = sprints
    .map((s) => ({ s, days: Math.round((today.getTime() - localDate(s.end).getTime()) / DAY_MS) }))
    .filter(({ days }) => days >= 1 && days <= CATCH_UP_DAYS)
    .sort((a, b) => a.days - b.days);
  return ended[0]?.s ?? null;
}

interface CloseState {
  applied: boolean;
  summaryPosted: boolean;
  previewLogged: boolean;
}

async function readCloseState(sprintName: string): Promise<CloseState> {
  const rows = await readSprintCloseLog(sprintName);
  return {
    applied: rows.some((r) => r.action === CLOSE_LOG_MARKER.applyComplete),
    summaryPosted: rows.some((r) => r.action === CLOSE_LOG_MARKER.summaryPosted),
    previewLogged: rows.some((r) => r.action === CLOSE_LOG_MARKER.preview),
  };
}

function errorText(e: unknown): string {
  return String(e).replace('Error: ', '');
}

/** GET /api/cron/close-sprint */
export async function handleScheduledClose(request: Request): Promise<Response> {
  if (!cronAuthorized(request)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const mode = new URL(request.url).searchParams.get('mode') === 'apply' ? 'apply' : 'preview';
  if (mode === 'apply' && !sprintClosePasscodeOk(request.headers.get('x-sprint-close-passcode'))) {
    return Response.json(
      {
        error: process.env.SPRINT_CLOSE_PASSCODE
          ? 'Wrong or missing sprint close passcode'
          : 'SPRINT_CLOSE_PASSCODE is not set, so applying is off',
      },
      { status: 401 },
    );
  }

  const logs: string[] = [];
  const log = (m: string) => {
    logs.push(m);
    console.log(`[cron:close-sprint] ${m}`);
  };

  try {
    const today = todayInTimezone();
    const sprint = await findSprintToClose(today);
    if (!sprint) {
      return Response.json({
        mode,
        skipped: true,
        reason: `no sprint ended in the ${CATCH_UP_DAYS} days before ${toDateString(today)}`,
      });
    }

    const state = await readCloseState(sprint.name);
    if (state.summaryPosted) {
      return Response.json({ sprint: sprint.name, mode, skipped: true, reason: 'already closed and reported' });
    }
    if (state.applied) {
      return Response.json({
        sprint: sprint.name,
        mode,
        skipped: true,
        reason: 'close already applied',
        readyForSummary: true,
      });
    }

    if (mode === 'preview') {
      if (state.previewLogged) {
        return Response.json({ sprint: sprint.name, mode, skipped: true, reason: 'preview already logged' });
      }
      const plan = await computeSprintClosePlan(sprint.name, log);
      const c = plan.counts;
      await appendSprintCloseLog([
        {
          loggedAt: new Date().toISOString(),
          sprint: sprint.name,
          run: `scheduled ${new Date().toISOString()}`,
          taskGid: '',
          task: '',
          link: '',
          assignee: '',
          action: CLOSE_LOG_MARKER.preview,
          from: sprint.name,
          to: plan.nextSprint?.name ?? '',
          result: '',
          detail: `${c.move} to move, ${c['carry-over']} to carry over, ${c.review} for review (nothing changed; apply it on the Sprint Close page)`,
        },
      ]);
      return Response.json({ sprint: sprint.name, mode, counts: c, readyForSummary: false, logs });
    }

    const started = Date.now();
    const plan = await computeSprintClosePlan(sprint.name, log);
    const result = await applySprintClosePlan(plan, {
      run: `scheduled ${new Date().toISOString()}`,
      deadline: started + APPLY_BUDGET_MS,
      log,
    });
    return Response.json({
      sprint: sprint.name,
      mode,
      done: result.done,
      counts: result.counts,
      readyForSummary: result.done,
      logs,
    });
  } catch (e) {
    log(`Error: ${errorText(e)}`);
    return Response.json({ mode, success: false, error: errorText(e), logs }, { status: 500 });
  }
}

/** GET /api/cron/sprint-summary */
export async function handleScheduledSummary(request: Request): Promise<Response> {
  if (!cronAuthorized(request)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const today = todayInTimezone();
    const sprint = await findSprintToClose(today);
    if (!sprint) {
      return Response.json({ skipped: true, reason: 'no sprint ended in the last few days' });
    }

    const logRows = await readSprintCloseLog(sprint.name);
    if (logRows.some((r) => r.action === CLOSE_LOG_MARKER.summaryPosted)) {
      return Response.json({ sprint: sprint.name, skipped: true, reason: 'summary already posted' });
    }
    if (!logRows.some((r) => r.action === CLOSE_LOG_MARKER.applyComplete)) {
      return Response.json({ sprint: sprint.name, skipped: true, reason: 'sprint close not applied yet' });
    }

    // Fresh rows: the syncs that ran just before this updated the sheet.
    const sprintRows = mapRowsToSprintRows(await fetchSheetRows({ fresh: true }));
    const summary = computeSprintSummary(sprintRows, sprint.name);
    const focus = await generateFocusSummary(
      sprint.name,
      getNonRecurringTaskTitles(sprintRows, sprint.name),
    );
    // Posted as the AI wrote it (agreed: no edit step on the scheduled run).
    summary.focusSummary = withMidSprintNote(
      focus.summary,
      summary.midSprintCount,
      summary.midSprintCompletedCount,
    );
    summary.sprintClose = buildSprintCloseReportLists(logRows);

    const result = await sendSprintSummaryToAsana(summary);
    if (result.success) {
      await recordSummaryPosted(sprint.name, `scheduled ${new Date().toISOString()}`, result.taskUrl);
    }
    return Response.json(
      { ...result, focusSummaryError: focus.error },
      { status: result.success ? 200 : 502 },
    );
  } catch (e) {
    return Response.json({ success: false, error: errorText(e) }, { status: 500 });
  }
}
