import { handleScheduledSummary } from '@/lib/sprint-close-scheduled';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * GET /api/cron/sprint-summary
 * Posts the Sprint Summary for the sprint that just closed, once its close is
 * applied and both sprints are synced. Called by .github/workflows/sprint-close.yml.
 * See src/lib/sprint-close-scheduled.ts.
 */
export function GET(request: Request): Promise<Response> {
  return handleScheduledSummary(request);
}
