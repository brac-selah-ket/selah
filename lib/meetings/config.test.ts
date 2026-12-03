import { expect, test } from 'vitest';
import {
  DEFAULT_SUMMARY_MODEL,
  DEFAULT_TRANSCRIBE_MODEL,
  getMeetingModels,
  MeetingConfigError,
  requireMeetingChannelId,
  requireMeetingStorageConfig,
} from './config';

const R2_ENV = {
  CLOUDFLARE_ACCOUNT_ID: 'account',
  R2_ACCESS_KEY_ID: 'access',
  R2_SECRET_ACCESS_KEY: 'secret-value',
  R2_BUCKET_NAME: 'main-bucket',
  R2_PUBLIC_BASE_URL: 'https://assets.example.com',
};

function captureConfigError(run: () => unknown): MeetingConfigError {
  try {
    run();
  } catch (error) {
    if (error instanceof MeetingConfigError) return error;
    throw error;
  }
  throw new Error('expected MeetingConfigError');
}

test('names every missing Discord variable and nothing else', () => {
  const error = captureConfigError(() => requireMeetingChannelId({ DISCORD_BOT_TOKEN: '  ' }));
  expect(error.missing).toEqual(['DISCORD_BOT_TOKEN', 'DISCORD_MEETING_CHANNEL_ID']);
  expect(error.message).toContain('DISCORD_MEETING_CHANNEL_ID');
});

test('returns the meeting channel when Discord is configured', () => {
  expect(requireMeetingChannelId({ DISCORD_BOT_TOKEN: 'token', DISCORD_MEETING_CHANNEL_ID: ' 123 ' })).toBe('123');
});

test('lists missing R2 names without echoing configured values', () => {
  const error = captureConfigError(() =>
    requireMeetingStorageConfig({ R2_SECRET_ACCESS_KEY: 'secret-value', R2_BUCKET_NAME: 'main-bucket' }),
  );
  expect(error.missing).toEqual(['CLOUDFLARE_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_PUBLIC_BASE_URL']);
  expect(error.message).not.toContain('secret-value');
  expect(error.message).not.toContain('main-bucket');
});

test('uses the existing bucket unless a meeting bucket is set', () => {
  expect(requireMeetingStorageConfig(R2_ENV).bucketName).toBe('main-bucket');
  expect(requireMeetingStorageConfig({ ...R2_ENV, R2_MEETING_BUCKET_NAME: 'meetings' }).bucketName).toBe('meetings');
});

test('model defaults can be overridden', () => {
  expect(getMeetingModels({})).toEqual({ transcribe: DEFAULT_TRANSCRIBE_MODEL, summary: DEFAULT_SUMMARY_MODEL });
  expect(getMeetingModels({ MEETING_TRANSCRIBE_MODEL: 'openai/gpt-transcribe', MEETING_SUMMARY_MODEL: 'x/y' })).toEqual({
    transcribe: 'openai/gpt-transcribe',
    summary: 'x/y',
  });
});
