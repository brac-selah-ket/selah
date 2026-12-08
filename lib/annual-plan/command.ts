import { parseWorshipThreadName } from '@/lib/discord-sync/cron-state';
import { editInteractionResponse, getChannel } from '@/lib/discord-sync/discord-client';
import { describePlanError, isoFromYYMMDD } from '@/lib/annual-plan/plan';
import { prefillAnnualPlan, type PrefillResult } from '@/lib/annual-plan/prefill';
import { loadAnnualPlan } from '@/lib/annual-plan/sheet';

export const ANNUAL_PLAN_COMMAND = '연간계획반영';

const CHANNEL_MESSAGE_WITH_SOURCE = 4;
const DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE = 5;
const EPHEMERAL = 64;

export interface AnnualPlanCommandInteraction {
  application_id?: string;
  token?: string;
  channel_id?: string;
  channel?: { id?: string; name?: string; parent_id?: string };
  data?: { name?: string };
}

export type AnnualPlanCommandReply =
  | { type: typeof CHANNEL_MESSAGE_WITH_SOURCE; data: { content: string; flags: number } }
  | { type: typeof DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE; data: { flags: number } };

const NOT_A_WORSHIP_THREAD = '이 명령은 예배 준비 포럼의 `YYMMDD 예배 준비` 스레드 안에서만 쓸 수 있어요.';

function ephemeral(content: string): AnnualPlanCommandReply {
  return { type: CHANNEL_MESSAGE_WITH_SOURCE, data: { content, flags: EPHEMERAL } };
}

async function resolveThread(
  interaction: AnnualPlanCommandInteraction,
): Promise<{ id: string; name: string | null; parentId: string | null } | null> {
  const id = interaction.channel?.id ?? interaction.channel_id;
  if (!id) return null;
  if (interaction.channel?.name) {
    return { id, name: interaction.channel.name, parentId: interaction.channel.parent_id ?? null };
  }
  const channel = await getChannel(id);
  return { id, name: channel.name ?? null, parentId: channel.parent_id ?? null };
}

export function describePrefillResult(result: PrefillResult): string {
  const { preview } = result;
  const lines = [
    `연간계획 반영 (${preview.sundayDate} 주일)`,
    `- 템플릿: ${result.template.result}`,
    `- 코멘트: ${result.comment.result}`,
  ];
  if (result.reparse) lines.push('- 템플릿이 바뀌어서 주보 시트에는 몇 분 안에 다시 반영돼요.');
  if (preview.planError) lines.push(`- 연간계획을 읽지 못했어요. ${describePlanError(preview.planError)}`);
  if (preview.matchedRowIds.length > 0) lines.push(`- 매칭된 행: ${preview.matchedRowIds.join(', ')}`);
  return lines.join('\n');
}

/**
 * `/연간계획반영` re-runs the Monday prefill in the thread it is called from.
 * Reading the sheet and Discord can take longer than Discord's 3 seconds, so it
 * answers with a deferred ephemeral reply and reports the result into it.
 */
export async function handleAnnualPlanCommand(
  interaction: AnnualPlanCommandInteraction,
  runLater: (task: () => Promise<void>) => void,
  env: Partial<Record<string, string | undefined>> = process.env,
): Promise<AnnualPlanCommandReply | null> {
  if (interaction.data?.name !== ANNUAL_PLAN_COMMAND) return null;

  const { application_id: applicationId, token } = interaction;
  if (!applicationId || !token) return ephemeral('Discord 요청 정보가 부족해요. 다시 해 주세요.');

  let thread;
  try {
    thread = await resolveThread(interaction);
  } catch (error) {
    console.error('[annual-plan] failed to resolve the command channel', error);
    return ephemeral('이 채널 정보를 읽지 못했어요. 잠시 뒤 다시 해 주세요.');
  }

  const sundayDate = thread?.name ? parseWorshipThreadName(thread.name) : null;
  const forumId = env.DISCORD_CHANNEL_ID?.trim();
  const outsideForum = Boolean(forumId && thread?.parentId && thread.parentId !== forumId);
  if (!thread || !sundayDate || outsideForum) return ephemeral(NOT_A_WORSHIP_THREAD);

  const threadId = thread.id;
  runLater(async () => {
    let message: string;
    try {
      const result = await prefillAnnualPlan(threadId, isoFromYYMMDD(sundayDate), await loadAnnualPlan(env));
      message = describePrefillResult(result);
    } catch (error) {
      console.error('[annual-plan] prefill failed', error);
      message = '연간계획을 반영하지 못했어요. 잠시 뒤 다시 해 주세요.';
    }
    try {
      await editInteractionResponse(applicationId, token, message);
    } catch (error) {
      console.error('[annual-plan] failed to update the command reply', error);
    }
  });

  return { type: DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE, data: { flags: EPHEMERAL } };
}
