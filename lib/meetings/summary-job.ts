import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gateway } from '@ai-sdk/gateway';
import { experimental_transcribe as transcribe, generateText } from 'ai';
import { sendChannelMessage, splitDiscordMessage } from '@/lib/discord-sync/discord-client';
import { mixToSegments, SEGMENT_SECONDS, writeTracks } from './audio-mix';
import { createMeetingId, meetingChunkKey } from './chunks';
import { getMeetingModels, type MeetingSummaryConfig } from './config';
import { downloadCraigFile, getCraigDurationSeconds, waitForCraigOutput, type CraigLink } from './craig';
import { describeError, MeetingUserError, userMessageFor } from './errors';
import { deleteMeetingAudio, putMeetingAudio, readMeetingAudio } from './r2';
import { buildSummaryPrompt, finalizeSummary, type ChunkTranscript } from './summary';

export const MAX_RECORDING_SECONDS = 2 * 60 * 60;
export const MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024;
// The interactions route allows 800 seconds; the rest is for deleting chunks and reporting.
export const JOB_DEADLINE_MS = 760_000;
const CRAIG_POLL_INTERVAL_MS = 4_000;
const CRAIG_JOB_TIMEOUT_MS = 5 * 60_000;
const TRANSCRIBE_CONCURRENCY = 3;

export interface MeetingSummaryJob extends MeetingSummaryConfig {
  link: CraigLink;
  title: string;
  /** Updates the reply the person who ran the command sees. Must not throw. */
  notify: (message: string) => Promise<void>;
}

/**
 * Craig recording to a summary in the meeting channel. Only the summary is
 * posted; the audio and the transcript are deleted whatever happens.
 */
export async function runMeetingSummaryJob({ link, title, storage, channelId, notify }: MeetingSummaryJob): Promise<void> {
  const signal = AbortSignal.timeout(JOB_DEADLINE_MS);
  const workDir = await mkdtemp(join(tmpdir(), 'meeting-'));
  const meetingId = createMeetingId();
  const uploadedKeys: string[] = [];

  try {
    await notify('Craig 녹음을 확인하는 중이에요.');
    const durationSeconds = await getCraigDurationSeconds(link, { signal });
    if (durationSeconds > MAX_RECORDING_SECONDS) {
      throw new MeetingUserError(
        `녹음이 약 ${Math.ceil(durationSeconds / 60)}분이에요. 최대 ${MAX_RECORDING_SECONDS / 60}분까지 요약할 수 있어요.`,
      );
    }

    await notify('Craig가 녹음 파일을 만드는 중이에요. 몇 분 걸릴 수 있어요.');
    const output = await waitForCraigOutput(link, {
      signal,
      pollIntervalMs: CRAIG_POLL_INTERVAL_MS,
      timeoutMs: CRAIG_JOB_TIMEOUT_MS,
    });
    if ((output.size ?? 0) > MAX_DOWNLOAD_BYTES) {
      throw new MeetingUserError(`녹음 파일이 ${MAX_DOWNLOAD_BYTES / 1024 / 1024}MB를 넘어서 처리할 수 없어요.`);
    }

    await notify('녹음 파일을 내려받는 중이에요.');
    const tracksDir = join(workDir, 'tracks');
    const tracks = await writeTracks(
      { fileName: output.fileName, bytes: await downloadCraigFile(output.fileName, MAX_DOWNLOAD_BYTES, { signal }) },
      tracksDir,
    );

    await notify(`트랙 ${tracks.length}개를 합쳐 ${SEGMENT_SECONDS / 60}분 조각으로 나누는 중이에요.`);
    const segments = await mixToSegments(tracks, join(workDir, 'segments'), { signal });
    // Vercel's /tmp is 512 MB, so each stage frees its input before the next one grows.
    await rm(tracksDir, { recursive: true, force: true });

    for (const [index, segment] of segments.entries()) {
      const key = meetingChunkKey(meetingId, index);
      uploadedKeys.push(key);
      await putMeetingAudio(storage, key, await readFile(segment));
      await rm(segment, { force: true });
    }

    await notify(`조각 ${uploadedKeys.length}개를 받아쓰는 중이에요.`);
    const models = getMeetingModels();
    const transcripts = await mapWithConcurrency(uploadedKeys, TRANSCRIBE_CONCURRENCY, async (key, index): Promise<ChunkTranscript> => {
      const result = await transcribe({
        model: gateway.transcriptionModel(models.transcribe),
        audio: await readMeetingAudio(storage, key),
        maxRetries: 1,
        abortSignal: signal,
      });
      return { offsetSeconds: index * SEGMENT_SECONDS, text: result.text };
    });
    if (transcripts.every((transcript) => transcript.text.trim() === '')) {
      throw new MeetingUserError('녹음에서 받아쓸 말을 찾지 못했어요.');
    }

    await notify('요약하는 중이에요.');
    const { system, prompt } = buildSummaryPrompt(title, transcripts);
    const result = await generateText({ model: models.summary, system, prompt, abortSignal: signal });
    for (const part of splitDiscordMessage(finalizeSummary(title, result.text))) {
      await sendChannelMessage(channelId, part);
    }

    await notify(`요약을 <#${channelId}>에 올렸어요. 녹음 조각은 지웠어요.`);
  } catch (error) {
    console.error('[meetings] Meeting summary failed', describeError(error));
    await notify(`요약을 만들지 못했어요. ${userMessageFor(error)}`);
  } finally {
    const deletions = await Promise.allSettled(uploadedKeys.map((key) => deleteMeetingAudio(storage, key)));
    const failed = deletions.filter((deletion) => deletion.status === 'rejected').length;
    if (failed > 0) {
      console.error(`[meetings] Failed to delete ${failed}/${uploadedKeys.length} meeting audio chunks`);
    }
    await rm(workDir, { recursive: true, force: true });
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;

  async function worker() {
    while (!failed && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await run(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
