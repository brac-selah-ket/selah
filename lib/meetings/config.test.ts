import { expect, test } from 'vitest';
import {
  DEFAULT_SUMMARY_MODEL,
  DEFAULT_TRANSCRIBE_MODEL,
  getMeetingModels,
  MeetingConfigError,
  requireMeetingSummaryConfig,
} from './config';

const ENV = {
  DISCORD_BOT_TOKEN: 'token-value',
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

test('names every missing variable without echoing configured values', () => {
  const error = captureConfigError(() =>
    requireMeetingSummaryConfig({ R2_SECRET_ACCESS_KEY: 'secret-value', R2_BUCKET_NAME: 'main-bucket' }, undefined),
  );

  expect(error.missing).toEqual([
    'DISCORD_BOT_TOKEN',
    'DISCORD_MEETING_CHANNEL_ID',
    'CLOUDFLARE_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_PUBLIC_BASE_URL',
  ]);
  expect(error.message).not.toContain('secret-value');
  expect(error.message).not.toContain('main-bucket');
});

test('posts to the meeting channel, or to the channel the command ran in when none is set', () => {
  expect(requireMeetingSummaryConfig({ ...ENV, DISCORD_MEETING_CHANNEL_ID: ' 111 ' }, '222').channelId).toBe('111');
  expect(requireMeetingSummaryConfig(ENV, '222').channelId).toBe('222');
});

test('uses the existing bucket unless a meeting bucket is set', () => {
  expect(requireMeetingSummaryConfig(ENV, '1').storage.bucketName).toBe('main-bucket');
  expect(requireMeetingSummaryConfig({ ...ENV, R2_MEETING_BUCKET_NAME: 'meetings' }, '1').storage.bucketName).toBe('meetings');
});

test('model defaults can be overridden', () => {
  expect(getMeetingModels({})).toEqual({ transcribe: DEFAULT_TRANSCRIBE_MODEL, summary: DEFAULT_SUMMARY_MODEL });
  expect(getMeetingModels({ MEETING_TRANSCRIBE_MODEL: 'openai/gpt-transcribe', MEETING_SUMMARY_MODEL: 'x/y' })).toEqual({
    transcribe: 'openai/gpt-transcribe',
    summary: 'x/y',
  });
});
