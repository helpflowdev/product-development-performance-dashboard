import { handleScheduledClose } from '@/lib/sprint-close-scheduled';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * GET /api/cron/close-sprint?mode=preview|apply
 * Called by .github/workflows/sprint-close.yml the day after a sprint ends
 * (6:00 PM PST). See src/lib/sprint-close-scheduled.ts.
 */
export function GET(request: Request): Promise<Response> {
  return handleScheduledClose(request);
}
