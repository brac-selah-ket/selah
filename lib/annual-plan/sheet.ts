import { readSpreadsheetValues } from '@/lib/discord-sync/google-sheets';
import { PLAN_SHEET_TAB, PlanReadError, parsePlanSheet, type PlanLoad } from '@/lib/annual-plan/plan';

/**
 * Reads the bot tab of 「2027 비전·연간계획」. Never throws: a missing env, a
 * permission error or a timeout all come back as `{ ok: false }`, so a caller
 * can keep the worship thread and say what went wrong instead.
 */
export async function loadAnnualPlan(env: Partial<Record<string, string | undefined>> = process.env): Promise<PlanLoad> {
  const spreadsheetId = env.GOOGLE_PLAN_SHEET_ID?.trim();
  if (!spreadsheetId) {
    return { ok: false, error: new PlanReadError('missing-config', 'GOOGLE_PLAN_SHEET_ID is not set') };
  }

  try {
    const values = await readSpreadsheetValues(spreadsheetId, `'${PLAN_SHEET_TAB}'`);
    return { ok: true, rows: parsePlanSheet(values) };
  } catch (error) {
    if (error instanceof PlanReadError) return { ok: false, error };
    console.error('[annual-plan] sheet read failed', error instanceof Error ? error.message : error);
    return { ok: false, error: new PlanReadError('read-failed', 'Annual plan sheet could not be read') };
  }
}
