import assert from 'node:assert/strict';
import { test } from 'vitest';
import { smokeTargetRejection } from './smoke-guard.ts';

test('the smoke script refuses the worship forum, its threads, and worship-named channels', () => {
  assert.match(smokeTargetRejection({ id: 'forum' }, 'forum') ?? '', /예배 준비 포럼/);
  assert.match(smokeTargetRejection({ id: 't', name: '테스트', parent_id: 'forum' }, 'forum') ?? '', /예배 준비 포럼/);
  assert.match(smokeTargetRejection({ id: 't', name: '270103 예배 준비', parent_id: 'elsewhere' }, 'forum') ?? '', /YYMMDD 예배 준비/);
  // Without DISCORD_CHANNEL_ID the name check still applies.
  assert.match(smokeTargetRejection({ id: 't', name: '270103 예배 준비' }, undefined) ?? '', /YYMMDD 예배 준비/);

  assert.equal(smokeTargetRejection({ id: 'test', name: '봇-테스트', parent_id: 'sandbox' }, 'forum'), null);
});
