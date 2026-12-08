// Posts one Sunday's annual-plan prefill to a test channel, the same messages
// the Monday cron and /연간계획반영 send, then runs it again to prove nothing piles up.
//
//   DISCORD_BOT_TOKEN=... GOOGLE_SERVICE_ACCOUNT_JSON=... GOOGLE_PLAN_SHEET_ID=... \
//     node scripts/plan-prefill-smoke.mjs --channel <test channel id> --sunday 2027-01-03 [--cleanup]
//
// (GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_PRIVATE_KEY work instead of the JSON.)
// It refuses the worship forum, its threads and any `YYMMDD 예배 준비` channel
// (set DISCORD_CHANNEL_ID so the forum check applies too).
// It never writes to a sheet and never pings anyone: every send and edit carries
// allowed_mentions { parse: [] }. Output is limited to message ids and results;
// no env value is printed. Needs Node 22.18+ (runs the app's TypeScript directly).
import { registerHooks } from 'node:module';
import { parseArgs } from 'node:util';

const ROOT = new URL('../', import.meta.url);

// The app's .ts files have no "type" in package.json; Node detects ESM and warns about it on every file.
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning.code !== 'MODULE_TYPELESS_PACKAGE_JSON') console.warn(`${warning.name}: ${warning.message}`);
});

// The app imports `@/lib/...` without extensions; map that the way tsconfig does.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const target = specifier.startsWith('@/') ? new URL(specifier.slice(2), ROOT).href : specifier;
    try {
      return nextResolve(target, context);
    } catch (error) {
      if (!target.startsWith('.') && !target.startsWith('file:')) throw error;
      for (const suffix of ['.ts', '/index.ts']) {
        try {
          return nextResolve(`${target}${suffix}`, context);
        } catch {}
      }
      throw error;
    }
  },
});

function usage(message) {
  if (message) console.error(message);
  console.error('사용법: node scripts/plan-prefill-smoke.mjs --channel <id> --sunday YYYY-MM-DD [--cleanup]');
  process.exit(1);
}

const { values } = parseArgs({
  options: {
    channel: { type: 'string' },
    sunday: { type: 'string' },
    cleanup: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});
if (values.help) usage();
if (!values.channel || !/^\d+$/.test(values.channel)) usage('--channel 에 채널(또는 스레드) id를 넣어 주세요.');
if (!values.sunday || !/^\d{4}-\d{2}-\d{2}$/.test(values.sunday)) usage('--sunday 는 YYYY-MM-DD 형식이어야 해요.');
if (new Date(`${values.sunday}T00:00:00Z`).getUTCDay() !== 0) usage(`${values.sunday} 은 일요일이 아니에요.`);

const hasGoogleAccount =
  Boolean(process.env.GOOGLE_SERVICE_ACCOUNT_JSON) ||
  Boolean(process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL && process.env.GOOGLE_PRIVATE_KEY);
const missing = [
  ...(process.env.DISCORD_BOT_TOKEN ? [] : ['DISCORD_BOT_TOKEN']),
  ...(process.env.GOOGLE_PLAN_SHEET_ID ? [] : ['GOOGLE_PLAN_SHEET_ID']),
  ...(hasGoogleAccount ? [] : ['GOOGLE_SERVICE_ACCOUNT_JSON (또는 GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_PRIVATE_KEY)']),
];
if (missing.length > 0) usage(`환경 변수가 없어요: ${missing.join(', ')}`);

const { loadAnnualPlan } = await import('../lib/annual-plan/sheet.ts');
const { prefillAnnualPlan } = await import('../lib/annual-plan/prefill.ts');
const { deleteChannelMessage, getChannel } = await import('../lib/discord-sync/discord-client.ts');
const { smokeTargetRejection } = await import('../lib/annual-plan/smoke-guard.ts');

/** Discord errors carry the response body; print only the HTTP status. */
function describeFailure(error) {
  const status = error instanceof Error ? error.message.match(/: (\d{3}) /)?.[1] : null;
  return status ? `HTTP ${status}` : error instanceof Error ? error.name : 'unknown error';
}

function report(label, result) {
  console.log(
    `${label}: 템플릿 ${result.template.result}${result.template.messageId ? ` (${result.template.messageId})` : ''}` +
      ` / 코멘트 ${result.comment.result}${result.comment.messageId ? ` (${result.comment.messageId})` : ''}`,
  );
}

const channel = values.channel;
const sunday = values.sunday;
let exitCode = 0;
const posted = new Set();

// One channel read before anything is sent: a real worship thread would have its
// template read into the DB sheet by parse-comments, which --cleanup cannot undo.
try {
  const target = await getChannel(channel);
  const rejection = smokeTargetRejection(target, process.env.DISCORD_CHANNEL_ID);
  if (rejection) {
    console.error(`이 채널에는 보내지 않아요: ${rejection} 테스트 전용 채널을 지정해 주세요.`);
    process.exit(1);
  }
} catch (error) {
  console.error(`채널 확인 실패: ${describeFailure(error)}`);
  process.exit(1);
}

try {
  const plan = await loadAnnualPlan();
  console.log(plan.ok ? `연간계획 읽음: ${plan.rows.length}행` : `연간계획 못 읽음: ${plan.error.kind} (⚠️ 코멘트로 보냄)`);

  const first = await prefillAnnualPlan(channel, sunday, plan);
  if (first.preview.skipReason) console.log(`건너뜀: ${first.preview.skipReason} (이 주일에는 아무것도 보내지 않아요)`);
  report('1차', first);
  console.log(`매칭된 행: ${first.preview.matchedRowIds.join(', ') || '없음'}`);
  for (const outcome of [first.template, first.comment]) {
    if ((outcome.result === 'sent' || outcome.result === 'replaced') && outcome.messageId) posted.add(outcome.messageId);
  }

  const second = await prefillAnnualPlan(channel, sunday, plan);
  report('2차', second);
  for (const outcome of [second.template, second.comment]) {
    if ((outcome.result === 'sent' || outcome.result === 'replaced') && outcome.messageId) posted.add(outcome.messageId);
  }
  if (second.template.result !== 'skipped' || second.comment.result !== 'skipped') {
    console.error('멱등 실패: 같은 입력으로 다시 돌렸는데 skipped가 아니에요.');
    exitCode = 1;
  }
} catch (error) {
  console.error(`실패: ${describeFailure(error)}`);
  exitCode = 1;
}

if (values.cleanup) {
  for (const messageId of posted) {
    try {
      await deleteChannelMessage(channel, messageId);
      console.log(`deleted ${messageId}`);
    } catch (error) {
      console.error(`삭제 실패 ${messageId}: ${describeFailure(error)}`);
      exitCode = 1;
    }
  }
}

process.exit(exitCode);
