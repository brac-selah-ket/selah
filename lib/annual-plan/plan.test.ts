import assert from 'node:assert/strict';
import { test } from 'vitest';
import { extractWorshipData } from '@/lib/discord-parser';
import { isBotTemplateMessage } from '@/lib/discord-sync/bot-template-message';
import { PLAN_HEADER, PLAN_VALUES } from '@/tests/helpers/annual-plan-fixtures';
import {
  EMPTY_THREAD,
  PlanReadError,
  isPlanCommentMessage,
  parsePlanSheet,
  parseSermonTitle,
  parseSheetDate,
  planYear,
  renderPlanPrefill,
  weekKeyFor,
  type PlanLoad,
} from './plan.ts';

const plan: PlanLoad = { ok: true, rows: parsePlanSheet(PLAN_VALUES) };

/** Renders a Sunday the plan covers; fails the test if prefill would skip it. */
function rendered(...args: Parameters<typeof renderPlanPrefill>) {
  const preview = renderPlanPrefill(...args);
  assert.equal(preview.skipReason, null);
  assert.ok(preview.comment !== null);
  return { ...preview, comment: preview.comment };
}
const noHuman = EMPTY_THREAD;

function assertParserIgnores(comment: string) {
  assert.equal(extractWorshipData(comment), undefined, comment);
  assert.equal(isBotTemplateMessage(comment), false);
  assert.equal(isPlanCommentMessage(comment), true);
}

test('matches a Sunday to the sheet 월/주차', () => {
  assert.deepEqual(weekKeyFor('2027-01-03'), { month: 1, week: 1 });
  assert.deepEqual(weekKeyFor('2027-01-31'), { month: 1, week: 5 });
  assert.deepEqual(weekKeyFor('2027-03-28'), { month: 3, week: 4 });
  assert.deepEqual(weekKeyFor('2027-03-07'), { month: 3, week: 1 });
});

test('reads display dates and serial dates', () => {
  assert.equal(parseSheetDate('2027-01-03'), '2027-01-03');
  assert.equal(parseSheetDate('46390'), '2027-01-03');
  assert.equal(parseSheetDate(''), null);
  assert.equal(parseSheetDate('2027-02-30'), null);
  assert.equal(parseSheetDate('3월 중'), null);
});

test('maps columns by header name and rejects a tab without the needed headers', () => {
  const rows = parsePlanSheet(PLAN_VALUES);
  const first = rows.find((row) => row.id === 'w-0103');
  assert.equal(first?.month, 1);
  assert.equal(first?.week, 1);
  assert.equal(first?.category, '예배');
  assert.equal(first?.startDate, '2027-01-03');
  assert.equal(first?.precision, 'day');

  assert.throws(
    () => parsePlanSheet([PLAN_HEADER.filter((name) => name !== '구분')]),
    (error: unknown) => error instanceof PlanReadError && error.kind === 'bad-header',
  );
});

test('splits a worship title into scripture and sermon title', () => {
  assert.deepEqual(parseSermonTitle('마 16:13-19\n“예수, 그리스도 하나님의 아들”'), {
    scripture: '마 16:13-19',
    title: '예수, 그리스도 하나님의 아들',
  });
  assert.deepEqual(parseSermonTitle('요 20:24-28\n"나의 주님, 나의 하나님"'), {
    scripture: '요 20:24-28',
    title: '나의 주님, 나의 하나님',
  });
  assert.deepEqual(parseSermonTitle('특별예배 1\n(청년헌신예배)'), { scripture: null, title: '(청년헌신예배)' });
  assert.deepEqual(parseSermonTitle('담임목사님 설교'), { scripture: null, title: null });
});

test('a normal week gets a template and a ✅ comment with specials and activities', () => {
  const preview = rendered('2027-01-03', plan, noHuman);

  assert.equal(preview.template, '말씀: 마 16:13-19\n제목: 예수, 그리스도 하나님의 아들');
  // A memo row is information, not a problem: the comment stays ✅.
  assert.ok(preview.comment.startsWith('✅ 연간계획 2027년 1월 1주 (1/3 주일)'), preview.comment);
  assert.match(preview.comment, /- 성찬: 성찬예배/);
  assert.match(preview.comment, /이번 주 활동:\n- 성찬예배 \(1\/3\)\n- 송구영신 특별새벽기도 \(12\/28~12\/31\)/);
  assert.match(preview.comment, /다음 주 활동\(광고 후보\):\n- 1-2부 전체기도회 \(1\/8\)\n- 신년 광고 촬영/);
  assert.match(preview.comment, /\n메모:\n- 찬양팀 일정 다시 확인$/);
  assert.doesNotMatch(preview.comment, /확인 필요:|예배 원문/);
  assert.deepEqual(preview.matchedRowIds.sort(), ['a-0103', 'a-dawn', 'a-nodate', 'a-prayer', 'm-0103', 'w-0103'].sort());
  assertParserIgnores(preview.comment);
});

test('a row flagged 확인 필요 turns the comment into ❓', () => {
  const preview = rendered('2027-01-10', plan, noHuman);
  assert.equal(preview.template, '말씀: 요 20:24-28\n제목: 나의 주님, 나의 하나님');
  assert.ok(preview.comment.startsWith('❓ 연간계획'));
  assert.match(preview.comment, /확인 필요:\n- 요 20:24-28 \/ "나의 주님, 나의 하나님": 확인 필요\(요일 불일치\)/);
  assertParserIgnores(preview.comment);
});

test('a title it cannot split goes to ❓ instead of a template', () => {
  const preview = rendered('2027-01-31', plan, noHuman);
  assert.equal(preview.template, null);
  assert.match(preview.comment, /^❓ 연간계획/);
  assert.ok(
    preview.comment.includes(
      '- 말씀·제목을 뽑지 못했어요 (원문: 담임목사님 설교). 스레드에 「말씀: …」「제목: …」으로 적어 주세요',
    ),
    preview.comment,
  );
  assert.doesNotMatch(preview.comment, /말씀\/제목을 뽑지 못했어요/);
  assertParserIgnores(preview.comment);
});

test('joint services and no-service weeks are noted, not asked about', () => {
  const easter = rendered('2027-03-28', plan, noHuman);
  assert.equal(easter.template, null);
  assert.ok(easter.comment.startsWith('✅ 연간계획 2027년 3월 4주'), easter.comment);
  assert.match(easter.comment, /- 연합예배: 부활주일 연합예배/);

  const none = rendered('2027-04-04', plan, noHuman);
  assert.equal(none.template, null);
  assert.match(none.comment, /특이사항:\n- 청년예배 없음\n/);
  // The service row's own text is no longer echoed; the special line is all that is left.
  assert.doesNotMatch(none.comment, /예배 원문/);
  // The roster-looking row is never echoed.
  assert.doesNotMatch(none.comment, /010-1234-5678|명단/);
  assert.match(none.comment, /개인정보로 보이는 내용이라 생략/);
  assertParserIgnores(none.comment);
});

test('special services and month-long activities show in their start week only', () => {
  const march1 = rendered('2027-03-07', plan, noHuman);
  assert.match(march1.comment, /- 특별예배: 특별예배 1 \/ \(청년헌신예배\)/);
  assert.match(march1.comment, /이번 주 활동:\n- 상반기 대면심방 시작 \(3월~5월\)/);
  // A first line that is not a verse leaves 말씀 empty but still fills 제목, and asks.
  assert.equal(march1.template, '제목: 내가 믿사오며');
  assert.match(march1.comment, /말씀 구절을 알아보지 못했어요/);

  const march2 = rendered('2027-03-14', plan, noHuman);
  assert.doesNotMatch(march2.comment, /대면심방/);
  // A special service written on the worship row is not mistaken for a sermon title.
  assert.equal(march2.template, null);
  assert.match(march2.comment, /- 특별예배: 특별예배 2 \/ \(선교헌신예배\)/);
  assert.match(march2.comment, /말씀·제목을 뽑지 못했어요 \(원문: 특별예배 2 \/ \(선교헌신예배\)\)\. 스레드에 「말씀: …」「제목: …」으로 적어 주세요/);
});

test('keys a person already typed are left out of the template', () => {
  assert.equal(rendered('2027-01-03', plan, { ...noHuman, human: { scripture: true, title: false } }).template, '제목: 예수, 그리스도 하나님의 아들');
  assert.equal(rendered('2027-01-03', plan, { ...noHuman, human: { scripture: false, title: true } }).template, '말씀: 마 16:13-19');
  assert.equal(rendered('2027-01-03', plan, { ...noHuman, human: { scripture: true, title: true } }).template, null);
});

test('an unreadable plan renders only a ⚠️ comment', () => {
  const preview = rendered(
    '2027-01-03',
    { ok: false, error: new PlanReadError('read-failed', 'denied') },
    noHuman,
  );
  assert.equal(preview.template, null);
  assert.equal(preview.planError, 'read-failed');
  assert.ok(preview.comment.startsWith('⚠️ 연간계획 2027년 1월 1주'));
  assert.match(preview.comment, /스레드는 그대로/);
  assertParserIgnores(preview.comment);
  // Not the create-thread warning, which is a different message.
  assert.equal(isPlanCommentMessage('⚠️ 스레드는 생성했지만 일부 단계가 실패했습니다.'), false);
});

test('an unset GOOGLE_PLAN_SHEET_ID turns the feature off instead of warning', () => {
  const preview = renderPlanPrefill('2027-01-03', { ok: false, error: new PlanReadError('missing-config', 'unset') });
  assert.equal(preview.skipReason, 'missing-config');
  assert.equal(preview.planError, 'missing-config');
  assert.equal(preview.template, null);
  assert.equal(preview.comment, null);
});

test('the plan year comes from the dated rows', () => {
  assert.equal(planYear(plan.ok ? plan.rows : []), 2027);
  assert.equal(planYear([]), null);
});

test('Sundays outside the plan year get nothing, even when 월/주차 match', () => {
  // 2026-12-27 is 12월 4주, like a December 2027 row would be.
  const values = structuredClone(PLAN_VALUES);
  const row = [...values[1]];
  const at = (name: string) => values[0].indexOf(name);
  row[at('id')] = 'w-1226';
  row[at('월')] = '12월';
  row[at('주차')] = '4주';
  row[at('구분')] = '예배';
  row[at('제목')] = '일대일 수료식';
  row[at('시작일')] = '2027-12-26';
  values.push(row);
  const withDecember: PlanLoad = { ok: true, rows: parsePlanSheet(values) };

  for (const sunday of ['2026-12-13', '2026-12-20', '2026-12-27']) {
    const preview = renderPlanPrefill(sunday, withDecember);
    assert.equal(preview.skipReason, 'out-of-plan-year', sunday);
    assert.equal(preview.planYear, 2027);
    assert.equal(preview.template, null);
    assert.equal(preview.comment, null);
    assert.deepEqual(preview.matchedRowIds, []);
  }

  // The first Sunday of the plan year is in range, though its week starts in 2026.
  const first = renderPlanPrefill('2027-01-03', withDecember);
  assert.equal(first.skipReason, null);
  assert.equal(first.template, '말씀: 마 16:13-19\n제목: 예수, 그리스도 하나님의 아들');
  assert.match(first.comment ?? '', /송구영신 특별새벽기도 \(12\/28~12\/31\)/);
});

test('a plan with no dated rows says nothing rather than guess the year', () => {
  const undated = parsePlanSheet(PLAN_VALUES).map((row) => ({ ...row, startDate: null, endDate: null }));
  assert.equal(renderPlanPrefill('2027-01-03', { ok: true, rows: undated }).skipReason, 'plan-year-unknown');
});

test('two worship rows in one week are flagged, and the first one is used', () => {
  const values = structuredClone(PLAN_VALUES);
  const extra = [...values[1]];
  extra[values[0].indexOf('id')] = 'w-0103-dup';
  extra[values[0].indexOf('제목')] = '요 1:1\n“태초에”';
  extra[values[0].indexOf('월')] = '1월';
  extra[values[0].indexOf('주차')] = '1주';
  extra[values[0].indexOf('구분')] = '예배';
  values.push(extra);
  const preview = rendered('2027-01-03', { ok: true, rows: parsePlanSheet(values) }, noHuman);
  assert.equal(preview.template, '말씀: 마 16:13-19\n제목: 예수, 그리스도 하나님의 아들');
  assert.match(preview.comment, /- 이번 주 예배 행이 2개예요\. 첫 행\(w-0103\)만 썼어요: w-0103, w-0103-dup/);
});

test('a thread too long to read whole gets no template, only a ❓ note', () => {
  const preview = rendered('2027-01-03', plan, { ...noHuman, historyTruncated: true });
  assert.equal(preview.template, null);
  assert.match(preview.comment, /메시지가 많아\(100개 이상\) 말씀\/제목 템플릿은 생략했어요/);
  assertParserIgnores(preview.comment);
});

test('when the plan drops the sermon, an earlier bot template is kept and that is said', () => {
  const easter = rendered('2027-03-28', plan, { ...noHuman, hasTemplate: true });
  assert.equal(easter.template, null);
  assert.ok(easter.comment.startsWith('❓ 연간계획'));
  assert.match(easter.comment, /기존 말씀\/제목 템플릿은 그대로 뒀어요/);

  // A template kept only because people typed both keys is not worth asking about.
  const humanBoth = rendered('2027-01-03', plan, { human: { scripture: true, title: true }, hasTemplate: true, historyTruncated: false });
  assert.doesNotMatch(humanBoth.comment, /기존 말씀\/제목 템플릿/);
});

// ---------------------------------------------------------------- 메모 section

const at = (name: string) => PLAN_VALUES[0].indexOf(name);
function sheetRow(cells: Record<string, string>): string[] {
  const row = PLAN_VALUES[0].map(() => '');
  for (const [name, value] of Object.entries(cells)) row[at(name)] = value;
  return row;
}
/** A one-week plan for 2027-01-03, with `extra` rows added. */
function weekPlan(...extra: Record<string, string>[]): PlanLoad {
  const base = { 월: '1월', 주차: '1주', 시작일: '2027-01-03', 날짜정밀도: 'day' };
  return {
    ok: true,
    rows: parsePlanSheet([
      PLAN_VALUES[0],
      sheetRow({ ...base, id: 'w', 구분: '예배', 제목: '마 16:13-19\n“예수, 그리스도 하나님의 아들”' }),
      ...extra.map((cells) => sheetRow({ ...base, ...cells })),
    ]),
  };
}

test('one memo pasted onto several rows shows once, in its own 메모 section', () => {
  const memo = '* 28년도 해외선교 일정 : 1월 중';
  const shown = '28년도 해외선교 일정 : 1월 중';
  const plan2 = weekPlan(
    { id: 'a1', 구분: '활동', 제목: '신년 기도회', 메모: memo },
    { id: 'a2', 구분: '활동', 제목: '신년 교제', 메모: `  ${memo}  ` },
  );
  // The service row carries the same memo, as copies of one source line do.
  const rows = plan2.ok ? plan2.rows.map((row) => (row.id === 'w' ? { ...row, memo } : row)) : [];
  const preview = rendered('2027-01-03', { ok: true, rows }, noHuman);

  assert.ok(preview.comment.startsWith('✅ 연간계획 2027년 1월 1주 (1/3 주일)'), preview.comment);
  assert.equal(preview.comment.split(shown).length - 1, 1, preview.comment);
  assert.doesNotMatch(preview.comment, /\* 28년도/);
  assert.match(preview.comment, /이번 주 활동:\n- 신년 기도회 \(1\/3\)\n- 신년 교제 \(1\/3\)\n메모:\n- 28년도 해외선교 일정 : 1월 중$/);
  assert.doesNotMatch(preview.comment, /확인 필요/);
  assert.deepEqual(preview.matchedRowIds.sort(), ['a1', 'a2', 'w']);
  assertParserIgnores(preview.comment);
});

test('a 비고 확인 필요 or a format problem makes it ❓, with memos kept apart and first', () => {
  const flagged = rendered(
    '2027-01-03',
    weekPlan(
      { id: 'a1', 구분: '활동', 제목: '수련회 장소 답사', 메모: '버스 대절 견적', 비고: '확인 필요(날짜 미정)' },
      { id: 'm1', 구분: '메모', 제목: '광고', 메모: '수련회 신청 마감' },
    ),
    noHuman,
  );
  assert.ok(flagged.comment.startsWith('❓ 연간계획'), flagged.comment);
  assert.match(
    flagged.comment,
    /\n메모:\n- 버스 대절 견적\n- 광고 \/ 수련회 신청 마감\n확인 필요:\n- 수련회 장소 답사: 확인 필요\(날짜 미정\)$/,
  );
  assert.deepEqual(flagged.matchedRowIds.sort(), ['a1', 'm1', 'w']);
  assertParserIgnores(flagged.comment);

  // No worship row is a format problem; the memo still goes to 메모, not 확인 필요.
  const noWorship = parsePlanSheet([
    PLAN_VALUES[0],
    sheetRow({ id: 'a1', 월: '1월', 주차: '1주', 시작일: '2027-01-03', 날짜정밀도: 'day', 구분: '활동', 제목: '신년 기도회', 메모: '장소 미정' }),
  ]);
  const missing = rendered('2027-01-03', { ok: true, rows: noWorship }, noHuman);
  assert.ok(missing.comment.startsWith('❓ 연간계획'), missing.comment);
  assert.match(missing.comment, /\n메모:\n- 장소 미정\n확인 필요:\n- 이번 주 예배 행이 연간계획에 없어요\.$/);
});

test('a plain 비고 without 확인 필요 is not shown, and no memo means no 메모 section', () => {
  const preview = rendered('2027-01-03', weekPlan({ id: 'a1', 구분: '활동', 제목: '가을 캠프', 비고: '신청자' }), noHuman);
  assert.ok(preview.comment.startsWith('✅ 연간계획'), preview.comment);
  assert.doesNotMatch(preview.comment, /메모:|확인 필요|신청자/);
  assertParserIgnores(preview.comment);
});

// ---------------------------------------------------------------- approved wording

test('the approved ordinary week reads exactly as agreed', () => {
  const approved = weekPlan(
    { id: 'a1', 구분: '활동', 제목: '신입생환영회' },
    { id: 'a2', 구분: '활동', 제목: '상반기 전화심방 시작', 시작일: '2027-01-01', 종료일: '2027-02-28', 날짜정밀도: 'month' },
    { id: 'a3', 구분: '활동', 제목: '셀 모임 시작', 시작일: '2027-01-10' },
    { id: 'm1', 구분: '메모', 메모: '* 28년도 해외선교 일정 : 1월 중' },
  );
  const preview = rendered('2027-01-03', approved, noHuman);

  assert.equal(
    preview.comment,
    [
      '✅ 연간계획 2027년 1월 1주 (1/3 주일)',
      '이번 주 활동:',
      '- 신입생환영회 (1/3)',
      '- 상반기 전화심방 시작 (1월~2월)',
      '다음 주 활동(광고 후보):',
      '- 셀 모임 시작 (1/10)',
      '메모:',
      '- 28년도 해외선교 일정 : 1월 중',
    ].join('\n'),
  );
  assertParserIgnores(preview.comment);
});

test('a no-youth-service week keeps only the 특이사항 line, without the service text', () => {
  const preview = rendered('2027-04-04', plan, noHuman);
  assert.ok(preview.comment.startsWith('✅ 연간계획 2027년 4월 1주 (4/4 주일)\n특이사항:\n- 청년예배 없음'), preview.comment);
  assert.doesNotMatch(preview.comment, /예배 원문/);
  assert.equal(preview.comment.split('청년예배 없음').length - 1, 1, preview.comment);
});

test('an activity spanning this week and next shows under 이번 주 only', () => {
  const spanning = weekPlan(
    { id: 'mission', 구분: '활동', 제목: '캄보디아 선교', 시작일: '2027-01-01', 종료일: '2027-01-08', 날짜정밀도: 'range' },
    { id: 'next', 구분: '활동', 제목: '신년 교제', 시작일: '2027-01-10' },
  );
  const preview = rendered('2027-01-03', spanning, noHuman);
  assert.equal(preview.comment.split('캄보디아 선교').length - 1, 1, preview.comment);
  assert.match(preview.comment, /이번 주 활동:\n- 캄보디아 선교 \(1\/1~1\/8\)\n다음 주 활동\(광고 후보\):\n- 신년 교제 \(1\/10\)$/);
  assert.deepEqual(preview.matchedRowIds.sort(), ['mission', 'next', 'w']);

  // Nothing left for next week once the spanning row is taken out: no empty header.
  const only = rendered(
    '2027-01-03',
    weekPlan({ id: 'mission', 구분: '활동', 제목: '캄보디아 선교', 시작일: '2027-01-01', 종료일: '2027-01-08', 날짜정밀도: 'range' }),
    noHuman,
  );
  assert.match(only.comment, /이번 주 활동:\n- 캄보디아 선교 \(1\/1~1\/8\)$/);
  assert.doesNotMatch(only.comment, /다음 주 활동/);
});

test('the 1/31 mission trip that runs into the next week is listed once', () => {
  const values = [
    ...PLAN_VALUES,
    sheetRow({ id: 'trip', 월: '1월', 주차: '5주', 구분: '활동', 제목: '캄보디아 선교', 시작일: '2027-01-31', 종료일: '2027-02-05', 날짜정밀도: 'range' }),
  ];
  const preview = rendered('2027-01-31', { ok: true, rows: parsePlanSheet(values) }, noHuman);
  assert.match(preview.comment, /이번 주 활동:\n- 캄보디아 선교 \(1\/31~2\/5\)/);
  assert.equal(preview.comment.split('캄보디아 선교').length - 1, 1, preview.comment);
  assert.doesNotMatch(preview.comment, /다음 주 활동/);
});

test('memo bullets are stripped at the start only, and plain memos are left alone', () => {
  const memoOf = (memo: string) => {
    const preview = rendered('2027-01-03', weekPlan({ id: 'm', 구분: '메모', 메모: memo }), noHuman);
    return preview.comment.split('\n메모:\n')[1];
  };

  assert.equal(memoOf('* 28년도 일정'), '- 28년도 일정');
  assert.equal(memoOf('• 28년도 일정'), '- 28년도 일정');
  assert.equal(memoOf('· 28년도 일정'), '- 28년도 일정');
  assert.equal(memoOf('- 28년도 일정'), '- 28년도 일정');
  // No bullet: unchanged, including characters in the middle and markers with no space after them.
  assert.equal(memoOf('28년도 일정 * 확정 - 1월'), '- 28년도 일정 * 확정 - 1월');
  assert.equal(memoOf('*중요* 일정'), '- *중요* 일정');
  assert.equal(memoOf('-5도 추위'), '- -5도 추위');
  assert.equal(memoOf('1월 일정'), '- 1월 일정');
});

test('memos that differ only by a sheet bullet show once', () => {
  const preview = rendered(
    '2027-01-03',
    weekPlan(
      { id: 'a1', 구분: '활동', 제목: '신년 기도회', 메모: '* 28년도 일정' },
      { id: 'a2', 구분: '활동', 제목: '신년 교제', 메모: '28년도 일정' },
      { id: 'a3', 구분: '활동', 제목: '신년 예배', 메모: '- 28년도 일정' },
    ),
    noHuman,
  );
  assert.match(preview.comment, /\n메모:\n- 28년도 일정$/);
});

test('a memo that looks like private info is still masked after the bullet is stripped', () => {
  const preview = rendered('2027-01-03', weekPlan({ id: 'm', 구분: '메모', 메모: '* 새가족 명단 확인' }), noHuman);
  assert.match(preview.comment, /\n메모:\n- \(개인정보로 보이는 내용이라 생략\)$/);
  assert.doesNotMatch(preview.comment, /새가족/);
});
