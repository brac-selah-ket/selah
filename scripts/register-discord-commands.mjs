// Registers selah's slash commands with Discord.
//
//   DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... [DISCORD_GUILD_ID=...] node scripts/register-discord-commands.mjs
//
// With DISCORD_GUILD_ID the commands are registered for that server only, where
// changes show up at once. Each command is sent with POST, which creates or
// updates that one command by name and leaves the application's other commands
// alone. A bulk PUT would delete every command not in this list.
import { pathToFileURL } from 'node:url';

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const CHAT_INPUT = 1;
const STRING_OPTION = 3;
const GUILD_CONTEXT = 0;

export const COMMANDS = [
  {
    name: '회의안내',
    description: '회의를 Craig로 녹음하고 요약만 올린다는 안내를 이 채널에 올립니다',
    type: CHAT_INPUT,
    contexts: [GUILD_CONTEXT],
  },
  {
    name: '회의요약',
    description: 'Craig 녹음 링크를 받아 회의 요약을 회의 채널에 올립니다',
    type: CHAT_INPUT,
    contexts: [GUILD_CONTEXT],
    options: [
      {
        name: '링크',
        description: 'Craig가 DM으로 보낸 https://craig.horse/rec/... 링크',
        type: STRING_OPTION,
        required: true,
      },
      {
        name: '제목',
        description: '요약 제목 (비우면 "YYYY-MM-DD 회의")',
        type: STRING_OPTION,
        required: false,
        max_length: 100,
      },
    ],
  },
  {
    name: '연간계획반영',
    description: '이 예배 준비 스레드에 연간계획의 말씀·제목과 이번 주 일정을 다시 반영합니다',
    type: CHAT_INPUT,
    contexts: [GUILD_CONTEXT],
  },
];

async function main() {
  const applicationId = process.env.DISCORD_APPLICATION_ID?.trim();
  const botToken = process.env.DISCORD_BOT_TOKEN?.trim();
  const guildId = process.env.DISCORD_GUILD_ID?.trim();
  const missing = [
    ...(applicationId ? [] : ['DISCORD_APPLICATION_ID']),
    ...(botToken ? [] : ['DISCORD_BOT_TOKEN']),
  ];
  if (missing.length > 0) {
    console.error(`환경 변수가 없어요: ${missing.join(', ')}`);
    process.exit(1);
  }

  const endpoint = guildId
    ? `${DISCORD_API_BASE}/applications/${applicationId}/guilds/${guildId}/commands`
    : `${DISCORD_API_BASE}/applications/${applicationId}/commands`;

  for (const command of COMMANDS) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bot ${botToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
    });
    if (!response.ok) {
      console.error(`/${command.name} 등록 실패: ${response.status} ${await response.text()}`);
      process.exitCode = 1;
      continue;
    }
    console.log(`/${command.name} 등록 완료${guildId ? ' (서버 전용)' : ''}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
