import { expect, test } from 'vitest';
import {
  buildSummaryPrompt,
  buildTranscriptFile,
  finalizeSummary,
  formatTimestamp,
  shiftSegments,
  transcriptFileName,
  type ChunkTranscript,
} from './summary';

const transcripts: ChunkTranscript[] = [
  { index: 1, offsetSeconds: 1500, text: '두 번째 조각 내용' },
  { index: 0, offsetSeconds: 0, text: '첫 번째 조각 내용' },
];

test('prompt asks for the Discord summary format and warns about chunk speaker labels', () => {
  const { system, prompt } = buildSummaryPrompt('2026-12-03 회의', transcripts);

  for (const section of ['## 📝 2026-12-03 회의 회의 요약', '**한 줄 요약**', '**주요 논의**', '**결정 사항**', '**할 일**', '- [담당] 내용 (기한)', '**다음에 확인할 것**']) {
    expect(system).toContain(section);
  }
  expect(system).toMatch(/화자 라벨.*조각 사이에 같은 사람이라는 보장이 없다/);
  expect(prompt.indexOf('첫 번째 조각')).toBeLessThan(prompt.indexOf('두 번째 조각'));
  expect(prompt).toContain('[조각 2/2 · 00:25:00부터]');
});

test('finalizeSummary pins the heading and strips a code fence', () => {
  const modelText = '```markdown\n# 다른 제목\n**한 줄 요약**\n찬양 순서를 정했다.\n```';
  expect(finalizeSummary('주일 준비', modelText)).toBe('## 📝 주일 준비 회의 요약\n**한 줄 요약**\n찬양 순서를 정했다.');
});

test('finalizeSummary adds the heading when the model left it out', () => {
  expect(finalizeSummary('회의', '**한 줄 요약**\n내용')).toBe('## 📝 회의 회의 요약\n**한 줄 요약**\n내용');
});

test('transcript file keeps chunk order and marks empty chunks', () => {
  const file = buildTranscriptFile('회의', [...transcripts, { index: 2, offsetSeconds: 3000, text: '  ' }]);
  expect(file).toMatch(/^회의 받아쓰기\n\n\[조각 1\/3 · 00:00:00부터\]\n첫 번째 조각 내용/);
  expect(file).toContain('[조각 3/3 · 00:50:00부터]\n(받아쓴 내용 없음)');
});

test('segments move onto the whole-recording timeline', () => {
  expect(shiftSegments([{ text: '안녕', startSecond: 1, endSecond: 2.5 }], 1500)).toEqual([
    { text: '안녕', startSecond: 1501, endSecond: 1502.5 },
  ]);
});

test('timestamps and file names use hours and the Korea date', () => {
  expect(formatTimestamp(3 * 3600 + 61.9)).toBe('03:01:01');
  expect(transcriptFileName(new Date('2026-12-03T16:00:00Z'))).toBe('transcript-2026-12-04.txt');
});
