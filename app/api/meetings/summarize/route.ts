import { generateText } from 'ai';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { sendChannelMessage, splitDiscordMessage } from '@/lib/discord-sync/discord-client';
import { MAX_CHUNK_COUNT, MAX_MEETING_SECONDS } from '@/lib/meetings/audio-chunks';
import { getMeetingModels, requireMeetingChannelId } from '@/lib/meetings/config';
import { MeetingRequestError, meetingErrorResponse, meetingOk, parseMeetingBody } from '@/lib/meetings/errors';
import {
  buildSummaryPrompt,
  buildTranscriptFile,
  finalizeSummary,
  transcriptFileName,
} from '@/lib/meetings/summary';

export const maxDuration = 300;

const SUMMARY_TIMEOUT_MS = 240_000;
const MAX_CHUNK_TEXT_LENGTH = 100_000;

const bodySchema = z.object({
  title: z.string().trim().min(1).max(100),
  transcripts: z
    .array(
      z.object({
        index: z.number().int().min(0).max(MAX_CHUNK_COUNT - 1),
        offsetSeconds: z.number().min(0).max(MAX_MEETING_SECONDS),
        text: z.string().max(MAX_CHUNK_TEXT_LENGTH),
      }),
    )
    .min(1)
    .max(MAX_CHUNK_COUNT),
});

export async function POST(request: Request) {
  try {
    const { title, transcripts } = await parseMeetingBody(request, bodySchema);
    const channelId = requireMeetingChannelId();
    if (transcripts.every((chunk) => chunk.text.trim() === '')) {
      throw new MeetingRequestError('받아쓴 내용이 비어 있어 요약할 수 없어요.');
    }

    const { system, prompt } = buildSummaryPrompt(title, transcripts);
    const result = await generateText({
      model: getMeetingModels().summary,
      system,
      prompt,
      abortSignal: AbortSignal.timeout(SUMMARY_TIMEOUT_MS),
    });
    const summary = finalizeSummary(title, result.text);

    const parts = splitDiscordMessage(summary);
    const transcriptFile = { name: transcriptFileName(), content: buildTranscriptFile(title, transcripts) };
    let posted = 0;
    try {
      for (const [i, part] of parts.entries()) {
        await sendChannelMessage(channelId, part, i === parts.length - 1 ? transcriptFile : undefined);
        posted += 1;
      }
    } catch (error) {
      console.error('[meetings] Failed to post summary', error instanceof Error ? error.message : error);
      return NextResponse.json(
        {
          success: false,
          error: `요약은 만들었지만 Discord에 ${posted}/${parts.length}개만 올렸어요. 아래 요약을 복사해 직접 올려 주세요.`,
          data: { summary },
        },
        { status: 502 },
      );
    }

    return meetingOk({ summary, messageCount: parts.length });
  } catch (error) {
    return meetingErrorResponse(error, '요약을 만들지 못했어요. 잠시 뒤 다시 시도해 주세요.');
  }
}
