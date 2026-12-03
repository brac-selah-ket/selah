import { gateway } from '@ai-sdk/gateway';
import { experimental_transcribe as transcribe } from 'ai';
import { z } from 'zod';
import { MAX_CHUNK_COUNT, MAX_MEETING_SECONDS } from '@/lib/meetings/audio-chunks';
import { isMeetingAudioKey } from '@/lib/meetings/audio-keys';
import { getMeetingModels, requireMeetingStorageConfig } from '@/lib/meetings/config';
import { meetingErrorResponse, meetingOk, parseMeetingBody } from '@/lib/meetings/errors';
import { deleteMeetingAudio, readMeetingAudio } from '@/lib/meetings/r2';
import { shiftSegments, type ChunkTranscript } from '@/lib/meetings/summary';

export const maxDuration = 300;

// Leaves room inside maxDuration for the delete in `finally` to run.
const TRANSCRIBE_TIMEOUT_MS = 270_000;

const bodySchema = z.object({
  key: z.string().refine(isMeetingAudioKey),
  index: z.number().int().min(0).max(MAX_CHUNK_COUNT - 1),
  offsetSeconds: z.number().min(0).max(MAX_MEETING_SECONDS),
});

export async function POST(request: Request) {
  try {
    const { key, index, offsetSeconds } = await parseMeetingBody(request, bodySchema);
    const storage = requireMeetingStorageConfig();

    try {
      const audio = await readMeetingAudio(storage, key);
      const result = await transcribe({
        model: gateway.transcriptionModel(getMeetingModels().transcribe),
        audio,
        maxRetries: 1,
        abortSignal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
      });

      const transcript: ChunkTranscript = {
        index,
        offsetSeconds,
        text: result.text,
        segments: shiftSegments(result.segments, offsetSeconds),
      };
      return meetingOk(transcript);
    } finally {
      await deleteMeetingAudio(storage, key).catch((error: unknown) => {
        console.error('[meetings] Failed to delete meeting audio', error instanceof Error ? error.message : error);
      });
    }
  } catch (error) {
    return meetingErrorResponse(error, '받아쓰기 중 문제가 생겼어요. 잠시 뒤 다시 시도해 주세요.');
  }
}
