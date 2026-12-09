import { loadAnnualPlan } from '@/lib/annual-plan/sheet';
import { planYear, type PlanLoad, type PlanReadErrorKind } from '@/lib/annual-plan/plan';
import { PLAN_REMINDER_TYPE_PREFIX, toKstText } from '@/lib/annual-plan/reminders';
import { PLAN_WEEKLY_BRIEF_TYPE } from '@/lib/annual-plan/weekly-brief';
import {
  PLAN_DELIVERY_STALE_MS,
  composeOpsMessage,
  deliveryItems,
  fitOpsItems,
  orderItems,
  planYearUnknownItem,
  reminderLabels,
  sheetErrorItem,
  sheetRowItems,
  type OpsItem,
} from '@/lib/annual-plan/ops-alerts';
import { sendChannelMessage } from '@/lib/discord-sync/discord-client';
import {
  claimWorshipPrepNotificationWithStore,
  markWorshipPrepNotificationFailedWithStore,
  markWorshipPrepNotificationSentWithStore,
  tursoNotificationStore,
  type UndeliveredNotificationReader,
  type WorshipPrepNotificationClaimReference,
  type WorshipPrepNotificationStateStore,
} from '@/lib/discord-sync/worship-prep-notification-state';

const LOG_PREFIX = '[cron/send-plan-ops-alerts]';

export type OpsOutcome =
  | 'would-send'
  | 'sent'
  /** Discord took the message but marking some items sent failed; those stay `pending` and may go out again. */
  | 'sent-unrecorded'
  /** The send failed and every claimed item is `failed`; the next run tries them again. */
  | 'failed'
  /** The send failed and marking some items failed did too; those stay `pending` until the claim goes stale. */
  | 'failed-unrecorded'
  /** Nothing new to tell, or every new item was claimed by another run. Nothing sent. */
  | 'nothing-new';

export interface OpsRunResult {
  success: boolean;
  dryRun: boolean;
  /** KST `yyyy-mm-dd hh:mm` the run judged ages against. */
  now: string;
  skipReason: 'missing-config' | null;
  /** GOOGLE_PLAN_SHEET_ID is not set: sheet items were not collected, delivery items still were. */
  sheetSkipped: boolean;
  planError: PlanReadErrorKind | null;
  planYear: number | null;
  counts: {
    /** Every item found this run, sent before or not. */
    found: number;
    alreadySent: number;
    new: number;
    /** New items in the message. */
    included: number;
    /** New items left out by the length limit; not claimed, so the next run lists them. */
    truncated: number;
    /** New items another run held. */
    notClaimed: number;
  };
  /** `plan_ops:` types in the message. */
  types: string[];
  text: string | null;
  outcome: OpsOutcome | null;
  messageId: string | null;
  error: string | null;
}

export interface OpsRunDeps {
  loadPlan: (env: Partial<Record<string, string | undefined>>) => Promise<PlanLoad>;
  send: (channelId: string, content: string) => Promise<{ id: string }>;
  store: WorshipPrepNotificationStateStore & UndeliveredNotificationReader;
}

const defaultDeps: OpsRunDeps = {
  loadPlan: loadAnnualPlan,
  send: (channelId, content) => sendChannelMessage(channelId, content),
  store: tursoNotificationStore,
};

export interface OpsRunInput {
  now: Date;
  dryRun: boolean;
  env?: Partial<Record<string, string | undefined>>;
  deps?: Partial<OpsRunDeps>;
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}

interface Claimed {
  item: OpsItem;
  reference: WorshipPrepNotificationClaimReference;
}

async function collectSheetItems(env: OpsRunInput['env'], deps: OpsRunDeps, result: OpsRunResult) {
  const plan = await deps.loadPlan(env ?? {});
  if (!plan.ok) {
    console.error(`${LOG_PREFIX} annual plan unavailable: ${plan.error.kind}`);
    result.planError = plan.error.kind;
    return { items: plan.error.kind === 'missing-config' ? [] : [sheetErrorItem(plan.error.kind)], labels: new Map<string, string>() };
  }
  const labels = reminderLabels(plan.rows);
  const year = planYear(plan.rows);
  if (year === null) return { items: [planYearUnknownItem()], labels };
  result.planYear = year;
  return { items: sheetRowItems(plan.rows, year), labels };
}

/**
 * Tells #임원, once a day, what in the plan crons needs a person: reminders
 * and weekly briefs Discord refused or that may not have gone out, and plan
 * rows the bot cannot act on. Each item is told once; items already `sent`
 * are skipped, and with nothing new nothing is sent or written.
 *
 * Off without DISCORD_STAFF_CHANNEL_ID. Without GOOGLE_PLAN_SHEET_ID only the
 * sheet items are skipped. A dry run reads the sheet and the DB but neither
 * sends nor writes.
 */
export async function runPlanOpsAlerts({ now, dryRun, env = process.env, deps: overrides = {} }: OpsRunInput): Promise<OpsRunResult> {
  const deps = { ...defaultDeps, ...overrides };
  const result: OpsRunResult = {
    success: true,
    dryRun,
    now: toKstText(now),
    skipReason: null,
    sheetSkipped: false,
    planError: null,
    planYear: null,
    counts: { found: 0, alreadySent: 0, new: 0, included: 0, truncated: 0, notClaimed: 0 },
    types: [],
    text: null,
    outcome: null,
    messageId: null,
    error: null,
  };

  const channelId = env.DISCORD_STAFF_CHANNEL_ID?.trim();
  if (!channelId) {
    console.log(`${LOG_PREFIX} off: DISCORD_STAFF_CHANNEL_ID is not set`);
    return { ...result, skipReason: 'missing-config' };
  }

  let sheet = { items: [] as OpsItem[], labels: new Map<string, string>() };
  if (env.GOOGLE_PLAN_SHEET_ID?.trim()) {
    sheet = await collectSheetItems(env, deps, result);
  } else {
    console.log(`${LOG_PREFIX} GOOGLE_PLAN_SHEET_ID is not set; skipping sheet items`);
    result.sheetSkipped = true;
  }

  let fresh: OpsItem[];
  try {
    const records = await deps.store.listUndelivered({
      typePrefix: PLAN_REMINDER_TYPE_PREFIX,
      types: [PLAN_WEEKLY_BRIEF_TYPE],
      staleBefore: new Date(now.getTime() - PLAN_DELIVERY_STALE_MS),
    });
    const items = orderItems([...deliveryItems(records, sheet.labels), ...sheet.items]);
    result.counts.found = items.length;
    fresh = [];
    for (const entry of items) {
      const existing = await deps.store.get(entry.sundayDate, entry.type);
      if (existing?.status === 'sent') result.counts.alreadySent += 1;
      else fresh.push(entry);
    }
  } catch (error) {
    console.error(`${LOG_PREFIX} notification state unavailable`, toMessage(error));
    return { ...result, success: false, error: toMessage(error) };
  }

  result.counts.new = fresh.length;
  if (fresh.length === 0) return { ...result, outcome: 'nothing-new' };

  const kept = fitOpsItems(now, fresh);
  const included = fresh.slice(0, kept);
  result.counts.truncated = fresh.length - kept;

  if (dryRun) {
    return {
      ...result,
      counts: { ...result.counts, included: kept },
      types: included.map((entry) => entry.type),
      text: composeOpsMessage(now, included, fresh.length - kept),
      outcome: 'would-send',
    };
  }

  const claimed: Claimed[] = [];
  try {
    for (const entry of included) {
      const claim = await claimWorshipPrepNotificationWithStore(deps.store, entry.sundayDate, channelId, entry.type, now);
      if (!claim.claimed || !claim.record) {
        result.counts.notClaimed += 1;
        continue;
      }
      claimed.push({ item: entry, reference: { id: claim.record.id, attempts: claim.record.attempts, lastAttemptAt: claim.record.lastAttemptAt ?? now } });
    }
  } catch (error) {
    console.error(`${LOG_PREFIX} claim failed`, toMessage(error));
    // Nothing went out; release what was claimed so the next run lists it again.
    await markAll(claimed, (reference) => markWorshipPrepNotificationFailedWithStore(deps.store, reference, now));
    return { ...result, success: false, outcome: 'failed', error: toMessage(error) };
  }

  result.counts.included = claimed.length;
  result.types = claimed.map(({ item: entry }) => entry.type);
  if (claimed.length === 0) return { ...result, outcome: 'nothing-new' };

  const text = composeOpsMessage(now, claimed.map(({ item: entry }) => entry), fresh.length - claimed.length);
  result.text = text;

  let messageId: string;
  try {
    messageId = (await deps.send(channelId, text)).id;
  } catch (error) {
    // An ops alert posted twice is harmless, so even a timeout is retried tomorrow.
    console.error(`${LOG_PREFIX} send failed`, toMessage(error));
    const unrecorded = await markAll(claimed, (reference) => markWorshipPrepNotificationFailedWithStore(deps.store, reference, now));
    return { ...result, success: false, outcome: unrecorded ? 'failed-unrecorded' : 'failed', error: toMessage(error) };
  }

  const unrecorded = await markAll(claimed, (reference) => markWorshipPrepNotificationSentWithStore(deps.store, reference, messageId, now));
  return { ...result, success: !unrecorded, outcome: unrecorded ? 'sent-unrecorded' : 'sent', messageId };
}

/** Applies `mark` to every claim; returns how many failed (logged, not thrown). */
async function markAll(claimed: readonly Claimed[], mark: (reference: WorshipPrepNotificationClaimReference) => Promise<void>): Promise<number> {
  let failures = 0;
  for (const { item: entry, reference } of claimed) {
    try {
      await mark(reference);
    } catch (error) {
      failures += 1;
      console.error(`${LOG_PREFIX} state not recorded`, entry.type, toMessage(error));
    }
  }
  return failures;
}
