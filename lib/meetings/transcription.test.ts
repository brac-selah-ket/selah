import { afterEach, expect, test, vi } from 'vitest';

const ai = vi.hoisted(() => ({ transcribe: vi.fn() }));
vi.mock('ai', () => ({ experimental_transcribe: ai.transcribe }));
vi.mock('@ai-sdk/gateway', () => ({ gateway: { transcriptionModel: (id: string) => ({ id }) } }));

const { getTranscriptionEngine } = await import('./transcription');
const { MeetingUserError } = await import('./errors');

afterEach(() => {
  vi.clearAllMocks();
});

test('defaults to the AI Gateway engine with the configured model and passes the abort signal', async () => {
  ai.transcribe.mockResolvedValue({ text: '안녕하세요', segments: [] });
  const signal = new AbortController().signal;
  const audio = new Uint8Array([1, 2, 3]);

  const result = await getTranscriptionEngine({}).transcribe(audio, { signal, mediaType: 'audio/flac' });

  expect(result).toEqual({ text: '안녕하세요' });
  expect(ai.transcribe).toHaveBeenCalledWith({
    model: { id: 'google/gemini-3.5-transcribe' },
    audio,
    maxRetries: 1,
    abortSignal: signal,
  });
});

test('MEETING_TRANSCRIBE_ENGINE=gateway and MEETING_TRANSCRIBE_MODEL pick the gateway model', async () => {
  ai.transcribe.mockResolvedValue({ text: '' });

  await getTranscriptionEngine({ MEETING_TRANSCRIBE_ENGINE: ' gateway ', MEETING_TRANSCRIBE_MODEL: 'openai/gpt-transcribe' }).transcribe(
    new Uint8Array(),
    { signal: new AbortController().signal, mediaType: 'audio/flac' },
  );

  expect(ai.transcribe.mock.calls[0][0].model).toEqual({ id: 'openai/gpt-transcribe' });
});

test.each(['clova', 'toString', '__proto__'])('an unknown engine %j is refused without echoing the value', (name) => {
  const error = (() => {
    try {
      getTranscriptionEngine({ MEETING_TRANSCRIBE_ENGINE: name });
    } catch (caught) {
      return caught;
    }
  })();

  expect(error).toBeInstanceOf(MeetingUserError);
  expect((error as Error).message).toBe('MEETING_TRANSCRIBE_ENGINE에 지원하지 않는 값이 들어 있어요. 쓸 수 있는 값: gateway');
});
