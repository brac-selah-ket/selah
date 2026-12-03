export const MEETING_SAMPLE_RATE = 16_000;
// Gemini speaker separation stops at 30 minutes per request, so chunks stay well under it.
export const MAX_CHUNK_SECONDS = 25 * 60;
export const MAX_MEETING_SECONDS = 3 * 60 * 60;
export const MAX_CHUNK_COUNT = Math.ceil(MAX_MEETING_SECONDS / MAX_CHUNK_SECONDS);

export interface AudioChunk {
  index: number;
  startSample: number;
  /** Exclusive. */
  endSample: number;
  offsetSeconds: number;
}

export class MeetingAudioError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MeetingAudioError';
  }
}

export function assertMeetingDuration(durationSeconds: number): void {
  if (durationSeconds > MAX_MEETING_SECONDS) {
    const minutes = Math.ceil(durationSeconds / 60);
    throw new MeetingAudioError(
      `녹음 길이가 약 ${minutes}분이에요. 한 번에 최대 ${MAX_MEETING_SECONDS / 3600}시간까지 처리할 수 있으니 파일을 나눠서 올려 주세요.`,
    );
  }
}

/**
 * Splits a recording into equal chunks no longer than MAX_CHUNK_SECONDS, so the
 * last chunk is never a few-second sliver.
 */
export function planAudioChunks(totalSamples: number, sampleRate = MEETING_SAMPLE_RATE): AudioChunk[] {
  if (!Number.isFinite(totalSamples) || totalSamples <= 0) {
    throw new MeetingAudioError('녹음에서 소리를 찾지 못했어요. 다른 파일을 골라 주세요.');
  }
  assertMeetingDuration(totalSamples / sampleRate);

  const chunkCount = Math.ceil(totalSamples / (MAX_CHUNK_SECONDS * sampleRate));
  const chunkSamples = Math.ceil(totalSamples / chunkCount);

  return Array.from({ length: chunkCount }, (_, index) => {
    const startSample = index * chunkSamples;
    return {
      index,
      startSample,
      endSample: Math.min(totalSamples, startSample + chunkSamples),
      offsetSeconds: startSample / sampleRate,
    };
  });
}

export function downmixToMono(channels: readonly Float32Array[], startSample: number, endSample: number): Float32Array {
  const mono = new Float32Array(endSample - startSample);
  if (channels.length === 0) return mono;

  for (const channel of channels) {
    const slice = channel.subarray(startSample, endSample);
    for (let i = 0; i < slice.length; i += 1) {
      mono[i] += slice[i] / channels.length;
    }
  }
  return mono;
}
