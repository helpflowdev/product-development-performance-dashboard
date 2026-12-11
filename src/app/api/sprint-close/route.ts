import { NextRequest, NextResponse } from 'next/server';
import { applySprintClosePlan, computeSprintClosePlan } from '@/lib/sprint-close-asana';
import { APPLY_BUDGET_MS, sprintClosePasscodeOk } from '@/lib/sprint-close-scheduled';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * POST /api/sprint-close — the Sprint Close page.
 *
 *   { sprintId, mode: 'preview' }
 *       Read-only. Returns the plan (completed tasks are only counted, not listed).
 *   { sprintId, mode: 'apply', passcode, approvedKeys }
 *       Recomputes the plan and applies only the decisions the person approved
 *       in the preview (anything that changed since is skipped). Returns
 *       done: false when the time limit was reached — call again to finish.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  let body: {
    sprintId?: string;
    mode?: string;
    passcode?: string;
    approvedKeys?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const sprintId = body.sprintId?.trim();
  if (!sprintId) return NextResponse.json({ error: 'Missing sprintId' }, { status: 400 });

  try {
    if (body.mode === 'preview') {
      const plan = await computeSprintClosePlan(sprintId);
      return NextResponse.json({
        ...plan,
        decisions: plan.decisions.filter((d) => d.action !== 'completed'),
      });
    }

    if (body.mode === 'apply') {
      if (!sprintClosePasscodeOk(body.passcode)) {
        return NextResponse.json(
          {
            error: process.env.SPRINT_CLOSE_PASSCODE
              ? 'Wrong passcode'
              : 'Applying is off: SPRINT_CLOSE_PASSCODE is not set on the server',
          },
          { status: 401 },
        );
      }
      if (!Array.isArray(body.approvedKeys)) {
        return NextResponse.json({ error: 'Missing approvedKeys' }, { status: 400 });
      }
      const started = Date.now();
      const plan = await computeSprintClosePlan(sprintId);
      const result = await applySprintClosePlan(plan, {
        run: `manual ${new Date().toISOString()}`,
        approvedKeys: new Set(body.approvedKeys.map(String)),
        deadline: started + APPLY_BUDGET_MS,
      });
      return NextResponse.json(result);
    }

    return NextResponse.json({ error: "mode must be 'preview' or 'apply'" }, { status: 400 });
  } catch (error) {
    console.error('[POST /api/sprint-close]', error);
    return NextResponse.json(
      { error: `Sprint close failed: ${String(error).replace('Error: ', '')}` },
      { status: 500 },
    );
  }
}
