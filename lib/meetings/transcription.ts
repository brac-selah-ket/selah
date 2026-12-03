import { gateway } from '@ai-sdk/gateway';
import { experimental_transcribe as transcribe } from 'ai';
import { getMeetingModels } from './config';
import { MeetingUserError } from './errors';

type Env = Partial<Record<string, string | undefined>>;

/** Speech-to-text for one meeting chunk. Implementations must stop when `signal` aborts. */
export interface TranscriptionEngine {
  transcribe(audio: Uint8Array, options: { signal: AbortSignal; mediaType: string }): Promise<{ text: string }>;
}

const DEFAULT_ENGINE = 'gateway';

const ENGINES: Record<string, (env: Env) => TranscriptionEngine> = {
  gateway: (env) => gatewayEngine(getMeetingModels(env).transcribe),
};

/** Picks the engine named by MEETING_TRANSCRIBE_ENGINE, `gateway` when unset. */
export function getTranscriptionEngine(env: Env = process.env): TranscriptionEngine {
  const name = env.MEETING_TRANSCRIBE_ENGINE?.trim() || DEFAULT_ENGINE;
  if (!Object.hasOwn(ENGINES, name)) {
    throw new MeetingUserError(
      `MEETING_TRANSCRIBE_ENGINE에 지원하지 않는 값이 들어 있어요. 쓸 수 있는 값: ${Object.keys(ENGINES).join(', ')}`,
    );
  }
  return ENGINES[name](env);
}

// Vercel AI Gateway; the AI SDK reads the media type from the audio bytes itself.
function gatewayEngine(model: string): TranscriptionEngine {
  return {
    async transcribe(audio, { signal }) {
      const result = await transcribe({
        model: gateway.transcriptionModel(model),
        audio,
        maxRetries: 1,
        abortSignal: signal,
      });
      return { text: result.text };
    },
  };
}
