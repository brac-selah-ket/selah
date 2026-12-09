import { findScriptureBook } from './books';
import { normalizeScriptureNotation } from './notation';
import type { ScripturePoint, ScriptureReference, ScriptureVerse } from './types';

function splitBookAndRange(input: string): { book: string; range: string } {
  const trimmed = normalizeScriptureNotation(input).trim().replace(/\s+/g, ' ');
  const withSpace = trimmed.match(/^(.+?)\s+(\d+.*)$/);
  if (withSpace) return { book: withSpace[1], range: withSpace[2] };

  const withoutSpace = trimmed.match(/^([가-힣0-9]+?)(\d+\s*:\s*\d+.*)$/);
  if (withoutSpace) return { book: withoutSpace[1], range: withoutSpace[2] };

  throw new Error('성경 본문 형식이 올바르지 않습니다. 예: 요 3:16~18');
}

function parsePoint(value: string): ScripturePoint {
  const match = value.trim().match(/^(\d+)\s*:\s*(\d+)$/);
  if (!match) {
    throw new Error('장절 형식이 올바르지 않습니다. 예: 요 3:16');
  }
  const chapter = Number.parseInt(match[1], 10);
  const verse = Number.parseInt(match[2], 10);
  if (chapter < 1 || verse < 1) {
    throw new Error('장절은 1 이상의 정수여야 합니다.');
  }
  return {
    chapter,
    verse,
  };
}

function comparePoints(a: ScripturePoint, b: ScripturePoint): number {
  if (a.chapter !== b.chapter) return a.chapter - b.chapter;
  return a.verse - b.verse;
}

function parseRange(range: string): { start: ScripturePoint; end: ScripturePoint } {
  const normalized = range.replace(/[-–—]/g, '~');
  const parts = normalized.split('~').map((part) => part.trim());
  if (parts.length > 2) {
    throw new Error('성경 본문 범위 형식이 올바르지 않습니다. 예: 요 3:16~18');
  }

  const [startRaw, endRaw] = parts;
  const start = parsePoint(startRaw);

  if (parts.length === 1) return { start, end: { ...start } };
  if (!endRaw) {
    throw new Error('끝 절 형식이 올바르지 않습니다. 예: 요 3:16~18');
  }

  const end = endRaw.includes(':')
    ? parsePoint(endRaw)
    : { chapter: start.chapter, verse: parseEndVerse(endRaw) };

  if (end.verse < 1) {
    throw new Error('장절은 1 이상의 정수여야 합니다.');
  }

  return validateRangeOrder(start, end);
}

function parseEndVerse(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error('끝 절 형식이 올바르지 않습니다. 예: 요 3:16~18');
  }
  return Number.parseInt(value, 10);
}

function validateRangeOrder(
  start: ScripturePoint,
  end: ScripturePoint,
): { start: ScripturePoint; end: ScripturePoint } {
  if (comparePoints(start, end) > 0) {
    throw new Error('끝 절이 시작 절보다 앞에 있습니다.');
  }

  return { start, end };
}

export function parseScriptureReference(input: string): ScriptureReference {
  const { book: rawBook, range } = splitBookAndRange(input);
  const book = findScriptureBook(rawBook);
  if (!book) {
    throw new Error(`알 수 없는 성경 권입니다: ${rawBook}`);
  }

  const { start, end } = parseRange(range);
  return { book, start, end };
}

const PASSAGE_SEPARATOR = /[,，]/;

// 쉼표로 이어 붙인 본문 수만큼 기존 상한(본문 하나 최대 5장)이 늘어나지 않도록,
// 모든 본문이 조회하는 장 수의 합계를 기존 상한과 같게 제한한다.
export const MAX_SCRIPTURE_REFERENCES = 5;
export const MAX_TOTAL_REFERENCE_CHAPTERS = 5;

export function parseScriptureReferences(input: string): ScriptureReference[] {
  const segments = input.split(PASSAGE_SEPARATOR);
  if (segments.length > MAX_SCRIPTURE_REFERENCES) {
    throw new Error(`쉼표로 구분한 말씀 본문은 최대 ${MAX_SCRIPTURE_REFERENCES}개까지만 입력할 수 있습니다.`);
  }
  const references = segments.map((segment) => parseScriptureReference(segment));
  const totalChapters = references.reduce(
    (sum, reference) => sum + (reference.end.chapter - reference.start.chapter + 1),
    0,
  );
  if (references.length > 1 && totalChapters > MAX_TOTAL_REFERENCE_CHAPTERS) {
    throw new Error(`쉼표로 구분한 말씀 본문은 합쳐서 최대 ${MAX_TOTAL_REFERENCE_CHAPTERS}장까지만 조회할 수 있습니다.`);
  }
  return references;
}

function formatPoint(point: ScripturePoint): string {
  return `${point.chapter}:${point.verse}`;
}

export function formatScriptureReference(reference: ScriptureReference): string {
  const { book, start, end } = reference;
  if (start.chapter === end.chapter && start.verse === end.verse) {
    return `${book.abbreviation} ${formatPoint(start)}`;
  }
  if (start.chapter === end.chapter) {
    return `${book.abbreviation} ${formatPoint(start)}~${end.verse}`;
  }
  return `${book.abbreviation} ${formatPoint(start)}~${formatPoint(end)}`;
}

export function formatScriptureReferences(references: ScriptureReference[]): string {
  return references.map(formatScriptureReference).join(', ');
}

export function formatVerseLabel(reference: ScriptureReference, block: ScriptureVerse): string {
  const start = `${block.chapter}:${block.verseStart}`;
  if (block.verseStart === block.verseEnd) {
    return `${reference.book.abbreviation} ${start}`;
  }
  return `${reference.book.abbreviation} ${start}-${block.verseEnd}`;
}
