import { requireR2Config, type R2Config } from '@/lib/storage/config';

type Env = Partial<Record<string, string | undefined>>;

export const DEFAULT_TRANSCRIBE_MODEL = 'google/gemini-3.5-transcribe';
export const DEFAULT_SUMMARY_MODEL = 'google/gemini-3.8-flash';

// The same names requireR2Config checks, listed so the reply can name every missing one at once.
const R2_ENV_NAMES = [
  'CLOUDFLARE_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET_NAME',
  'R2_PUBLIC_BASE_URL',
] as const;

export class MeetingConfigError extends Error {
  constructor(readonly missing: readonly string[]) {
    super(`회의 요약 설정이 빠져 있어요: ${missing.join(', ')}. 관리자에게 환경 변수 설정을 부탁해 주세요.`);
    this.name = 'MeetingConfigError';
  }
}

export interface MeetingStorageConfig {
  r2: R2Config;
  bucketName: string;
}

export interface MeetingSummaryConfig {
  storage: MeetingStorageConfig;
  /** DISCORD_MEETING_CHANNEL_ID, or the channel the command ran in when it is unset. */
  channelId: string;
}

export function requireMeetingSummaryConfig(env: Env, invokingChannelId: string | undefined): MeetingSummaryConfig {
  const channelId = env.DISCORD_MEETING_CHANNEL_ID?.trim() || invokingChannelId;
  const missing = [
    ...(env.DISCORD_BOT_TOKEN?.trim() ? [] : ['DISCORD_BOT_TOKEN']),
    ...(channelId ? [] : ['DISCORD_MEETING_CHANNEL_ID']),
    ...R2_ENV_NAMES.filter((name) => !env[name]?.trim()),
  ];
  if (missing.length > 0 || !channelId) {
    throw new MeetingConfigError(missing);
  }

  const r2 = requireR2Config(env);
  return {
    storage: { r2, bucketName: env.R2_MEETING_BUCKET_NAME?.trim() || r2.bucketName },
    channelId,
  };
}

export function getMeetingModels(env: Env = process.env): { transcribe: string; summary: string } {
  return {
    transcribe: env.MEETING_TRANSCRIBE_MODEL?.trim() || DEFAULT_TRANSCRIBE_MODEL,
    summary: env.MEETING_SUMMARY_MODEL?.trim() || DEFAULT_SUMMARY_MODEL,
  };
}
