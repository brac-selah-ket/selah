import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { MeetingUserError } from './errors';
import { mixToSegments, writeTracks } from './audio-mix';

const hasFfmpeg = Boolean(ffmpegPath && existsSync(ffmpegPath));
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'audio-mix-test-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function makeOpusTrack(seconds: number, frequency: number): Uint8Array {
  const path = join(dir, `source-${frequency}.opus`);
  const result = spawnSync(ffmpegPath as string, [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=${seconds}:sample_rate=48000`,
    '-c:a', 'libopus', '-y', path,
  ]);
  expect(result.status, result.stderr?.toString()).toBe(0);
  return new Uint8Array(readFileSync(path));
}

function probe(path: string): string {
  return spawnSync(ffmpegPath as string, ['-hide_banner', '-i', path]).stderr.toString();
}

test('zip entries are written under generated names and non-audio files are skipped', async () => {
  const zip = zipSync({
    '../../escape.opus': new Uint8Array([1, 2, 3]),
    '2-someone.ogg': new Uint8Array([4, 5]),
    'info.txt': new Uint8Array([6]),
  });

  const tracks = await writeTracks({ fileName: 'abc.zip', bytes: zip }, join(dir, 'tracks'));

  expect(tracks).toEqual([join(dir, 'tracks', 'track-0.opus'), join(dir, 'tracks', 'track-1.ogg')]);
  expect(Array.from(await readFile(tracks[0]))).toEqual([1, 2, 3]);
});

test('a zip without audio tracks is refused with a Korean message', async () => {
  const zip = zipSync({ 'info.txt': new Uint8Array([1]) });

  await expect(writeTracks({ fileName: 'abc.zip', bytes: zip }, join(dir, 'tracks'))).rejects.toThrow(MeetingUserError);
});

test.skipIf(!hasFfmpeg)('speaker tracks are mixed into 16 kHz mono FLAC segments covering the longest track', async () => {
  const zip = zipSync({ '1-alice.opus': makeOpusTrack(5, 440), '2-bob.opus': makeOpusTrack(3, 660) });
  const tracks = await writeTracks({ fileName: 'abc.zip', bytes: zip }, join(dir, 'tracks'));

  const segments = await mixToSegments(tracks, join(dir, 'segments'), { segmentSeconds: 2 });

  expect(segments.map((path) => path.slice(-8))).toEqual(['000.flac', '001.flac', '002.flac']);
  for (const segment of segments) {
    expect(probe(segment)).toMatch(/Audio: flac, 16000 Hz, mono/);
  }
});
