'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Card } from '@/components/ui/Card';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import { decisionKey, isActionable, shortSprintName } from '@/lib/sprint-close-engine';
import { notifySyncDone } from '@/lib/sync-freshness';
import { SprintMeta } from '@/types/sprint';
import {
  CloseAction,
  CloseApplyResult,
  CloseDecision,
  SprintCloseApplyResponse,
  SprintClosePlan,
} from '@/types/sprint-close';

/**
 * Sprint Close — end-of-sprint task review (Use Case "Automate End-of-Sprint
 * Reporting and Task Management"). Preview what the rules would do, apply it
 * with the passcode, sync both sprints, then send the Sprint Summary.
 * The same run happens on its own the day after a sprint ends at 6:17 PM PST.
 */

const GROUPS: Array<{ action: CloseAction; title: string; note: string; accent: string }> = [
  {
    action: 'move',
    title: 'Move to another sprint',
    note: 'Removed from this sprint and added to the sprint shown.',
    accent: 'text-cyan-400',
  },
  {
    action: 'carry-over',
    title: 'Carry over to the next sprint',
    note: 'Added to the next sprint and kept in this one.',
    accent: 'text-amber-400',
  },
  {
    action: 'review',
    title: 'Needs manual review',
    note: 'Left as is. Listed in the Sprint Summary for someone to check.',
    accent: 'text-rose-400',
  },
  {
    action: 'stays',
    title: 'Stays: missed recurring instances',
    note: 'Due inside this sprint and not done. Left as incomplete.',
    accent: 'text-slate-300',
  },
  {
    action: 'already-there',
    title: 'Already in a later sprint',
    note: 'Nothing to do.',
    accent: 'text-slate-300',
  },
];

const MAX_APPLY_CALLS = 6;

/** Today's date (YYYY-MM-DD) in the team's timezone (PST, UTC-8). */
function teamToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Etc/GMT+8' }).format(new Date());
}

function shortDate(iso: string | null): string {
  if (!iso) return '—';
  const [, m, d] = iso.split('-');
  return `${m}/${d}`;
}

/** Run the existing sync for one sprint and wait for its final event. */
async function syncSprint(sprintName: string): Promise<string | null> {
  const res = await fetch('/api/sync-sprint', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sprintName }),
  });
  const text = await res.text(); // the stream closes when the sync ends
  if (!res.ok) return text.slice(0, 200) || `HTTP ${res.status}`;
  const errorEvent = text.match(/event: error\ndata: (.*)\n/);
  if (errorEvent) {
    try {
      return JSON.parse(errorEvent[1]).error ?? 'Sync failed';
    } catch {
      return 'Sync failed';
    }
  }
  return text.includes('event: done') ? null : 'Sync ended without a result';
}

function DecisionTable({ decisions }: { decisions: CloseDecision[] }) {
  return (
    <div className="list-scroll mt-3 max-h-80 overflow-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-slate-400 border-b border-white/10">
            <th className="py-2 pr-3 font-medium">Task</th>
            <th className="py-2 pr-3 font-medium">Assignee</th>
            <th className="py-2 pr-3 font-medium">Due</th>
            <th className="py-2 pr-3 font-medium">To</th>
            <th className="py-2 font-medium">Why</th>
          </tr>
        </thead>
        <tbody>
          {decisions.map((d) => (
            <tr key={d.task.gid} className="border-b border-white/5 last:border-b-0 align-top">
              <td className="py-1.5 pr-3">
                <a
                  href={d.task.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-cyan-300 hover:text-cyan-200 hover:underline"
                >
                  {d.task.name}
                </a>
              </td>
              <td className="py-1.5 pr-3 text-slate-300 whitespace-nowrap">{d.task.assignee}</td>
              <td className="py-1.5 pr-3 text-slate-300">{shortDate(d.task.dueOn)}</td>
              <td className="py-1.5 pr-3 text-slate-300 whitespace-nowrap">
                {d.destination ? shortSprintName(d.destination.name) : '—'}
              </td>
              <td className="py-1.5 text-slate-400">{d.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DecisionGroup({
  title,
  note,
  accent,
  decisions,
}: {
  title: string;
  note: string;
  accent: string;
  decisions: CloseDecision[];
}) {
  const [open, setOpen] = useState(decisions.length > 0 && decisions.length <= 40);
  return (
    <Card>
      <button
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between text-left"
      >
        <span className="font-semibold text-white">
          {title} <span className={accent}>({decisions.length})</span>
        </span>
        <span className="text-xs text-slate-400">{open ? 'Hide' : 'Show'}</span>
      </button>
      <p className="mt-1 text-xs text-slate-500">{note}</p>
      {open &&
        (decisions.length === 0 ? (
          <p className="mt-3 text-sm text-slate-500">None.</p>
        ) : (
          <DecisionTable decisions={decisions} />
        ))}
    </Card>
  );
}

function ResultTable({ results }: { results: CloseApplyResult[] }) {
  const color = { done: 'text-emerald-400', skipped: 'text-slate-400', failed: 'text-red-400' };
  return (
    <div className="list-scroll mt-3 max-h-80 overflow-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-slate-400 border-b border-white/10">
            <th className="py-2 pr-3 font-medium">Result</th>
            <th className="py-2 pr-3 font-medium">Task</th>
            <th className="py-2 font-medium">Detail</th>
          </tr>
        </thead>
        <tbody>
          {results.map((r, i) => (
            <tr key={`${r.gid}-${i}`} className="border-b border-white/5 last:border-b-0 align-top">
              <td className={`py-1.5 pr-3 font-medium ${color[r.result]}`}>{r.result}</td>
              <td className="py-1.5 pr-3">
                <a
                  href={r.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-cyan-300 hover:text-cyan-200 hover:underline"
                >
                  {r.name}
                </a>
              </td>
              <td className="py-1.5 text-slate-400">{r.detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function SprintClosePage() {
  const [sprints, setSprints] = useState<SprintMeta[]>([]);
  const [sprintId, setSprintId] = useState('');

  const [plan, setPlan] = useState<SprintClosePlan | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [confirming, setConfirming] = useState(false);
  const [passcode, setPasscode] = useState('');
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [results, setResults] = useState<CloseApplyResult[] | null>(null);
  const [applyDone, setApplyDone] = useState(false);

  const [syncStatus, setSyncStatus] = useState<Record<string, string>>({});
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    fetch('/api/sprints')
      .then((res) => res.json())
      .then((data) => {
        const list: SprintMeta[] = data.sprints || [];
        setSprints(list);
        // Default: the most recent sprint that has already ended.
        const today = teamToday();
        const ended = list.find((s) => s.endDate < today);
        setSprintId((ended ?? list[0])?.id ?? '');
      })
      .catch((err) => console.error('Failed to load sprints:', err));
  }, []);

  const actionable = useMemo(() => plan?.decisions.filter(isActionable) ?? [], [plan]);

  function reset() {
    setPlan(null);
    setPreviewError(null);
    setConfirming(false);
    setResults(null);
    setApplyDone(false);
    setApplyError(null);
    setSyncStatus({});
  }

  async function handlePreview() {
    reset();
    setPreviewing(true);
    try {
      const res = await fetch('/api/sprint-close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sprintId, mode: 'preview' }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setPlan(data);
    } catch (err) {
      setPreviewError(String(err).replace('Error: ', ''));
    } finally {
      setPreviewing(false);
    }
  }

  async function handleApply() {
    if (!plan) return;
    setApplying(true);
    setApplyError(null);
    const approvedKeys = actionable.map(decisionKey);
    const all: CloseApplyResult[] = [];
    try {
      // Each call stops before the server's time limit; repeat until done.
      for (let call = 0; call < MAX_APPLY_CALLS; call++) {
        const res = await fetch('/api/sprint-close', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sprintId: plan.sprint.name, mode: 'apply', passcode, approvedKeys }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        const r = data as SprintCloseApplyResponse;
        all.push(...r.results);
        setResults([...all]);
        if (r.done) {
          setApplyDone(true);
          break;
        }
      }
      setConfirming(false);
    } catch (err) {
      setApplyError(String(err).replace('Error: ', ''));
      if (all.length > 0) setResults([...all]);
    } finally {
      setApplying(false);
    }
  }

  async function handleSync() {
    if (!plan) return;
    setSyncing(true);
    const names = [plan.sprint.name, plan.nextSprint?.name].filter(Boolean) as string[];
    for (const name of names) {
      setSyncStatus((s) => ({ ...s, [name]: 'Syncing...' }));
      try {
        const error = await syncSprint(name);
        setSyncStatus((s) => ({ ...s, [name]: error ? `Failed: ${error}` : 'Synced ✓' }));
      } catch (err) {
        setSyncStatus((s) => ({ ...s, [name]: `Failed: ${String(err)}` }));
      }
    }
    setSyncing(false);
    notifySyncDone(); // refresh the "last synced" notice
  }

  const counts = plan?.counts;
  const resultCounts = results
    ? {
        done: results.filter((r) => r.result === 'done').length,
        skipped: results.filter((r) => r.result === 'skipped').length,
        failed: results.filter((r) => r.result === 'failed').length,
      }
    : null;

  return (
    <div className="min-h-screen">
      <div className="max-w-6xl mx-auto px-4 py-8 space-y-4">
        <div>
          <h1 className="text-xl font-bold text-white">Sprint Close</h1>
          <p className="mt-1 text-sm text-slate-400">
            Sorts a finished sprint&apos;s tasks: moves recurring and not-started tasks to the
            sprint of their due date, carries started work over to the next sprint, and lists
            what needs a person. Runs on its own the day after a sprint ends at 6:17 PM PST. Use
            this page to check it first or to run it by hand.
          </p>
        </div>

        {/* 1. Choose + preview */}
        <Card>
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[320px] flex-1">
              <SelectDropdown
                label="Sprint to close"
                options={sprints.map((s) => ({ value: s.id, label: s.id }))}
                value={sprintId}
                onChange={(v) => {
                  setSprintId(v);
                  reset();
                }}
                disabled={previewing || applying}
              />
            </div>
            <button
              onClick={handlePreview}
              disabled={!sprintId || previewing || applying}
              className="neon-btn px-5 py-2.5 rounded-lg font-semibold text-white disabled:opacity-50 disabled:cursor-not-allowed text-sm"
            >
              {previewing ? 'Reading Asana...' : 'Preview (changes nothing)'}
            </button>
          </div>
          {previewing && (
            <p className="mt-3 text-xs text-slate-400">
              Reading every task and the activity of unfinished ones. This can take up to a minute.
            </p>
          )}
          {previewError && <p className="mt-3 text-sm text-red-400">{previewError}</p>}
        </Card>

        {plan && counts && (
          <>
            <Card>
              <p className="text-sm text-slate-300">
                <span className="text-white font-medium">{plan.sprint.name}</span> →
                next sprint{' '}
                <span className="text-white font-medium">
                  {plan.nextSprint ? plan.nextSprint.name : 'not found'}
                </span>
              </p>
              <p className="mt-2 text-sm text-slate-400">
                {counts.completed} completed (stay) · {counts.move} to move ·{' '}
                {counts['carry-over']} to carry over · {counts.review} for review ·{' '}
                {counts.stays} missed recurring · {counts['already-there']} already in a later
                sprint
              </p>
              {!plan.nextSprint && (
                <p className="mt-2 text-sm text-amber-300">
                  The next sprint wasn&apos;t found in the Development team, so started tasks go
                  to review instead of being carried over.
                </p>
              )}
            </Card>

            {GROUPS.map((g) => (
              <DecisionGroup
                key={g.action}
                title={g.title}
                note={g.note}
                accent={g.accent}
                decisions={plan.decisions.filter((d) => d.action === g.action)}
              />
            ))}

            {/* 2. Apply */}
            {!applyDone && (
              <Card>
                <h3 className="font-semibold text-white">Apply in Asana</h3>
                <p className="mt-1 text-sm text-slate-400">
                  Moves {counts.move} and carries over {counts['carry-over']} task(s). Each task is
                  checked again first; anything that changed since this preview is skipped. Every
                  action is written to the Sprint Close Log tab.
                </p>
                {actionable.length === 0 ? (
                  <p className="mt-3 text-sm text-slate-400">
                    Nothing to move.{' '}
                    {counts.review > 0 && 'Apply still records the review list for the report.'}
                  </p>
                ) : null}
                {!confirming ? (
                  <button
                    onClick={() => setConfirming(true)}
                    className="mt-3 neon-btn px-5 py-2 rounded-lg font-semibold text-white text-sm"
                  >
                    Apply…
                  </button>
                ) : (
                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    <input
                      type="password"
                      value={passcode}
                      onChange={(e) => setPasscode(e.target.value)}
                      placeholder="Sprint close passcode"
                      className="glass-input px-3 py-2 rounded-lg text-sm text-slate-100 border border-white/20 focus:border-cyan-400/50 focus:outline-none"
                    />
                    <button
                      onClick={() => setConfirming(false)}
                      disabled={applying}
                      className="px-4 py-2 rounded-lg border border-white/20 text-slate-300 hover:bg-white/10 text-sm font-medium"
                    >
                      Cancel
                    </button>
                    <button
                      onClick={handleApply}
                      disabled={!passcode || applying}
                      className="neon-btn px-5 py-2 rounded-lg font-semibold text-white disabled:opacity-50 disabled:cursor-not-allowed text-sm"
                    >
                      {applying ? 'Applying...' : 'Confirm & apply'}
                    </button>
                  </div>
                )}
                {applyError && <p className="mt-3 text-sm text-red-400">{applyError}</p>}
              </Card>
            )}

            {results && resultCounts && (
              <Card
                className={
                  resultCounts.failed > 0
                    ? 'border border-red-500/40'
                    : applyDone
                      ? 'border border-emerald-500/40'
                      : ''
                }
              >
                <h3 className="font-semibold text-white">
                  {applyDone ? 'Applied' : 'Partly applied'}: {resultCounts.done} done,{' '}
                  {resultCounts.skipped} skipped, {resultCounts.failed} failed
                </h3>
                {!applyDone && (
                  <p className="mt-1 text-sm text-amber-300">
                    Not finished. Preview again and apply to do the rest. It is safe to repeat.
                  </p>
                )}
                <ResultTable results={results} />
              </Card>
            )}

            {/* 3. Sync + report */}
            {applyDone && (
              <Card>
                <h3 className="font-semibold text-white">Next: sync, then send the summary</h3>
                <p className="mt-1 text-sm text-slate-400">
                  Sync both sprints so the sheet shows the moves, then open Sprint Summary and send
                  it. The report adds Moved, Needs Manual Review and Failed Moves from this run.
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <button
                    onClick={handleSync}
                    disabled={syncing}
                    className="neon-btn px-5 py-2 rounded-lg font-semibold text-white disabled:opacity-50 text-sm"
                  >
                    {syncing ? 'Syncing...' : 'Sync both sprints'}
                  </button>
                  <Link
                    href="/sprint-summary"
                    className="text-cyan-300 hover:text-cyan-200 hover:underline text-sm font-medium"
                  >
                    Open Sprint Summary →
                  </Link>
                </div>
                {Object.entries(syncStatus).map(([name, status]) => (
                  <p key={name} className="mt-2 text-sm text-slate-300">
                    {shortSprintName(name)}: {status}
                  </p>
                ))}
              </Card>
            )}
          </>
        )}
      </div>
    </div>
  );
}
