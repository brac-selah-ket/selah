import { spawn } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { unzipSync } from 'fflate';
import { MeetingUserError } from './errors';

// Under the 30 minute limit of Gemini speaker separation, with room to spare.
export const SEGMENT_SECONDS = 25 * 60;
const MAX_TRACKS = 32;
const MAX_EXTRACTED_BYTES = 400 * 1024 * 1024;
const AUDIO_EXTENSIONS = new Set(['.opus', '.ogg', '.oga', '.flac', '.wav', '.aac', '.m4a', '.mp3']);

/**
 * Writes the speaker tracks of a Craig download to `dir`. Files are renamed to
 * track-<n>.<ext>, so a name inside the zip never decides a path on disk.
 */
export async function writeTracks(download: { fileName: string; bytes: Uint8Array }, dir: string): Promise<string[]> {
  await mkdir(dir, { recursive: true });

  const extension = extname(download.fileName).toLowerCase();
  if (AUDIO_EXTENSIONS.has(extension)) {
    const path = join(dir, `track-0${extension}`);
    await writeFile(path, download.bytes);
    return [path];
  }
  if (extension !== '.zip') {
    throw new MeetingUserError('Craig 녹음 파일 형식을 알 수 없어요.');
  }

  let trackCount = 0;
  let extractedBytes = 0;
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(download.bytes, {
      // Sizes are checked before inflating, so an oversized zip is never expanded in memory.
      filter: (file) => {
        if (!AUDIO_EXTENSIONS.has(extname(file.name).toLowerCase())) return false;
        trackCount += 1;
        extractedBytes += file.originalSize;
        return trackCount <= MAX_TRACKS && extractedBytes <= MAX_EXTRACTED_BYTES;
      },
    });
  } catch {
    throw new MeetingUserError('Craig 녹음 파일(zip)을 풀지 못했어요.');
  }

  if (trackCount > MAX_TRACKS || extractedBytes > MAX_EXTRACTED_BYTES) {
    throw new MeetingUserError(
      `트랙이 너무 많거나 커요. 트랙 ${MAX_TRACKS}개, 풀었을 때 ${MAX_EXTRACTED_BYTES / 1024 / 1024}MB까지 처리할 수 있어요.`,
    );
  }
  const names = Object.keys(entries).sort();
  if (names.length === 0) {
    throw new MeetingUserError('녹음 파일에서 오디오 트랙을 찾지 못했어요.');
  }

  const paths: string[] = [];
  for (const [index, name] of names.entries()) {
    const path = join(dir, `track-${index}${extname(name).toLowerCase()}`);
    await writeFile(path, entries[name]);
    paths.push(path);
  }
  return paths;
}

/** Mixes every track into one 16 kHz mono timeline and cuts it into SEGMENT_SECONDS FLAC files. */
export async function mixToSegments(
  tracks: readonly string[],
  outDir: string,
  { signal, segmentSeconds = SEGMENT_SECONDS }: { signal?: AbortSignal; segmentSeconds?: number } = {},
): Promise<string[]> {
  if (!ffmpegPath) {
    throw new Error('ffmpeg-static has no binary for this platform');
  }
  await mkdir(outDir, { recursive: true });

  const args = [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    ...tracks.flatMap((track) => ['-i', track]),
    // normalize=0 keeps each voice at its own level; amix would otherwise divide every track by the track count.
    ...(tracks.length > 1 ? ['-filter_complex', `amix=inputs=${tracks.length}:duration=longest:normalize=0`] : []),
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'flac',
    '-f',
    'segment',
    '-segment_time',
    String(segmentSeconds),
    join(outDir, '%03d.flac'),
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

  return (await readdir(outDir))
    .filter((name) => name.endsWith('.flac'))
    .sort()
    .map((name) => join(outDir, name));
}
