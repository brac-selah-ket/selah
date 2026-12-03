import { requireR2Config, type R2Config } from '@/lib/storage/config';

type Env = Partial<Record<string, string | undefined>>;

export const DEFAULT_TRANSCRIBE_MODEL = 'google/gemini-3.5-transcribe';
export const DEFAULT_SUMMARY_MODEL = 'google/gemini-3.8-flash';

const DISCORD_ENV_NAMES = ['DISCORD_BOT_TOKEN', 'DISCORD_MEETING_CHANNEL_ID'] as const;
// The same names requireR2Config checks, listed so a 503 can name every missing one at once.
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

export function requireMeetingChannelId(env: Env = process.env): string {
  return readRequiredEnv(env, DISCORD_ENV_NAMES).DISCORD_MEETING_CHANNEL_ID;
}

export function requireMeetingStorageConfig(env: Env = process.env): MeetingStorageConfig {
  readRequiredEnv(env, R2_ENV_NAMES);
  const r2 = requireR2Config(env);
  return { r2, bucketName: env.R2_MEETING_BUCKET_NAME?.trim() || r2.bucketName };
}

export function getMeetingModels(env: Env = process.env): { transcribe: string; summary: string } {
  return {
    transcribe: env.MEETING_TRANSCRIBE_MODEL?.trim() || DEFAULT_TRANSCRIBE_MODEL,
    summary: env.MEETING_SUMMARY_MODEL?.trim() || DEFAULT_SUMMARY_MODEL,
  };
}

function readRequiredEnv<const Name extends string>(env: Env, names: readonly Name[]): Record<Name, string> {
  const values = {} as Record<Name, string>;
  const missing: string[] = [];

  for (const name of names) {
    const value = env[name]?.trim();
    if (value) {
      values[name] = value;
    } else {
      missing.push(name);
    }
  }

  if (missing.length > 0) {
    throw new MeetingConfigError(missing);
  }
  return values;
}
