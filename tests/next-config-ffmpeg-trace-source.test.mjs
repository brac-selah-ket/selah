import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const NEXT_CONFIG = new URL('../next.config.ts', import.meta.url);

// A glob through the `node_modules/ffmpeg-static` symlink puts files beneath a symlink entry in the
// function zip, and Vercel rejects the production deployment with invalid_zip_file.
test('ffmpeg is traced only through the real pnpm store path', async () => {
  const source = await readFile(NEXT_CONFIG, 'utf8');
  const globs = [...source.matchAll(/^\s*'(\.\/node_modules\/[^']*ffmpeg[^']*)',?\s*$/gm)].map((m) => m[1]);

  assert.ok(globs.length > 0, 'the ffmpeg binary must stay listed in outputFileTracingIncludes');
  for (const glob of globs) {
    assert.ok(
      glob.startsWith('./node_modules/.pnpm/'),
      `${glob} goes through a pnpm symlink; list the real ./node_modules/.pnpm/... path`,
    );
  }
});
