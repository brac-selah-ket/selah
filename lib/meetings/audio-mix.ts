import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import ffmpegPath from 'ffmpeg-static';

// Under the 30 minute limit of Gemini speaker separation, with room to spare.
export const SEGMENT_SECONDS = 25 * 60;
const SAMPLE_RATE = 16_000;
// 16-bit mono PCM for one segment; FLAC never needs meaningfully more than this.
export const MAX_SEGMENT_BYTES = SEGMENT_SECONDS * SAMPLE_RATE * 2;

/**
 * Mixes every track into one 16 kHz mono 16-bit FLAC covering
 * [startSeconds, startSeconds + durationSeconds). Returns the FLAC bytes, or
 * null when that range is past the end of every track.
 */
export async function mixSegment(
  tracks: readonly string[],
  outPath: string,
  { startSeconds, durationSeconds, signal }: { startSeconds: number; durationSeconds: number; signal?: AbortSignal },
): Promise<Uint8Array | null> {
  if (!ffmpegPath) {
    throw new Error('ffmpeg-static has no binary for this platform');
  }

  const args = [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    '-y',
    // Inputs are local files only; ffmpeg must never follow a URL or playlist reference inside one.
    ...tracks.flatMap((track) => ['-protocol_whitelist', 'file', '-ss', String(startSeconds), '-i', track]),
    // normalize=0 keeps each voice at its own level; amix would otherwise divide every track by the track count.
    ...(tracks.length > 1 ? ['-filter_complex', `amix=inputs=${tracks.length}:duration=longest:normalize=0`] : []),
    '-t',
    String(durationSeconds),
    '-ac',
    '1',
    '-ar',
    String(SAMPLE_RATE),
    '-sample_fmt',
    's16',
    '-c:a',
    'flac',
    outPath,
  ];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegPath as string, args, { stdio: ['ignore', 'ignore', 'pipe'], signal });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with ${code}: ${stderr.trim()}`));
    });
  });

  const flac = new Uint8Array(await readFile(outPath));
  return flacSampleCount(flac) > 0 ? flac : null;
}

/** Total samples from the FLAC STREAMINFO block, which ffmpeg fills in when it closes the file. */
export function flacSampleCount(flac: Uint8Array): number {
  const isFlac = flac.byteLength >= 26 && String.fromCharCode(...flac.subarray(0, 4)) === 'fLaC';
  if (!isFlac) return 0;
  const view = new DataView(flac.buffer, flac.byteOffset, flac.byteLength);
  const streamInfo = 8;
  return (view.getUint8(streamInfo + 13) & 0x0f) * 2 ** 32 + view.getUint32(streamInfo + 14);
}
