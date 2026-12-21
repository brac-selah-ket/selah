import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateText } from 'ai';
import { sendChannelMessage, splitDiscordMessage } from '@/lib/discord-sync/discord-client';
import { mixSegment, SEGMENT_SECONDS } from './audio-mix';
import { createMeetingId, MEETING_AUDIO_PREFIX, meetingChunkKey } from './chunks';
import { getMeetingModels, type MeetingStorageConfig, type MeetingSummaryConfig } from './config';
import { downloadCraigFile, getCraigDurationSeconds, waitForCraigOutput, type CraigDeps, type CraigLink } from './craig';
import { describeError, MeetingUserError, userMessageFor } from './errors';
import { deleteMeetingAudio, putMeetingAudio, readMeetingAudio, untilAborted } from './r2';
import { buildSummaryPrompt, finalizeSummary, type ChunkTranscript } from './summary';
import { getTranscriptionEngine } from './transcription';
import { writeTracks } from './zip-tracks';

const MiB = 1024 * 1024;
export const MAX_RECORDING_SECONDS = 2 * 60 * 60;
export const MAX_DOWNLOAD_BYTES = 300 * MiB;
// The interactions route allows 300 seconds (Vercel Hobby): 260 seconds of work, then at most
// CLEANUP_BUDGET_MS of deletes (280 total), leaving 20 seconds for the final Discord edit with
// its own 10 second timeout.
export const WORK_DEADLINE_MS = 260_000;
export const CLEANUP_BUDGET_MS = 20_000;
const CRAIG_POLL_INTERVAL_MS = 4_000;
// Shorter than WORK_DEADLINE_MS so a stuck Craig job fails with its own message, not the deadline's.
export const CRAIG_JOB_TIMEOUT_MS = 180_000;
const TRANSCRIBE_CONCURRENCY = 3;

// /tmp is 500 MB per instance and the disk budget above assumes one meeting at a time.
let jobRunning = false;

export interface MeetingSummaryJob extends MeetingSummaryConfig {
  link: CraigLink;
  title: string;
  /** Updates the reply the person who ran the command sees. Must not throw. */
  notify: (message: string) => Promise<void>;
}

export interface JobLimits {
  workDeadlineMs: number;
  cleanupBudgetMs: number;
}

/**
 * Craig recording to a summary in the meeting channel. Only the summary is
 * posted. The final reply says what was posted and what cleanup actually
 * achieved, so it never claims a deletion that failed.
 */
export async function runMeetingSummaryJob(
  job: MeetingSummaryJob,
  limits: JobLimits = { workDeadlineMs: WORK_DEADLINE_MS, cleanupBudgetMs: CLEANUP_BUDGET_MS },
): Promise<void> {
  if (jobRunning) {
    await job.notify('다른 회의 요약을 처리하는 중이에요. 몇 분 뒤 다시 해 주세요.');
    return;
  }
  jobRunning = true;
  try {
    await runExclusively(job, limits);
  } finally {
    jobRunning = false;
  }
}

async function runExclusively({ link, title, storage, channelId, notify }: MeetingSummaryJob, limits: JobLimits) {
  const meetingId = createMeetingId();
  const uploadedKeys: string[] = [];
  let workDir: string | undefined;
  let outcome: string;

  try {
    workDir = await mkdtemp(join(tmpdir(), 'meeting-'));
    const work: WorkContext = {
      link,
      title,
      storage,
      channelId,
      notify,
      meetingId,
      workDir,
      uploadedKeys,
      signal: AbortSignal.timeout(limits.workDeadlineMs),
      deadlineAt: Date.now() + limits.workDeadlineMs,
    };
    outcome = await summarizeAndPost(work);
  } catch (error) {
    console.error('[meetings] Meeting summary failed', describeError(error));
    outcome = `요약을 만들지 못했어요. ${userMessageFor(error)}`;
  }

  const cleanup = await cleanUp(storage, meetingId, uploadedKeys, workDir, limits.cleanupBudgetMs);
  await notify(`${outcome} ${cleanup}`);
}

interface WorkContext extends MeetingSummaryJob {
  meetingId: string;
  workDir: string;
  uploadedKeys: string[];
  signal: AbortSignal;
  deadlineAt: number;
}

async function summarizeAndPost(work: WorkContext): Promise<string> {
  const { link, title, storage, channelId, notify, signal } = work;
  const craig: CraigDeps = { signal, deadlineAt: work.deadlineAt };
  // Resolved before any Craig work, so a misconfigured engine fails in seconds rather than after the download.
  const engine = getTranscriptionEngine();

  await notify('Craig 녹음을 확인하는 중이에요.');
  const durationSeconds = await getCraigDurationSeconds(link, craig);
  if (durationSeconds > MAX_RECORDING_SECONDS) {
    throw new MeetingUserError(
      `녹음이 약 ${Math.ceil(durationSeconds / 60)}분이에요. 최대 ${MAX_RECORDING_SECONDS / 60}분까지 요약할 수 있어요.`,
    );
  }

  await notify('Craig가 녹음 파일을 만드는 중이에요. 몇 분 걸릴 수 있어요.');
  const output = await waitForCraigOutput(link, {
    ...craig,
    pollIntervalMs: CRAIG_POLL_INTERVAL_MS,
    timeoutMs: CRAIG_JOB_TIMEOUT_MS,
  });
  if ((output.size ?? 0) > MAX_DOWNLOAD_BYTES) {
    throw new MeetingUserError(`녹음 파일이 ${MAX_DOWNLOAD_BYTES / MiB}MiB를 넘어서 처리할 수 없어요.`);
  }

  await notify('녹음 파일을 내려받는 중이에요.');
  const tracks = await writeTracks(
    { fileName: output.fileName, bytes: await downloadCraigFile(output.fileName, MAX_DOWNLOAD_BYTES, craig) },
    join(work.workDir, 'tracks'),
  );

  const segmentCount = Math.max(1, Math.ceil(durationSeconds / SEGMENT_SECONDS));
  await notify(`트랙 ${tracks.length}개를 합쳐 ${SEGMENT_SECONDS / 60}분 조각으로 나눠 올리는 중이에요.`);
  // One segment on disk at a time: mix it, upload it, delete it, then the next.
  for (let index = 0; index < segmentCount; index += 1) {
    const segmentPath = join(work.workDir, `segment-${index}.flac`);
    const flac = await mixSegment(tracks, segmentPath, {
      startSeconds: index * SEGMENT_SECONDS,
      durationSeconds: SEGMENT_SECONDS,
      signal,
    });
    if (flac) {
      const key = meetingChunkKey(work.meetingId, index);
      work.uploadedKeys.push(key);
      await putMeetingAudio(storage, key, flac, signal);
    }
    await rm(segmentPath, { force: true });
  }
  if (work.uploadedKeys.length === 0) {
    throw new MeetingUserError('녹음에서 소리를 찾지 못했어요.');
  }

  await notify(`조각 ${work.uploadedKeys.length}개를 받아쓰는 중이에요.`);
  const transcripts = await mapWithConcurrency(
    work.uploadedKeys,
    TRANSCRIBE_CONCURRENCY,
    signal,
    // Only segments past the end of the audio are skipped, so upload order matches segment order.
    async (key, index, taskSignal): Promise<ChunkTranscript> => {
      const audio = await readMeetingAudio(storage, key, taskSignal);
      const { text } = await engine.transcribe(audio, { signal: taskSignal, mediaType: 'audio/flac' });
      return { offsetSeconds: index * SEGMENT_SECONDS, text };
    },
  );
  if (transcripts.every((transcript) => transcript.text.trim() === '')) {
    throw new MeetingUserError('녹음에서 받아쓸 말을 찾지 못했어요.');
  }

  await notify('요약하는 중이에요.');
  const { system, prompt } = buildSummaryPrompt(title, transcripts);
  const result = await generateText({ model: getMeetingModels().summary, system, prompt, abortSignal: signal });
  const parts = splitDiscordMessage(finalizeSummary(title, result.text));

  let posted = 0;
  try {
    for (const part of parts) {
      await sendChannelMessage(channelId, part);
      posted += 1;
    }
  } catch (error) {
    console.error('[meetings] Failed to post summary', describeError(error));
    throw new MeetingUserError(
      posted === 0
        ? 'Discord에 요약을 올리지 못했어요. 봇의 채널 권한을 확인해 주세요.'
        : `Discord에 요약을 ${parts.length}개 중 ${posted}개만 올렸어요. 봇의 채널 권한을 확인해 주세요.`,
    );
  }
  return `요약을 <#${channelId}>에 올렸어요.`;
}

/**
 * Deletes the R2 chunks within its own short budget and the local work folder
 * independently of that result. Returns what to tell the user about it.
 */
async function cleanUp(
  storage: MeetingStorageConfig,
  meetingId: string,
  keys: readonly string[],
  workDir: string | undefined,
  budgetMs: number,
): Promise<string> {
  const signal = AbortSignal.timeout(budgetMs);
  const [remote, local] = await Promise.all([
    Promise.allSettled(keys.map((key) => untilAborted(deleteMeetingAudio(storage, key, signal), signal))),
    workDir ? untilAborted(rm(workDir, { recursive: true, force: true }), signal).then(() => true, () => false) : true,
  ]);

  const remaining = remote.filter((result) => result.status === 'rejected').length;
  if (remaining > 0) {
    console.error(
      `[meetings] ${remaining}/${keys.length} chunks left under ${MEETING_AUDIO_PREFIX}${meetingId}/`,
      describeError(remote.find((result) => result.status === 'rejected')?.reason),
    );
  }
  if (!local) {
    console.error(`[meetings] Failed to delete local work folder ${workDir}`);
  }

  if (remaining > 0) {
    return `임시 녹음 조각 ${keys.length}개 중 ${remaining}개를 지우지 못했어요. 저장소 자동 정리 규칙이 있으면 하루 안에 지워지고, 없으면 관리자가 지워야 해요.`;
  }
  if (!local) {
    return '저장소의 임시 녹음 조각은 지웠지만 서버 임시 폴더는 지우지 못했어요. 서버 인스턴스가 내려가면 함께 사라져요.';
  }
  return '임시 녹음 파일은 모두 지웠어요.';
}

/**
 * Runs `run` over `items` with at most `limit` in flight. The first failure
 * aborts the others, and the call settles only after every started task has.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal,
  run: (item: T, index: number, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  const failure = new AbortController();
  const taskSignal = AbortSignal.any([signal, failure.signal]);
  const results = new Array<R>(items.length);
  let next = 0;
  let firstError: { error: unknown } | null = null;

  async function worker() {
    while (!firstError && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await run(items[index], index, taskSignal);
      } catch (error) {
        if (!firstError) {
          firstError = { error };
          failure.abort(error);
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (firstError) throw (firstError as { error: unknown }).error;
  return results;
}
