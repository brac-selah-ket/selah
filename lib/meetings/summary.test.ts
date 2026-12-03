import { expect, test } from 'vitest';
import {
  buildSummaryPrompt,
  defaultMeetingTitle,
  finalizeSummary,
  formatTimestamp,
  renderTranscript,
  type ChunkTranscript,
} from './summary';

const transcripts: ChunkTranscript[] = [
  { offsetSeconds: 1500, text: '두 번째 조각 내용' },
  { offsetSeconds: 0, text: '첫 번째 조각 내용' },
];

test('prompt asks for the Discord summary format and warns about chunk speaker labels', () => {
  const { system, prompt } = buildSummaryPrompt('2026-12-03 회의', transcripts);

  for (const section of ['## 📝 2026-12-03 회의 회의 요약', '**한 줄 요약**', '**주요 논의**', '**결정 사항**', '**할 일**', '- [담당] 내용 (기한)', '**다음에 확인할 것**']) {
    expect(system).toContain(section);
  }
  expect(system).toMatch(/화자 라벨.*조각 사이에 같은 사람이라는 보장이 없다/);
  expect(prompt.indexOf('첫 번째 조각')).toBeLessThan(prompt.indexOf('두 번째 조각'));
  expect(prompt).toContain('[00:25:00부터]');
});

test('transcript rendering follows recording time and marks empty chunks', () => {
  expect(renderTranscript([...transcripts, { offsetSeconds: 3000, text: '  ' }])).toBe(
    '[00:00:00부터]\n첫 번째 조각 내용\n\n[00:25:00부터]\n두 번째 조각 내용\n\n[00:50:00부터]\n(받아쓴 내용 없음)',
  );
});

test('finalizeSummary pins the heading and strips a code fence', () => {
  const modelText = '```markdown\n# 다른 제목\n**한 줄 요약**\n찬양 순서를 정했다.\n```';
  expect(finalizeSummary('주일 준비', modelText)).toBe('## 📝 주일 준비 회의 요약\n**한 줄 요약**\n찬양 순서를 정했다.');
});

test('finalizeSummary adds the heading when the model left it out', () => {
  expect(finalizeSummary('회의', '**한 줄 요약**\n내용')).toBe('## 📝 회의 회의 요약\n**한 줄 요약**\n내용');
});

test('timestamps use hours and the default title uses the Korea date', () => {
  expect(formatTimestamp(3 * 3600 + 61.9)).toBe('03:01:01');
  expect(defaultMeetingTitle(new Date('2026-12-03T16:00:00Z'))).toBe('2026-12-04 회의');
});
