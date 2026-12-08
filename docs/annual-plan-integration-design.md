# 소망봇 × 「2027 비전·연간계획」 연동 설계

## 범위

이번 PR은 기능 1(월요일 prefill)과 기능 2(기존 스레드 + `/연간계획반영`)만 구현한다. 3·4·5는 아래 설계 메모만 남기고 코드·크론(`vercel.json`)은 추가하지 않는다.

## 읽는 곳

- 시트: 「2027 비전·연간계획」의 `연간계획_봇` 탭만 읽는다. 서비스 계정은 보기 권한만 있으면 된다. 인증은 `lib/discord-sync/google-sheets.ts`의 서비스 계정 토큰을 그대로 쓰고, `readSpreadsheetValues(spreadsheetId, range)`로 DB 시트가 아닌 스프레드시트를 읽는다.
- 1행 헤더를 **이름으로** 매핑한다(`id, 월, 주차, 구분, 제목, 시작일, 종료일, 요일, 날짜원문, 날짜정밀도, 비고, 메모, 원본행, 리마인드, 발송시각(KST)`). `id/월/주차/구분/제목` 중 하나라도 없으면 `bad-header`로 본다. 시작일·종료일은 표시값(`2027-01-03`)과 시리얼 숫자를 모두 받는다.
- 리마인드·발송시각 열은 이번 PR에서 읽기만 하고 쓰지 않는다.

## 주차 매칭

- 주일 → `(월 = 주일의 month, 주차 = ceil(day / 7))`. 예: 2027-01-03 → 1월 1주, 2027-01-31 → 1월 5주, 2027-03-28 → 3월 4주.
- **예배** 행은 월/주차로만 매칭한다.
- **활동·메모** 행은 날짜가 있으면 날짜로(그 주 월~일과 겹치면 포함), 없으면 월/주차로 매칭한다. `month` 정밀도 행(예: 3~5월 대면심방)은 시작일이 든 주에만 나온다.
- 다음 주 활동(광고 후보)은 다음 주일 기준으로 같은 규칙을 쓴다.

## 스레드에 남기는 봇 메시지 두 개 (슬롯)

상태는 DB가 아니라 디스코드 메시지 자체에 둔다. 봇 메시지의 첫 줄 접두어로 슬롯을 찾는다.

| 슬롯 | 첫 줄 | 찾는 predicate | parse-comments |
| --- | --- | --- | --- |
| 연간계획 템플릿 | `말씀:` 또는 `제목:` | `isPlanTemplateMessage` | 읽음 |
| 찬양 템플릿(기존) | `찬양:` | `isPraiseTemplateMessage` | 읽음 |
| 연간계획 코멘트 | `✅ 연간계획` / `❓ 연간계획` / `⚠️ 연간계획` | `isPlanCommentMessage` | 안 읽음 |

- parse-comments는 사람 메시지 + `isBotTemplateMessage`(위 두 템플릿)만 읽는다. 스레드 첫 메시지는 날짜로 시작하므로 안의 예시 줄이 걸리지 않는다.
- 코멘트의 모든 줄은 라벨이나 `- `로 시작해서 파서 키(`말씀`/`본문`/`제목`/`찬양`)가 될 수 없다(테스트로 고정).
- 기존 `reportWarningsToThread`의 `⚠️ 스레드는 생성했지만…` 메시지는 코멘트 슬롯과 접두어가 달라서 서로 덮어쓰지 않는다.

## 템플릿

- 예배 행 제목이 「구절 줄 + 설교 제목 줄」이면 `말씀: <구절>` / `제목: <제목>`을 만든다. 제목의 따옴표(“ ” " ‘ ’ 등)는 벗긴다.
- 구절 줄이 성경 참조(`parseScripture`)로 읽히지 않으면 말씀은 비우고 ❓에 적는다. 둘 다 못 뽑으면(예: `담임목사님 설교`) 템플릿은 안 올리고 ❓에 원문을 적는다.
- `청년예배 없음`·`연합예배`는 설교가 없는 주로 보고 템플릿 없이 특이사항에만 적는다. `특별예배 n\n(...)`처럼 특별예배 키워드가 있는데 구절이 없으면 둘째 줄을 설교 제목으로 쓰지 않는다.
- **사람 입력 우선**: 스레드에 사람이 쓴 `말씀:`(`본문:` 포함)/`제목:`이 있으면 그 키는 템플릿에서 뺀다. 둘 다 있으면 템플릿을 새로 올리지 않고, 이미 있는 봇 템플릿도 그대로 둔다.
- parse-comments는 같은 배치에서 봇 템플릿을 먼저, 사람 메시지를 나중에 병합한다. 그래서 둘이 같은 실행에 걸려도 사람 값이 이긴다(기존에는 디스코드 응답 순서 때문에 봇 값이 이길 수 있었다).

## 코멘트

- 첫 줄: `✅|❓ 연간계획 YYYY년 M월 N주 (M/D 주일)`.
- 내용: 예배 원문, 특이사항(청년예배 없음 / 연합예배 / 성찬 / 특별예배·헌신예배 — 예배·활동 행 제목 키워드), 이번 주 활동, 다음 주 활동(광고 후보), 확인 필요(비고에 `확인 필요`, 메모 열 내용, 구분=메모 행, 템플릿을 못 만든 이유).
- 확인 필요가 하나라도 있으면 ❓, 없으면 ✅.
- 교적·명단·연락처·전화번호처럼 보이는 텍스트는 원문 대신 `(개인정보로 보이는 내용이라 생략)`으로 바꾼다.
- 1900자를 넘으면 자른다(슬롯은 메시지 하나로 유지).

## 시트를 못 읽을 때

- `GOOGLE_PLAN_SHEET_ID` 없음 / 권한 없음 / 네트워크 오류 / 헤더 이상 → 스레드 생성·드롭다운·기존 경고 보고는 그대로 하고, 코멘트 슬롯에 `⚠️ 연간계획 …`만 남긴다. 원시 오류 문구는 메시지에 넣지 않는다.
- 이전 실행이 이미 ✅/❓ 코멘트를 채웠으면 시트 장애로 그 내용을 ⚠️로 덮지 않는다(결과는 `skipped`, 응답·슬래시 명령 결과에 `planError`로 보고).
- prefill 중 디스코드 오류는 크론을 실패시키지 않고 응답의 `prefill.error`에만 남긴다.

## 멱등과 재파싱

- 각 슬롯: 없으면 send, 내용이 같으면 skip, 다르면 edit. 몇 번을 돌려도 봇 메시지는 최대 두 개다.
- send/edit 모두 `allowed_mentions: { parse: [] }`.
- 템플릿을 edit했는데 봇의 처리 완료 반응(✅/☑️)이 붙어 있으면 **봇 자신의 반응만 제거**해서 parse-comments가 다시 집게 한다. DB 시트 직접 동기화 대신 이 방법을 고른 이유:
  - DB 시트 쓰기 경로가 parse-comments 하나로 유지된다(맞춤법 교정, 캐시 만료, PPT 준비 알림이 같이 돈다).
  - 템플릿에는 사람이 쓴 키가 애초에 없고, 병합 순서도 사람 우선이라 재파싱이 사람 입력을 덮지 않는다.
  - 슬래시 명령의 `after()` 안에서 시트 쓰기가 실패해도 반쯤 반영된 상태가 남지 않는다.

## 진입점

- `app/api/cron/discord/create-thread`:
  - 새 스레드: 생성 → 이전 스레드 닫기 → 드롭다운 → 경고 보고 → prefill.
  - 그 주 스레드가 이미 있으면(손으로 만든 스레드 포함) 새로 만들지 않고 prefill만 한다.
  - `?dryRun=true`: 아무것도 보내지 않고 `prefillPreview`(템플릿·코멘트 텍스트, 매칭된 행 id, planError)를 응답에 넣는다.
- `/연간계획반영`(interactions route): `YYMMDD 예배 준비` 스레드(설정된 포럼의 하위)에서만 동작하고, 그 밖에서는 ephemeral 안내. deferred ephemeral로 답한 뒤 `after()`에서 prefill하고 원래 응답을 결과(템플릿·코멘트 sent/edited/skipped)로 바꾼다. 등록은 `scripts/register-discord-commands.mjs`의 `COMMANDS`에 추가했고 실행은 별도로 한다.
- `scripts/plan-prefill-smoke.mjs`: 지정 채널에 같은 prefill을 두 번 돌려(두 번째는 skip이어야 함) 확인하고 `--cleanup`이면 이번에 보낸 메시지를 지운다. 시트 쓰기 없음, env 값 출력 없음.

## 스키마

운영 DB 스키마는 바꾸지 않았다. 이번 기능의 상태는 전부 디스코드 메시지에 있다.

## 다음 단계 설계 메모 (이번 PR 범위 밖)

### 3. 리마인드 — `send-plan-reminders` (*/30)

- 대상: `리마인드`·`발송시각(KST)` 열이 있는 행. 발송 시각이 지난, 아직 안 보낸 것만 🌏-청년공동체(`DISCORD_COMMUNITY_CHANNEL_ID`)에 보낸다.
- dedupe: `worship_prep_notifications`를 재사용한다. 코드로 확인한 내용(`lib/db/turso-schema.ts`, `drizzle/turso/0001_powerful_deathstrike.sql`, `lib/discord-sync/worship-prep-notification-state.ts`):
  - 컬럼: `id`(PK), `sunday_date`(text not null), `type`(text not null), `status`(`pending|sent|failed`), `thread_id`, `message_id`, `attempts`, `last_attempt_at`, `sent_at`, `created_at`, `updated_at`.
  - 유니크 인덱스 `worship_prep_notifications_week_type_unique (sunday_date, type)`.
  - `insertPending`이 `onConflictDoNothing(sunday_date, type)`이고, `claimExisting`은 `failed` 또는 오래된 `pending`만 다시 잡는다.
  - 따라서 `sunday_date` = 행의 기준 주일(또는 시작일), `type` = `plan_reminder:<제목+시작일+오프셋 해시>`, `thread_id` = 보낸 채널 id로 넣으면 **스키마 변경 없이** 한 번만 보내기가 된다. `type`은 길이 제한 없는 text라 해시 접두어로 충분하다.
- 멘션: `allowed_mentions: { parse: [] }`가 기본. 큰 행사 D-1만 `DISCORD_PLAN_REMINDER_ROLE_ID` 역할을 `allowed_mentions.roles`에 명시해서 멘션한다. `@everyone`은 쓰지 않는다.

### 4. 주간 브리핑 — 토 20:00 KST

- 다음 날 예배와 다음 주 활동을 🌏-청년공동체에 요약한다. 이번 PR 렌더러(`renderPlanPrefill`)의 주차·활동 선택 로직을 재사용한다. dedupe는 `type = plan_weekly_brief`.

### 5. 운영 알림 — 매일 09:00 KST, #임원

- `DISCORD_STAFF_CHANNEL_ID`로 확인 필요(비고) 항목과 발송 실패(`status = failed`) 리마인드를 보낸다. 새 항목이 있을 때만 보낸다(`type = plan_ops:<항목 해시>`).

### env 이름

| 이름 | 용도 | 이번 PR |
| --- | --- | --- |
| `GOOGLE_PLAN_SHEET_ID` | 연간계획 스프레드시트 id | 사용 |
| `DISCORD_COMMUNITY_CHANNEL_ID` | 🌏-청년공동체 (3·4) | 문서만 |
| `DISCORD_STAFF_CHANNEL_ID` | #임원 (5) | 문서만 |
| `DISCORD_PLAN_REMINDER_ROLE_ID` | 큰 행사 D-1 역할 멘션 (3) | 문서만 |
