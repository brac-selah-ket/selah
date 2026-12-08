import { NextRequest, NextResponse } from 'next/server';
import { isCronAuthorized } from '@/lib/cron-auth';
import { runPlanWeeklyBrief } from '@/lib/annual-plan/send-weekly-brief';

export const maxDuration = 60;

/** `?now=` only steers a dry run; a real run always picks the week from the clock. */
function resolveNow(params: URLSearchParams, dryRun: boolean): Date | null {
  const override = params.get('now');
  if (!dryRun || !override) return new Date();
  const parsed = new Date(override);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export async function GET(request: NextRequest) {
  if (!isCronAuthorized(request)) {
    return NextResponse.json({ success: false, message: 'Unauthorized' }, { status: 401 });
  }

  const params = new URL(request.url).searchParams;
  const dryRun = params.get('dryRun') === 'true';
  const now = resolveNow(params, dryRun);
  if (!now) {
    return NextResponse.json({ success: false, message: 'Invalid now' }, { status: 400 });
  }

  try {
    const result = await runPlanWeeklyBrief({ now, dryRun });
    return NextResponse.json({ success: result.success, data: result }, { status: result.success ? 200 : 500 });
  } catch (error) {
    console.error('[cron/send-plan-weekly-brief] failed', error instanceof Error ? error.message : error);
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 },
    );
  }
}
