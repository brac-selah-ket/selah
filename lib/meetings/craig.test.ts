import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { CraigApiError, downloadCraigFile, getCraigDurationSeconds, parseCraigLink, waitForCraigOutput } from './craig';
import { MeetingUserError } from './errors';

const LINK = { recordingId: 'AbCdEf1234', key: 'k3y' };
const fetchMock = vi.fn<typeof fetch>();
const sleep = vi.fn(async () => {});

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function job(status: string, extra: Record<string, unknown> = {}) {
  return { job: { status, ...extra } };
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  sleep.mockClear();
});

test('accepts a Craig link from the DM', () => {
  expect(parseCraigLink(' https://craig.horse/rec/AbCdEf1234?key=k3y ')).toEqual(LINK);
  expect(parseCraigLink('https://craig.horse/rec/AbCdEf123456/?key=k3y&delete=x')).toEqual({ recordingId: 'AbCdEf123456', key: 'k3y' });
});

test.each([
  ['plain http', 'http://craig.horse/rec/AbCdEf1234?key=k3y'],
  ['another host', 'https://evil.example/rec/AbCdEf1234?key=k3y'],
  ['a subdomain trick', 'https://craig.horse.evil.example/rec/AbCdEf1234?key=k3y'],
  ['userinfo pointing elsewhere', 'https://craig.horse@evil.example/rec/AbCdEf1234?key=k3y'],
  ['credentials on the host', 'https://user:pass@craig.horse/rec/AbCdEf1234?key=k3y'],
  ['an explicit port', 'https://craig.horse:8443/rec/AbCdEf1234?key=k3y'],
  ['an IP address', 'https://127.0.0.1/rec/AbCdEf1234?key=k3y'],
  ['another path', 'https://craig.horse/api/v1/recordings/AbCdEf1234?key=k3y'],
  ['a path traversal', 'https://craig.horse/rec/../dl/AbCdEf1234?key=k3y'],
  ['a short id', 'https://craig.horse/rec/abc?key=k3y'],
  ['an id with symbols', 'https://craig.horse/rec/AbCdEf12-4?key=k3y'],
  ['no key', 'https://craig.horse/rec/AbCdEf1234'],
  ['a key with symbols', 'https://craig.horse/rec/AbCdEf1234?key=a%2Fb'],
  ['not a URL', 'craig.horse/rec/AbCdEf1234?key=k3y'],
])('rejects %s', (_, input) => {
  expect(parseCraigLink(input)).toBeNull();
});

test('reads the duration without following redirects', async () => {
  fetchMock.mockResolvedValueOnce(json(200, { duration: 3723.5 }));

  expect(await getCraigDurationSeconds(LINK)).toBe(3723.5);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('https://craig.horse/api/v1/recordings/AbCdEf1234/duration?key=k3y');
  expect(init?.redirect).toBe('error');
});

test.each([
  [404, 'no_rec', /찾지 못했어요/],
  [401, 'invalid_key', /key가 맞지 않아요/],
  [404, 'recording_deleted', /이미 지워졌어요/],
  [503, 'kitchen_down', /처리하지 못해요/],
  [500, 'something_new', /실패했어요 \(500, something_new\)/],
])('turns Craig error %s %s into a Korean message', async (status, code, message) => {
  fetchMock.mockResolvedValueOnce(json(status, { error: 'x', code }));

  const error = await getCraigDurationSeconds(LINK).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(CraigApiError);
  expect((error as Error).message).toMatch(message);
});

test('waits out Retry-After on 429 and then succeeds', async () => {
  fetchMock
    .mockResolvedValueOnce(json(429, { code: 'rate_limited' }, { 'Retry-After': '7' }))
    .mockResolvedValueOnce(json(200, { duration: 60 }));

  expect(await getCraigDurationSeconds(LINK, { sleep })).toBe(60);
  expect(sleep).toHaveBeenCalledWith(7000, undefined);
});

test('waits the full Retry-After when it fits in the remaining budget', async () => {
  fetchMock
    .mockResolvedValueOnce(json(429, { code: 'rate_limited' }, { 'Retry-After': '500' }))
    .mockResolvedValueOnce(json(200, { duration: 60 }));

  expect(await getCraigDurationSeconds(LINK, { sleep, now: () => 0, deadlineAt: 600_000 })).toBe(60);
  expect(sleep).toHaveBeenCalledWith(500_000, undefined);
});

test('stops with a retry hint when Retry-After does not fit in the remaining budget', async () => {
  fetchMock.mockResolvedValueOnce(json(429, { code: 'failed_key' }, { 'Retry-After': '500' }));

  await expect(getCraigDurationSeconds(LINK, { sleep, now: () => 0, deadlineAt: 100_000 })).rejects.toThrow(
    'Craig가 9분 뒤에 다시 시도하라고 했어요.',
  );
  expect(sleep).not.toHaveBeenCalled();
});

test('reads Retry-After given as an HTTP date', async () => {
  const now = Date.parse('2026-12-03T10:00:00Z');
  fetchMock
    .mockResolvedValueOnce(json(429, {}, { 'Retry-After': 'Thu, 03 Dec 2026 10:00:30 GMT' }))
    .mockResolvedValueOnce(json(200, { duration: 1 }));

  await getCraigDurationSeconds(LINK, { sleep, now: () => now });
  expect(sleep).toHaveBeenCalledWith(30_000, undefined);
});

test('a rate-limit wait ends as soon as the job deadline aborts', async () => {
  const controller = new AbortController();
  fetchMock.mockResolvedValueOnce(json(429, {}, { 'Retry-After': '300' }));

  const pending = getCraigDurationSeconds(LINK, { signal: controller.signal });
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  controller.abort(new DOMException('deadline', 'TimeoutError'));

  await expect(pending).rejects.toThrow('deadline');
});

test('gives up after repeated 429s with a Korean message', async () => {
  fetchMock.mockImplementation(async () => json(429, { code: 'rate_limited' }, { 'Retry-After': '1' }));

  await expect(getCraigDurationSeconds(LINK, { sleep })).rejects.toThrow(/요청이 너무 많아요/);
  expect(fetchMock).toHaveBeenCalledTimes(4);
});

test('creates a per-speaker opus zip job and polls it until complete', async () => {
  fetchMock
    .mockResolvedValueOnce(json(200, job('queued')))
    .mockResolvedValueOnce(json(200, job('running')))
    .mockResolvedValueOnce(json(200, job('complete', { outputFileName: 'AbCdEf1234-abc.zip', outputSize: 1234 })));

  const output = await waitForCraigOutput(LINK, { sleep, pollIntervalMs: 4000, timeoutMs: 60_000 });

  expect(output).toEqual({ fileName: 'AbCdEf1234-abc.zip', size: 1234 });
  const [, createInit] = fetchMock.mock.calls[0];
  expect(createInit?.method).toBe('POST');
  expect(JSON.parse(String(createInit?.body))).toEqual({ type: 'recording', options: { container: 'zip', format: 'opus' } });
  expect(fetchMock.mock.calls.slice(1).every(([, init]) => init?.method === 'GET')).toBe(true);
  expect(sleep).toHaveBeenCalledTimes(2);
});

test('follows the job that is already running when Craig answers job_exists', async () => {
  fetchMock
    .mockResolvedValueOnce(json(400, { code: 'job_exists' }))
    .mockResolvedValueOnce(json(200, job('complete', { outputFileName: 'AbCdEf1234.zip' })));

  expect((await waitForCraigOutput(LINK, { sleep, pollIntervalMs: 1, timeoutMs: 60_000 })).fileName).toBe('AbCdEf1234.zip');
});

test.each(['error', 'cancelled'])('a %s job is reported to the user', async (status) => {
  fetchMock.mockResolvedValueOnce(json(200, job('queued'))).mockResolvedValueOnce(json(200, job(status)));

  await expect(waitForCraigOutput(LINK, { sleep, pollIntervalMs: 1, timeoutMs: 60_000 })).rejects.toThrow(MeetingUserError);
});

test.each([
  ['another job type', { type: 'avatars' }],
  ['skipped speakers', { type: 'recording', options: { ignoredTracks: [2] } }],
])('refuses to follow a running job with %s', async (_, extra) => {
  fetchMock
    .mockResolvedValueOnce(json(400, { code: 'job_exists' }))
    .mockResolvedValueOnce(json(200, job('running', extra)));

  await expect(waitForCraigOutput(LINK, { sleep, pollIntervalMs: 1, timeoutMs: 60_000 })).rejects.toThrow(
    /다른 작업\(다른 종류이거나 일부 트랙을 뺀 작업\)/,
  );
});

test('stops polling after the timeout', async () => {
  let clock = 0;
  fetchMock.mockImplementation(async () => json(200, job('running')));

  const error = await waitForCraigOutput(LINK, {
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    pollIntervalMs: 4000,
    timeoutMs: 10_000,
  }).catch((caught: unknown) => caught);

  expect((error as Error).message).toMatch(/분 안에 녹음 파일을 만들지 못했어요/);
});

test('refuses an output file name Craig would not serve', async () => {
  fetchMock.mockResolvedValueOnce(json(200, job('complete', { outputFileName: '../etc/passwd' })));

  await expect(waitForCraigOutput(LINK, { sleep, pollIntervalMs: 1, timeoutMs: 60_000 })).rejects.toThrow(MeetingUserError);
});

test('downloads from /dl/ and stops past the size cap', async () => {
  fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3])));
  expect(Array.from(await downloadCraigFile('rec.zip', 10))).toEqual([1, 2, 3]);
  expect(fetchMock.mock.calls[0][0]).toBe('https://craig.horse/dl/rec.zip');
  expect(fetchMock.mock.calls[0][1]?.redirect).toBe('error');

  fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(20)));
  await expect(downloadCraigFile('rec.zip', 10)).rejects.toThrow(/MB를 넘어서/);

  fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(1), { headers: { 'Content-Length': '999' } }));
  await expect(downloadCraigFile('rec.zip', 10)).rejects.toThrow(/MB를 넘어서/);
});
