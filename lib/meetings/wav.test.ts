import { expect, test } from 'vitest';
import { MAX_CHUNK_WAV_BYTES, WAV_HEADER_BYTES, encodeWav } from './wav';

function ascii(view: DataView, offset: number, length: number) {
  return String.fromCharCode(...Array.from({ length }, (_, i) => view.getUint8(offset + i)));
}

test('writes a 16-bit mono PCM WAV header', () => {
  const buffer = encodeWav(new Float32Array(10), 16_000);
  const view = new DataView(buffer);

  expect(buffer.byteLength).toBe(WAV_HEADER_BYTES + 20);
  expect(ascii(view, 0, 4)).toBe('RIFF');
  expect(view.getUint32(4, true)).toBe(buffer.byteLength - 8);
  expect(ascii(view, 8, 4)).toBe('WAVE');
  expect(ascii(view, 12, 4)).toBe('fmt ');
  expect(view.getUint32(16, true)).toBe(16);
  expect(view.getUint16(20, true)).toBe(1);
  expect(view.getUint16(22, true)).toBe(1);
  expect(view.getUint32(24, true)).toBe(16_000);
  expect(view.getUint32(28, true)).toBe(32_000);
  expect(view.getUint16(32, true)).toBe(2);
  expect(view.getUint16(34, true)).toBe(16);
  expect(ascii(view, 36, 4)).toBe('data');
  expect(view.getUint32(40, true)).toBe(20);
});

test('clamps samples into the 16-bit range', () => {
  const view = new DataView(encodeWav(Float32Array.from([2, -2, 0, 0.5]), 16_000));
  expect(view.getInt16(44, true)).toBe(32767);
  expect(view.getInt16(46, true)).toBe(-32768);
  expect(view.getInt16(48, true)).toBe(0);
  expect(view.getInt16(50, true)).toBe(Math.trunc(0.5 * 0x7fff));
});

test('a full 25 minute chunk is about 48 MB', () => {
  expect(MAX_CHUNK_WAV_BYTES).toBe(44 + 25 * 60 * 16_000 * 2);
});
