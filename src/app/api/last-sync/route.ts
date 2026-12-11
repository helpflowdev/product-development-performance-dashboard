import { NextRequest, NextResponse } from 'next/server';
import { LatestSync, getLatestSync } from '@/lib/sheets';

export const runtime = 'nodejs';

/** Short per-instance cache: every page load asks, and Sheets reads are rate-limited. */
const CACHE_MS = 30_000;
let cached: { value: LatestSync | null; at: number } | null = null;

/**
 * GET /api/last-sync[?fresh=1]
 * The most recent successful Asana → sheet sync (any sprint), for the notice at
 * the top of every page. `fresh=1` skips the cache (sent right after a sync).
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const fresh = request.nextUrl.searchParams.get('fresh') === '1';
  if (!fresh && cached && Date.now() - cached.at < CACHE_MS) {
    return NextResponse.json({ lastSync: cached.value });
  }
  const value = await getLatestSync();
  cached = { value, at: Date.now() };
  return NextResponse.json({ lastSync: value });
}
