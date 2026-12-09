import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { flacSampleCount, mixSegment } from './audio-mix';

const hasFfmpeg = Boolean(ffmpegPath && existsSync(ffmpegPath));
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'audio-mix-test-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function opusTrack(name: string, seconds: number, frequency: number): string {
  const path = join(dir, name);
  const result = spawnSync(ffmpegPath as string, [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=${seconds}:sample_rate=48000`,
    '-c:a', 'libopus', '-y', path,
  ]);
  expect(result.status, result.stderr?.toString()).toBe(0);
  return path;
}

test.skipIf(!hasFfmpeg)('each segment is a 16 kHz mono 16-bit FLAC of the mixed tracks, and past-the-end is null', async () => {
  const tracks = [opusTrack('a.opus', 5, 440), opusTrack('b.opus', 3, 660)];

  const samples: Array<number | null> = [];
  for (const start of [0, 2, 4, 6]) {
    const flac = await mixSegment(tracks, join(dir, `seg-${start}.flac`), { startSeconds: start, durationSeconds: 2 });
    samples.push(flac ? flacSampleCount(flac) : null);
  }

  expect(samples).toEqual([32_000, 32_000, 16_000, null]);
  const probe = spawnSync(ffmpegPath as string, ['-hide_banner', '-i', join(dir, 'seg-0.flac')]).stderr.toString();
  expect(probe).toMatch(/Audio: flac, 16000 Hz, mono, s16/);
});

test.skipIf(!hasFfmpeg)('inputs are read as local files only', async () => {
  await expect(
    mixSegment(['http://127.0.0.1:9/track.opus'], join(dir, 'out.flac'), { startSeconds: 0, durationSeconds: 1 }),
  ).rejects.toThrow(/not on whitelist|ffmpeg exited/);
});

test('flacSampleCount reads STREAMINFO and rejects non-FLAC bytes', () => {
  const header = new Uint8Array(42);
  header.set([0x66, 0x4c, 0x61, 0x43]);
  new DataView(header.buffer).setUint32(8 + 14, 48_000);
  expect(flacSampleCount(header)).toBe(48_000);
  expect(flacSampleCount(new Uint8Array(42))).toBe(0);
});
