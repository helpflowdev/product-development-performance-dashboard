import { NextRequest, NextResponse } from 'next/server';
import { SyncStatus, getSyncStatus } from '@/lib/auto-sync';

export const runtime = 'nodejs';

/** Short per-instance cache: every page load asks, and Sheets reads are rate-limited. */
const CACHE_MS = 30_000;
let cached: { value: SyncStatus; at: number } | null = null;

/**
 * GET /api/last-sync[?fresh=1]
 * For the notice at the top of every page: the latest sync of any sprint, the
 * current sprint's last sync, and whether the current sprint is old enough that
 * the page should ask /api/auto-sync for a sync. `fresh=1` skips the cache
 * (sent right after a sync).
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const fresh = request.nextUrl.searchParams.get('fresh') === '1';
  if (!fresh && cached && Date.now() - cached.at < CACHE_MS) {
    return NextResponse.json(cached.value);
  }
  const value = await getSyncStatus();
  cached = { value, at: Date.now() };
  return NextResponse.json(value);
}
