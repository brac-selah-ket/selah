import {
  assertMeetingDuration,
  downmixToMono,
  MEETING_SAMPLE_RATE,
  MeetingAudioError,
  planAudioChunks,
} from '@/lib/meetings/audio-chunks';
import type { ChunkTranscript } from '@/lib/meetings/summary';
import { encodeWav } from '@/lib/meetings/wav';

export type MeetingProgress =
  | { step: 'decoding' }
  | { step: 'uploading' | 'transcribing'; chunk: number; total: number }
  | { step: 'summarizing' };

interface UploadUrlData {
  meetingId: string;
  key: string;
  uploadUrl: string;
  contentType: string;
}

interface SummaryData {
  summary: string;
  messageCount: number;
}

/** A failed meeting API call; `summary` is set when the summary exists but did not reach Discord. */
export class MeetingApiError extends Error {
  constructor(message: string, readonly summary?: string) {
    super(message);
    this.name = 'MeetingApiError';
  }
}

const DURATION_PROBE_TIMEOUT_MS = 10_000;

export async function postMeetingApi<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal,
  });

  const payload = (await response.json().catch(() => null)) as
    | { success: boolean; error?: string; data?: T & { summary?: string } }
    | null;

  if (!response.ok || !payload?.success || payload.data === undefined) {
    throw new MeetingApiError(payload?.error ?? `요청이 실패했어요 (${response.status}).`, payload?.data?.summary);
  }
  return payload.data;
}

export async function runMeetingPipeline({
  file,
  title,
  signal,
  onProgress,
}: {
  file: File;
  title: string;
  signal: AbortSignal;
  onProgress: (progress: MeetingProgress) => void;
}): Promise<SummaryData> {
  onProgress({ step: 'decoding' });

  // Reject an over-long file from its metadata before decoding allocates memory for all of it.
  const declaredSeconds = await readAudioDurationSeconds(file);
  if (declaredSeconds !== null) assertMeetingDuration(declaredSeconds);

  const audio = await decodeMeetingAudio(file);
  signal.throwIfAborted();

  const chunks = planAudioChunks(audio.length, audio.sampleRate);
  const channels = Array.from({ length: audio.numberOfChannels }, (_, channel) => audio.getChannelData(channel));
  const uploadedKeys: string[] = [];
  const transcripts: ChunkTranscript[] = [];
  let meetingId: string | undefined;

  try {
    for (const chunk of chunks) {
      signal.throwIfAborted();
      const position = { chunk: chunk.index + 1, total: chunks.length };

      onProgress({ step: 'uploading', ...position });
      const wav = encodeWav(downmixToMono(channels, chunk.startSample, chunk.endSample), audio.sampleRate);
      const upload = await postMeetingApi<UploadUrlData>(
        '/api/meetings/upload-url',
        { meetingId, index: chunk.index, byteLength: wav.byteLength },
        signal,
      );
      meetingId = upload.meetingId;
      uploadedKeys.push(upload.key);
      await putAudio(upload, wav, signal);

      onProgress({ step: 'transcribing', ...position });
      transcripts.push(
        await postMeetingApi<ChunkTranscript>(
          '/api/meetings/transcribe',
          { key: upload.key, index: chunk.index, offsetSeconds: chunk.offsetSeconds },
          signal,
        ),
      );
    }
  } catch (error) {
    // The transcribe route already deletes what it read; deleting again is harmless.
    cleanupMeetingAudio(uploadedKeys);
    throw error;
  }

  onProgress({ step: 'summarizing' });
  return postMeetingApi<SummaryData>(
    '/api/meetings/summarize',
    { title, transcripts: transcripts.map(({ index, offsetSeconds, text }) => ({ index, offsetSeconds, text })) },
    signal,
  );
}

async function putAudio(upload: UploadUrlData, wav: ArrayBuffer, signal: AbortSignal): Promise<void> {
  let response: Response;
  try {
    response = await fetch(upload.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': upload.contentType },
      body: wav,
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new MeetingApiError('녹음 조각을 저장소에 올리지 못했어요. 네트워크를 확인하고 다시 시도해 주세요.');
  }
  if (!response.ok) {
    throw new MeetingApiError(`녹음 조각을 저장소에 올리지 못했어요 (${response.status}).`);
  }
}

function cleanupMeetingAudio(keys: string[]): void {
  if (keys.length === 0) return;
  // Not tied to the abort signal: a cancel must still clean up.
  void fetch('/api/meetings/cleanup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keys }),
    keepalive: true,
  }).catch(() => undefined);
}

async function decodeMeetingAudio(file: File): Promise<AudioBuffer> {
  const bytes = await file.arrayBuffer();
  // Decoding in a 16 kHz context resamples on the way in, so the full-rate audio is never held in memory.
  const context = new OfflineAudioContext(1, 1, MEETING_SAMPLE_RATE);
  try {
    return await context.decodeAudioData(bytes);
  } catch {
    throw new MeetingAudioError('이 녹음 파일을 열지 못했어요. mp3, m4a, wav, ogg, flac, webm, aac 파일인지 확인해 주세요.');
  }
}

function readAudioDurationSeconds(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = document.createElement('audio');

    const finish = (seconds: number | null) => {
      clearTimeout(timer);
      audio.removeAttribute('src');
      URL.revokeObjectURL(url);
      resolve(seconds);
    };
    const timer = setTimeout(() => finish(null), DURATION_PROBE_TIMEOUT_MS);

    audio.preload = 'metadata';
    audio.onloadedmetadata = () => finish(Number.isFinite(audio.duration) ? audio.duration : null);
    audio.onerror = () => finish(null);
    audio.src = url;
  });
}
