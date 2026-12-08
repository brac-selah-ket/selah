import { extractWorshipData } from '@/lib/discord-parser';
import { isOwnBotAuthor, isPlanTemplateMessage } from '@/lib/discord-sync/bot-template-message';
import {
  THREAD_MESSAGE_PAGE_SIZE,
  deleteChannelMessage,
  editThreadMessage,
  getOwnBotUserId,
  getThreadMessages,
  sendChannelMessage,
  type DiscordMessage,
} from '@/lib/discord-sync/discord-client';
import { loadAnnualPlan } from '@/lib/annual-plan/sheet';
import {
  EMPTY_THREAD,
  isPlanCommentMessage,
  renderPlanPrefill,
  type HumanKeys,
  type PlanLoad,
  type PrefillPreview,
  type ThreadContext,
} from '@/lib/annual-plan/plan';

/** `replaced`: the old template was deleted and a new one sent, because its 말씀/제목 values changed. */
export type SlotResult = 'sent' | 'edited' | 'replaced' | 'skipped';

export interface SlotOutcome {
  result: SlotResult;
  messageId: string | null;
}

export interface PrefillResult {
  template: SlotOutcome;
  comment: SlotOutcome;
  /** The template now carries 말씀/제목 values parse-comments has not written yet. */
  sheetPending: boolean;
  preview: PrefillPreview;
}

/** Which of 말씀/제목 a person already typed in the thread. Those keys are theirs; the bot leaves them out. */
export function findHumanKeys(messages: readonly DiscordMessage[]): HumanKeys {
  const keys: HumanKeys = { scripture: false, title: false };
  for (const message of messages) {
    if (message.author.bot) continue;
    const data = extractWorshipData(message.content);
    if (data?.scripture) keys.scripture = true;
    if (data?.title) keys.title = true;
  }
  return keys;
}

function findOwnBotMessage(
  messages: readonly DiscordMessage[],
  ownBotId: string | null,
  matches: (content: string) => boolean,
): DiscordMessage | null {
  return messages.find((message) => isOwnBotAuthor(message.author, ownBotId) && matches(message.content)) ?? null;
}

export function readThreadContext(messages: readonly DiscordMessage[] | null, ownBotId: string | null): ThreadContext {
  if (!messages) return EMPTY_THREAD;
  return {
    human: findHumanKeys(messages),
    hasTemplate: findOwnBotMessage(messages, ownBotId, isPlanTemplateMessage) !== null,
    historyTruncated: messages.length >= THREAD_MESSAGE_PAGE_SIZE,
  };
}

/** Renders what prefill would post, without writing anything. `messages` is null for a thread that does not exist yet. */
export function previewPrefill(
  sundayIso: string,
  plan: PlanLoad,
  messages: readonly DiscordMessage[] | null,
  ownBotId: string | null,
): PrefillPreview {
  return renderPlanPrefill(sundayIso, plan, readThreadContext(messages, ownBotId));
}

async function upsertSlot(threadId: string, existing: DiscordMessage | null, content: string): Promise<SlotOutcome> {
  if (!existing) {
    const sent = await sendChannelMessage(threadId, content);
    return { result: 'sent', messageId: sent.id };
  }
  if (existing.content.trim() === content.trim()) {
    return { result: 'skipped', messageId: existing.id };
  }
  await editThreadMessage(threadId, existing.id, content);
  return { result: 'edited', messageId: existing.id };
}

/**
 * True when a key the new template still carries gets a different value. A
 * template that only lost a key (a person typed it) re-parses to the same
 * values, so it is not worth re-parsing over a value fixed in the sheet by hand.
 */
export function templateValuesChanged(previous: string, next: string): boolean {
  const before = extractWorshipData(previous) ?? {};
  const after = extractWorshipData(next) ?? {};
  return (
    (after.scripture !== undefined && after.scripture !== before.scripture) ||
    (after.title !== undefined && after.title !== before.title)
  );
}

/**
 * parse-comments skips any message carrying the bot's own ✅/☑️, so a template
 * whose values change is replaced, not edited: the old one is deleted, then a
 * fresh one is sent. The fresh message has no reaction, so parse-comments
 * reads it, and the old text is never left visible without its ✅ (where it
 * could be read again over a value a person typed since).
 *
 * If the delete fails, the old template stays as it was and the next run tries
 * again. If the send fails, there is no template and the next run sends one.
 * A template that only lost a key (a person typed it) is edited in place and
 * keeps its ✅, since its remaining values are already in the sheet.
 */
async function upsertTemplate(
  threadId: string,
  existing: DiscordMessage | null,
  content: string,
): Promise<{ outcome: SlotOutcome; sheetPending: boolean }> {
  if (!existing) {
    return { outcome: await upsertSlot(threadId, existing, content), sheetPending: true };
  }
  if (existing.content.trim() === content.trim()) {
    return { outcome: await upsertSlot(threadId, existing, content), sheetPending: false };
  }
  if (!templateValuesChanged(existing.content, content)) {
    return { outcome: await upsertSlot(threadId, existing, content), sheetPending: false };
  }

  await deleteChannelMessage(threadId, existing.id);
  const sent = await sendChannelMessage(threadId, content);
  return { outcome: { result: 'replaced', messageId: sent.id }, sheetPending: true };
}

/**
 * Brings one thread's two bot messages (`말씀:/제목:` template and the ✅/❓/⚠️
 * comment) in line with the annual plan. Safe to run any number of times: each
 * slot is found by its prefix and sent once, then only edited or left alone.
 */
export async function prefillAnnualPlan(
  threadId: string,
  sundayIso: string,
  plan?: PlanLoad,
): Promise<PrefillResult> {
  const [loaded, messages, ownBotId] = await Promise.all([
    plan ?? loadAnnualPlan(),
    getThreadMessages(threadId),
    getOwnBotUserId(),
  ]);
  const preview = previewPrefill(sundayIso, loaded, messages, ownBotId);

  const existingTemplate = findOwnBotMessage(messages, ownBotId, isPlanTemplateMessage);
  const existingComment = findOwnBotMessage(messages, ownBotId, isPlanCommentMessage);
  if (preview.skipReason || preview.comment === null) {
    // Out of the plan's year, or the feature is not configured: the thread is not ours to touch.
    return {
      template: { result: 'skipped', messageId: existingTemplate?.id ?? null },
      comment: { result: 'skipped', messageId: existingComment?.id ?? null },
      sheetPending: false,
      preview,
    };
  }

  let template: SlotOutcome = { result: 'skipped', messageId: existingTemplate?.id ?? null };
  let sheetPending = false;
  if (preview.template) {
    ({ outcome: template, sheetPending } = await upsertTemplate(threadId, existingTemplate, preview.template));
  }

  // A sheet outage should not wipe a comment an earlier run filled in correctly.
  const keepEarlierComment = !loaded.ok && existingComment !== null && !existingComment.content.startsWith('⚠️');
  const comment = keepEarlierComment
    ? { result: 'skipped' as const, messageId: existingComment.id }
    : await upsertSlot(threadId, existingComment, preview.comment);

  return { template, comment, sheetPending, preview };
}
