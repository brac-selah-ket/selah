import { editInteractionResponse } from '@/lib/discord-sync/discord-client';
import { MeetingConfigError, requireMeetingSummaryConfig } from './config';
import { parseCraigLink } from './craig';
import { describeError, userMessageFor } from './errors';
import { defaultMeetingTitle } from './summary';

export const MEETING_NOTICE_COMMAND = '회의안내';
export const MEETING_SUMMARY_COMMAND = '회의요약';
export const LINK_OPTION = '링크';
export const TITLE_OPTION = '제목';

export const MEETING_NOTICE_MESSAGE =
  '🎙️ 이 회의는 Craig로 녹음돼요. 회의가 끝나면 요약만 회의 채널에 올라가요. selah가 요약하려고 받아 처리한 임시 사본(녹음·받아쓰기)은 처리 뒤 지우고, Craig에 있는 원본은 Craig 보관 정책(7일)에 따라 지워져요. 녹음을 원치 않으면 말씀해 주세요.';

const CHANNEL_MESSAGE_WITH_SOURCE = 4;
const DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE = 5;
const EPHEMERAL = 64;
const MAX_TITLE_LENGTH = 100;

export interface CommandInteraction {
  application_id?: string;
  token?: string;
  channel_id?: string;
  data?: {
    name?: string;
    options?: Array<{ name: string; value?: unknown }>;
  };
}

export type InteractionReply =
  | { type: typeof CHANNEL_MESSAGE_WITH_SOURCE; data: { content: string; flags?: number; allowed_mentions?: { parse: [] } } }
  | { type: typeof DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE; data: { flags: number } };

/**
 * Answers the meeting slash commands, or returns null for any other command.
 * /회의요약 replies within Discord's 3 second window and hands the work to `runLater`.
 */
export function handleMeetingCommand(
  interaction: CommandInteraction,
  runLater: (task: () => Promise<void>) => void,
  env: Partial<Record<string, string | undefined>> = process.env,
): InteractionReply | null {
  switch (interaction.data?.name) {
    case MEETING_NOTICE_COMMAND:
      return {
        type: CHANNEL_MESSAGE_WITH_SOURCE,
        data: { content: MEETING_NOTICE_MESSAGE, allowed_mentions: { parse: [] } },
      };
    case MEETING_SUMMARY_COMMAND:
      return startMeetingSummary(interaction, runLater, env);
    default:
      return null;
  }
}

function startMeetingSummary(
  interaction: CommandInteraction,
  runLater: (task: () => Promise<void>) => void,
  env: Partial<Record<string, string | undefined>>,
): InteractionReply {
  const link = parseCraigLink(String(optionValue(interaction, LINK_OPTION) ?? ''));
  if (!link) {
    return ephemeral('Craig 링크가 아니에요. Craig가 DM으로 보낸 https://craig.horse/rec/...?key=... 링크를 그대로 붙여 주세요.');
  }

  const { application_id: applicationId, token } = interaction;
  if (!applicationId || !token) {
    return ephemeral('Discord 요청 정보가 부족해요. 다시 해 주세요.');
  }

  let config;
  try {
    config = requireMeetingSummaryConfig(env, interaction.channel_id);
  } catch (error) {
    if (error instanceof MeetingConfigError) return ephemeral(error.message);
    throw error;
  }

  const rawTitle = optionValue(interaction, TITLE_OPTION);
  const title = (typeof rawTitle === 'string' && rawTitle.trim().slice(0, MAX_TITLE_LENGTH)) || defaultMeetingTitle();
  const notify = async (message: string) => {
    try {
      await editInteractionResponse(applicationId, token, message);
    } catch (error) {
      console.error('[meetings] Failed to update the command reply', describeError(error));
    }
  };

  runLater(async () => {
    try {
      // Loaded here, not at the top, so the dropdown path of the interactions route never evaluates ffmpeg and the job.
      const { runMeetingSummaryJob } = await import('./summary-job');
      await runMeetingSummaryJob({ ...config, link, title, notify });
    } catch (error) {
      console.error('[meetings] Meeting summary job crashed', describeError(error));
      await notify(`요약을 만들지 못했어요. ${userMessageFor(error)}`);
    }
  });
  return { type: DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE, data: { flags: EPHEMERAL } };
}

function optionValue(interaction: CommandInteraction, name: string): unknown {
  return interaction.data?.options?.find((option) => option.name === name)?.value;
}

function ephemeral(content: string): InteractionReply {
  return { type: CHANNEL_MESSAGE_WITH_SOURCE, data: { content, flags: EPHEMERAL } };
}
