import { expect, test } from 'vitest';
import {
  downmixToMono,
  MAX_CHUNK_SECONDS,
  MAX_MEETING_SECONDS,
  MEETING_SAMPLE_RATE,
  MeetingAudioError,
  planAudioChunks,
} from './audio-chunks';

const RATE = MEETING_SAMPLE_RATE;
const MAX_CHUNK_SAMPLES = MAX_CHUNK_SECONDS * RATE;

function expectContiguous(totalSamples: number) {
  const chunks = planAudioChunks(totalSamples);
  expect(chunks[0].startSample).toBe(0);
  expect(chunks.at(-1)?.endSample).toBe(totalSamples);
  chunks.forEach((chunk, i) => {
    expect(chunk.index).toBe(i);
    expect(chunk.endSample - chunk.startSample).toBeGreaterThan(0);
    expect(chunk.endSample - chunk.startSample).toBeLessThanOrEqual(MAX_CHUNK_SAMPLES);
    expect(chunk.offsetSeconds).toBe(chunk.startSample / RATE);
    if (i > 0) expect(chunk.startSample).toBe(chunks[i - 1].endSample);
  });
  return chunks;
}

test('a meeting under 25 minutes stays one chunk', () => {
  const chunks = expectContiguous(10 * 60 * RATE);
  expect(chunks).toHaveLength(1);
});

test('exactly 25 minutes is still one chunk', () => {
  expect(expectContiguous(MAX_CHUNK_SAMPLES)).toHaveLength(1);
});

test('one sample over 25 minutes splits into two balanced chunks', () => {
  const chunks = expectContiguous(MAX_CHUNK_SAMPLES + 1);
  expect(chunks).toHaveLength(2);
  const sizes = chunks.map((chunk) => chunk.endSample - chunk.startSample);
  expect(Math.abs(sizes[0] - sizes[1])).toBeLessThanOrEqual(1);
});

test('a 70 minute meeting becomes three chunks with whole-recording offsets', () => {
  const chunks = expectContiguous(70 * 60 * RATE);
  expect(chunks).toHaveLength(3);
  expect(chunks.map((chunk) => chunk.offsetSeconds)).toEqual([0, 1400, 2800]);
});

test('the 3 hour limit is accepted and anything longer is refused with a Korean message', () => {
  expect(expectContiguous(MAX_MEETING_SECONDS * RATE)).toHaveLength(8);
  expect(() => planAudioChunks(MAX_MEETING_SECONDS * RATE + RATE)).toThrow(MeetingAudioError);
  expect(() => planAudioChunks(MAX_MEETING_SECONDS * RATE + RATE)).toThrow(/최대 3시간/);
});

test('empty audio is refused', () => {
  expect(() => planAudioChunks(0)).toThrow(MeetingAudioError);
});

test('downmix averages channels over the requested range', () => {
  const left = Float32Array.from([1, 1, 0.5, 0]);
  const right = Float32Array.from([0, -1, 0.5, 0]);
  expect(Array.from(downmixToMono([left, right], 1, 4))).toEqual([0, 0.5, 0]);
  expect(Array.from(downmixToMono([left], 0, 2))).toEqual([1, 1]);
});
