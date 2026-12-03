import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { MeetingUserError } from './errors';
import { MAX_TRACKS, writeTracks } from './zip-tracks';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'zip-tracks-test-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function directory(zip: Uint8Array) {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = zip.byteLength - 22;
  while (view.getUint32(eocd, true) !== 0x06054b50) eocd -= 1;
  return { view, eocd, offset: view.getUint32(eocd + 16, true), size: view.getUint32(eocd + 12, true) };
}

/** Rewrites the uncompressed size both headers declare, as a hostile zip would. */
function forgeDeclaredSize(zip: Uint8Array, size: number): Uint8Array {
  const forged = zip.slice();
  const { view, offset } = directory(forged);
  view.setUint32(offset + 24, size, true);
  view.setUint32(view.getUint32(offset + 42, true) + 22, size, true);
  return forged;
}

/** Appends a second central directory record pointing at the first entry's data. */
function duplicateFirstEntry(zip: Uint8Array): Uint8Array {
  const { view, eocd, offset } = directory(zip);
  const recordLength = 46 + view.getUint16(offset + 28, true) + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
  const record = zip.slice(offset, offset + recordLength);
  const end = zip.slice(eocd);
  const endView = new DataView(end.buffer);
  endView.setUint16(8, endView.getUint16(8, true) + 1, true);
  endView.setUint16(10, endView.getUint16(10, true) + 1, true);
  endView.setUint32(12, endView.getUint32(12, true) + recordLength, true);

  const out = new Uint8Array(eocd + recordLength + end.byteLength);
  out.set(zip.subarray(0, eocd), 0);
  out.set(record, eocd);
  out.set(end, eocd + recordLength);
  return out;
}

const stored = (bytes: Uint8Array) => [bytes, { level: 0 as const }] as [Uint8Array, { level: 0 }];

test('entries are written under generated names and non-audio files are skipped', async () => {
  const zip = zipSync({
    '../../escape.opus': new Uint8Array([1, 2, 3]),
    '2-someone.ogg': new Uint8Array([4, 5]),
    'info.txt': new Uint8Array([6]),
  });

  const tracks = await writeTracks({ fileName: 'abc.zip', bytes: zip }, join(dir, 'tracks'));

  expect(tracks).toEqual([join(dir, 'tracks', 'track-0.opus'), join(dir, 'tracks', 'track-1.ogg')]);
  expect(Array.from(await readFile(tracks[0]))).toEqual([1, 2, 3]);
  expect(await readdir(dir)).toEqual(['tracks']);
});

test('a zip without audio tracks is refused', async () => {
  const zip = zipSync({ 'info.txt': new Uint8Array([1]) });

  await expect(writeTracks({ fileName: 'abc.zip', bytes: zip }, join(dir, 'tracks'))).rejects.toThrow(MeetingUserError);
});

test('a stored entry that declares 1 byte but holds 1024 is limited by the bytes actually written', async () => {
  const zip = forgeDeclaredSize(zipSync({ 'track.opus': stored(new Uint8Array(1024)) }), 1);

  await expect(
    writeTracks({ fileName: 'abc.zip', bytes: zip }, join(dir, 'tracks'), { maxExtractedBytes: 512 }),
  ).rejects.toThrow(/MiB를 넘어서/);
});

test('a deflated entry is limited while inflating, whatever size it declares', async () => {
  const bomb = forgeDeclaredSize(zipSync({ 'track.opus': [new Uint8Array(4 * 1024 * 1024), { level: 9 }] }), 1);
  expect(bomb.byteLength).toBeLessThan(64 * 1024);

  await expect(
    writeTracks({ fileName: 'abc.zip', bytes: bomb }, join(dir, 'tracks'), { maxExtractedBytes: 1024 * 1024 }),
  ).rejects.toThrow(/MiB를 넘어서/);

  const [track] = await writeTracks({ fileName: 'abc.zip', bytes: bomb }, join(dir, 'ok'), { maxExtractedBytes: 8 * 1024 * 1024 });
  expect((await stat(track)).size).toBe(4 * 1024 * 1024);
});

test('two directory entries sharing one data range are refused', async () => {
  const zip = duplicateFirstEntry(zipSync({ 'track.opus': stored(new Uint8Array(100)) }));

  await expect(writeTracks({ fileName: 'abc.zip', bytes: zip }, join(dir, 'tracks'))).rejects.toThrow(/풀지 못했어요/);
});

test(`more than ${MAX_TRACKS} tracks are refused`, async () => {
  const files = Object.fromEntries(Array.from({ length: MAX_TRACKS + 1 }, (_, i) => [`${i}.opus`, new Uint8Array([i])]));

  await expect(writeTracks({ fileName: 'abc.zip', bytes: zipSync(files) }, join(dir, 'tracks'))).rejects.toThrow(
    new RegExp(`트랙 ${MAX_TRACKS}개까지`),
  );
});

test('a single-file Craig output counts against the same limit', async () => {
  await expect(
    writeTracks({ fileName: 'abc.flac', bytes: new Uint8Array(10) }, join(dir, 'tracks'), { maxExtractedBytes: 5 }),
  ).rejects.toThrow(MeetingUserError);
  expect(await writeTracks({ fileName: 'abc.flac', bytes: new Uint8Array(10) }, join(dir, 'ok'))).toEqual([
    join(dir, 'ok', 'track-0.flac'),
  ]);
});
