import { MeetingUserError } from './errors';

// Craig's web page API (apps/ferret in github.com/CraigChat/craig). It is not a
// documented public API, so every response shape here is read defensively.
const CRAIG_ORIGIN = 'https://craig.horse';
const CRAIG_HOST = 'craig.horse';
const RECORDING_ID_PATTERN = /^[A-Za-z0-9]{10,12}$/;
const KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// The same rule Craig's /dl/[file] route applies to file names.
const DOWNLOAD_FILE_PATTERN = /^[\w-]+(?:\.[a-z0-9]+)+$/;

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RATE_LIMIT_RETRIES = 3;
const DEFAULT_RETRY_AFTER_SECONDS = 5;

// Free recordings have no features, which rules out the single-file mix and mp3.
const RECORDING_JOB_BODY = { type: 'recording', options: { container: 'zip', format: 'opus' } };

const CRAIG_ERROR_MESSAGES: Record<string, string> = {
  no_rec: 'Craig에서 녹음을 찾지 못했어요. 링크를 다시 확인해 주세요.',
  invalid_rec: 'Craig에서 녹음을 찾지 못했어요. 링크를 다시 확인해 주세요.',
  no_key: '링크에 key가 없어요. Craig가 DM으로 보낸 링크를 그대로 붙여 주세요.',
  invalid_key: '링크의 key가 맞지 않아요. Craig가 DM으로 보낸 링크를 그대로 붙여 주세요.',
  recording_deleted: '이 녹음은 Craig에서 이미 지워졌어요.',
  rec_no_data: '녹음에 소리 데이터가 없어요.',
  kitchen_down: 'Craig 서버가 지금 녹음을 처리하지 못해요. 잠시 뒤 다시 해 주세요.',
  rate_limited: 'Craig에 요청이 너무 많아요. 잠시 뒤 다시 해 주세요.',
};

export interface CraigLink {
  recordingId: string;
  key: string;
}

export interface CraigOutput {
  fileName: string;
  size?: number;
}

export interface CraigDeps {
  signal?: AbortSignal;
  /** Epoch ms after which no wait may end. A longer Retry-After ends the job with a retry hint instead. */
  deadlineAt?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

interface CraigJob {
  status?: string;
  type?: string;
  options?: { ignoredTracks?: number[] };
  outputFileName?: string;
  outputSize?: number;
}

export class CraigApiError extends MeetingUserError {
  constructor(readonly status: number, readonly code: string | undefined) {
    super((code && CRAIG_ERROR_MESSAGES[code]) ?? `Craig 요청이 실패했어요 (${status}${code ? `, ${code}` : ''}).`);
    this.name = 'CraigApiError';
  }
}

/** Accepts only https://craig.horse/rec/<id>?key=<key>, so the server never fetches a URL a user picked. */
export function parseCraigLink(input: string): CraigLink | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }

  if (url.protocol !== 'https:' || url.hostname !== CRAIG_HOST || url.port || url.username || url.password) {
    return null;
  }

  const recordingId = /^\/rec\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  const key = url.searchParams.get('key');
  if (!recordingId || !RECORDING_ID_PATTERN.test(recordingId) || !key || !KEY_PATTERN.test(key)) {
    return null;
  }
  return { recordingId, key };
}

export async function getCraigDurationSeconds(link: CraigLink, deps: CraigDeps = {}): Promise<number> {
  const body = await craigApi<{ duration?: unknown }>(link, '/duration', 'GET', deps);
  if (typeof body.duration !== 'number' || !Number.isFinite(body.duration)) {
    throw new MeetingUserError('Craig에서 녹음 길이를 읽지 못했어요.');
  }
  return body.duration;
}

/**
 * Starts a per-speaker zip job and polls it until Craig finishes. A job already
 * running for this recording (someone opened the download page) is followed instead.
 */
export async function waitForCraigOutput(
  link: CraigLink,
  { pollIntervalMs, timeoutMs, ...deps }: CraigDeps & { pollIntervalMs: number; timeoutMs: number },
): Promise<CraigOutput> {
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const startedAt = now();

  let job: CraigJob | null | undefined;
  try {
    job = (await craigApi<{ job?: CraigJob }>(link, '/job', 'POST', deps, RECORDING_JOB_BODY)).job;
  } catch (error) {
    if (!(error instanceof CraigApiError && error.code === 'job_exists')) throw error;
  }

  for (;;) {
    if (job) assertSummarizableJob(job);
    if (job?.status === 'complete') {
      if (!job.outputFileName || !DOWNLOAD_FILE_PATTERN.test(job.outputFileName)) {
        throw new MeetingUserError('Craig가 알 수 없는 파일 이름을 돌려줬어요.');
      }
      return { fileName: job.outputFileName, size: job.outputSize };
    }
    if (job?.status === 'error' || job?.status === 'cancelled') {
      throw new MeetingUserError('Craig가 녹음 파일을 만들지 못했어요. 잠시 뒤 다시 해 주세요.');
    }
    if (now() - startedAt > timeoutMs) {
      throw new MeetingUserError(
        `Craig가 ${Math.round(timeoutMs / 60_000)}분 안에 녹음 파일을 만들지 못했어요. 잠시 뒤 같은 링크로 다시 해 주세요.`,
      );
    }

    await sleep(pollIntervalMs, deps.signal);
    job = (await craigApi<{ job?: CraigJob | null }>(link, '/job', 'GET', deps)).job;
    if (!job) {
      throw new MeetingUserError('Craig 작업이 사라졌어요. 다시 해 주세요.');
    }
  }
}

// A job someone started from Craig's download page may cover other content or skip speakers.
function assertSummarizableJob(job: CraigJob): void {
  if ((job.type && job.type !== 'recording') || (job.options?.ignoredTracks?.length ?? 0) > 0) {
    throw new MeetingUserError(
      'Craig 내려받기 페이지에서 다른 작업(다른 종류이거나 일부 트랙을 뺀 작업)이 진행 중이에요. 그 작업이 끝난 뒤 다시 해 주세요.',
    );
  }
}

export async function downloadCraigFile(fileName: string, maxBytes: number, deps: CraigDeps = {}): Promise<Uint8Array> {
  if (!DOWNLOAD_FILE_PATTERN.test(fileName)) {
    throw new MeetingUserError('Craig가 알 수 없는 파일 이름을 돌려줬어요.');
  }

  const tooLarge = () =>
    new MeetingUserError(`녹음 파일이 ${Math.round(maxBytes / 1024 / 1024)}MB를 넘어서 처리할 수 없어요.`);
  const response = await fetch(`${CRAIG_ORIGIN}/dl/${fileName}`, { redirect: 'error', signal: deps.signal });
  if (!response.ok || !response.body) {
    throw new MeetingUserError(`Craig에서 녹음 파일을 내려받지 못했어요 (${response.status}).`);
  }
  if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
    await response.body.cancel();
    throw tooLarge();
  }

  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    parts.push(value);
  }

  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

async function craigApi<T>(
  link: CraigLink,
  path: '/duration' | '/job',
  method: 'GET' | 'POST',
  deps: CraigDeps,
  body?: unknown,
): Promise<T> {
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const url = `${CRAIG_ORIGIN}/api/v1/recordings/${link.recordingId}${path}?key=${encodeURIComponent(link.key)}`;

  for (let attempt = 0; ; attempt += 1) {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout,
    });

    if (response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      const waitMs = retryAfterMs(response.headers.get('retry-after'), now());
      if (deps.deadlineAt !== undefined && now() + waitMs > deps.deadlineAt) {
        throw new MeetingUserError(
          `Craig가 ${Math.ceil(waitMs / 60_000)}분 뒤에 다시 시도하라고 했어요. 그때 같은 링크로 다시 해 주세요.`,
        );
      }
      await sleep(waitMs, deps.signal);
      continue;
    }

    const payload = (await response.json().catch(() => null)) as (T & { code?: unknown }) | null;
    if (!response.ok || payload === null) {
      throw new CraigApiError(response.status, typeof payload?.code === 'string' ? payload.code : undefined);
    }
    return payload;
  }
}

/** Retry-After as seconds or an HTTP date. Craig sends seconds. */
function retryAfterMs(header: string | null, nowMs: number): number {
  const seconds = Number(header);
  if (header && Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  const date = header ? Date.parse(header) : NaN;
  if (Number.isFinite(date) && date > nowMs) return date - nowMs;
  return DEFAULT_RETRY_AFTER_SECONDS * 1000;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
