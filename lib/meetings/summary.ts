export const MEETING_NOTICE_MESSAGE =
  '🎙️ 이 회의는 녹음되고, 끝나면 받아쓰기·요약이 이 채널에 올라갑니다. 원본 녹음은 처리 뒤 바로 지웁니다. 원치 않으면 말씀해 주세요.';

export interface TranscriptSegment {
  text: string;
  startSecond: number;
  endSecond: number;
}

export interface ChunkTranscript {
  index: number;
  offsetSeconds: number;
  text: string;
  segments?: TranscriptSegment[];
}

const koreaDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function shiftSegments(segments: readonly TranscriptSegment[], offsetSeconds: number): TranscriptSegment[] {
  return segments.map((segment) => ({
    text: segment.text,
    startSecond: segment.startSecond + offsetSeconds,
    endSecond: segment.endSecond + offsetSeconds,
  }));
}

export function formatTimestamp(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hh = String(Math.floor(seconds / 3600)).padStart(2, '0');
  const mm = String(Math.floor((seconds % 3600) / 60)).padStart(2, '0');
  const ss = String(seconds % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function renderTranscript(transcripts: readonly ChunkTranscript[]): string {
  const ordered = [...transcripts].sort((a, b) => a.index - b.index);
  return ordered
    .map((chunk) => {
      const header = `[조각 ${chunk.index + 1}/${ordered.length} · ${formatTimestamp(chunk.offsetSeconds)}부터]`;
      return `${header}\n${chunk.text.trim() || '(받아쓴 내용 없음)'}`;
    })
    .join('\n\n');
}

export function buildSummaryPrompt(title: string, transcripts: readonly ChunkTranscript[]): { system: string; prompt: string } {
  const system = [
    '너는 교회 찬양팀 회의록을 정리하는 서기다. 받아쓰기를 읽고 한국어로 요약한다.',
    '받아쓰기는 녹음을 최대 25분 조각으로 나눠 따로 받아쓴 것이다. 화자 라벨(예: 화자 1, Speaker A)은 조각마다 따로 붙어서 조각 사이에 같은 사람이라는 보장이 없다. 조각이 다르면 라벨만 보고 같은 사람으로 묶지 말고, 이름이 직접 나올 때만 사람을 특정한다.',
    '받아쓰기에 없는 내용은 지어내지 않는다. 확실하지 않은 담당자나 기한은 비워 둔다.',
    '아래 형식의 마크다운만 출력한다. 코드 블록으로 감싸지 않는다. @everyone, @here 같은 멘션은 쓰지 않는다. 전체 길이는 3500자 안쪽으로 한다.',
    '',
    `## 📝 ${title} 회의 요약`,
    '**한 줄 요약**',
    '회의 전체를 한 문장으로.',
    '',
    '**주요 논의**',
    '- 논의한 주제마다 한 줄',
    '',
    '**결정 사항**',
    '- 정한 것마다 한 줄 (없으면 "- 없음")',
    '',
    '**할 일**',
    '- [담당] 내용 (기한) — 담당이나 기한을 모르면 그 괄호를 뺀다 (없으면 "- 없음")',
    '',
    '**다음에 확인할 것**',
    '- 결론이 나지 않았거나 다음 회의에서 볼 것 (없으면 "- 없음")',
  ].join('\n');

  const prompt = `회의 제목: ${title}\n\n받아쓰기:\n${renderTranscript(transcripts)}`;
  return { system, prompt };
}

/** Pins the heading to the requested title even when the model drifts or wraps the answer in a code fence. */
export function finalizeSummary(title: string, modelText: string): string {
  const lines = modelText
    .trim()
    .replace(/^```(?:markdown|md)?\s*\n/i, '')
    .replace(/\n```\s*$/, '')
    .split('\n');

  while (lines.length > 0 && (lines[0].trim() === '' || lines[0].trimStart().startsWith('#'))) {
    lines.shift();
  }

  const body = lines.join('\n').trim();
  const heading = `## 📝 ${title} 회의 요약`;
  return body ? `${heading}\n${body}` : heading;
}

export function buildTranscriptFile(title: string, transcripts: readonly ChunkTranscript[]): string {
  return `${title} 받아쓰기\n\n${renderTranscript(transcripts)}\n`;
}

/** YYYY-MM-DD in Korea time, the same on the server and in the browser. */
export function formatKoreaDate(date: Date = new Date()): string {
  return koreaDateFormatter.format(date);
}

export function transcriptFileName(now: Date = new Date()): string {
  return `transcript-${formatKoreaDate(now)}.txt`;
}
