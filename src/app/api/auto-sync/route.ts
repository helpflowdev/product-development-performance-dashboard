import { runAutoSync } from '@/lib/auto-sync';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * POST /api/auto-sync
 * Sent by the "last synced" notice when someone opens the dashboard and the
 * current sprint's data is 3+ hours old. Syncs the current sprint only if the
 * server agrees it is that old; otherwise it reports "fresh" (or "busy" while
 * another sync runs). See src/lib/auto-sync.ts.
 */
export async function POST(): Promise<Response> {
  const result = await runAutoSync();
  return Response.json(result, { status: result.status === 'failed' ? 500 : 200 });
}
