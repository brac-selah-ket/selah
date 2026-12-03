import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  experimental: {
    serverActions: {
      bodySizeLimit: '50mb',
    },
  },
  // ffmpeg-static finds its binary next to its own index.js, so it must stay unbundled,
  // and file tracing cannot see the binary, so it is listed for the route that runs it.
  // List only the real pnpm store path. `./node_modules/ffmpeg-static/ffmpeg` goes through the
  // `node_modules/ffmpeg-static` symlink, which puts files beneath a symlink entry in the
  // function zip and makes Vercel reject it (invalid_zip_file).
  serverExternalPackages: ['ffmpeg-static'],
  outputFileTracingIncludes: {
    '/api/discord/interactions': [
      './node_modules/.pnpm/ffmpeg-static@*/node_modules/ffmpeg-static/ffmpeg',
    ],
  },
};

export default nextConfig;
